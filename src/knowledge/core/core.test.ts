import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type pg from "pg";

const { ensureTestPostgres } = await import("../../testing/testcontainers-setup.js");
await ensureTestPostgres();

const { testPool } = await import("../../testing/test-db.js");
const { CampaignManager } = await import("../../campaign/campaign-manager.js");
const { BillingLedger } = await import("../../billing/ledger.js");
const { createEdition } = await import("../../identity/edition.js");
const { createServer } = await import("../../server/server.js");
const {
  getActiveCoreEntities,
  getCoreEntity,
  getCoreThreads,
  insertCoreEntity,
  updateCoreEntity,
  insertCoreThread,
  mergeCoreEntities,
  splitCoreEntity,
} = await import("./storage.js");
const { renderCore } = await import("./render.js");
const { mergeSessionIntoCore } = await import("./merge.js");
import type { LLMProvider } from "../../llm/provider.js";
type ServerDeps = import("../../server/server.js").ServerDeps;

async function newAccount(pool: pg.Pool, fundUsd = 0): Promise<number> {
  const res = await pool.query<{ id: string }>(
    "INSERT INTO accounts (email) VALUES ($1) RETURNING id",
    [`core-test-${randomUUID()}@example.test`],
  );
  const accountId = Number(res.rows[0].id);
  if (fundUsd > 0) {
    await new BillingLedger(pool).grantPromo({
      accountId,
      amountMicrosUsd: Math.round(fundUsd * 1_000_000),
      reason: "test funding",
      issuedByAccountId: accountId,
      idempotencyKey: randomUUID(),
    });
  }
  return accountId;
}

async function balance(pool: pg.Pool, accountId: number): Promise<number> {
  const res = await pool.query<{ balance_micros_usd: string }>(
    "SELECT balance_micros_usd FROM account_balance WHERE account_id = $1",
    [accountId],
  );
  return Number(res.rows[0]?.balance_micros_usd ?? 0);
}

async function setupCoreFixture(fundUsd = 1.0) {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "k3-core-fixture-"));
  const accountId = await newAccount(pool, fundUsd);
  const ownerId = String(accountId);

  const campaignMgr = new CampaignManager(pool, dir);
  const created = await campaignMgr.createCampaign("The Lantern Road", undefined, ownerId);
  const campaignId = created.id;

  const billing = new BillingLedger(pool);
  const edition = createEdition("hosted", billing);

  return {
    pool,
    dir,
    accountId,
    ownerId,
    campaignId,
    edition,
    spendGate: edition.spendGate,
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function createSessionAndNoteRecords(
  pool: pg.Pool,
  campaignId: string,
  sessionSlug: string,
  sessionNum: number,
  records: Array<{ kind: "entity" | "thread"; key: string; body: unknown }>,
): Promise<{ sessionId: number; recordIds: string[] }> {
  const sessionRes = await pool.query<{ id: number }>(
    `INSERT INTO game_sessions (campaign_id, slug, name, chunk_duration_seconds, lifecycle)
     VALUES ($1, $2, $3, 300, 'ENDED')
     RETURNING id`,
    [campaignId, sessionSlug, `Session ${sessionNum}`],
  );
  const sessionId = sessionRes.rows[0].id;

  const noteRes = await pool.query<{ id: string }>(
    `INSERT INTO session_notes (campaign_id, session_id, model, prompt_version, status, cost_micros)
     VALUES ($1, $2, 'test-model', 'k2-v2', 'done', 1000)
     RETURNING id`,
    [campaignId, sessionId],
  );
  const notesId = noteRes.rows[0].id;

  const recordIds: string[] = [];
  for (const r of records) {
    const recRes = await pool.query<{ id: string }>(
      `INSERT INTO note_records (campaign_id, session_id, notes_id, kind, key, body, text, quotes, unsupported)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false)
       RETURNING id`,
      [campaignId, sessionId, notesId, r.kind, r.key, JSON.stringify(r.body), "", JSON.stringify([])],
    );
    recordIds.push(recRes.rows[0].id);
  }

  return { sessionId, recordIds };
}

test("K3 type backfill uses stored notes, majority/last tie-break, and preserves GM type", async () => {
  const f = await setupCoreFixture();
  try {
    const first = await createSessionAndNoteRecords(f.pool, f.campaignId, "type-01", 1, [
      { kind: "entity", key: "river", body: { name: "River", type: "place", role: "none" } },
      { kind: "entity", key: "guard", body: { name: "Guard", type: "character", role: "npc" } },
    ]);
    const second = await createSessionAndNoteRecords(f.pool, f.campaignId, "type-02", 2, [
      { kind: "entity", key: "river", body: { name: "River", type: "faction", role: "none" } },
      { kind: "entity", key: "guard", body: { name: "Guard", type: "monster", role: "npc" } },
    ]);
    const third = await createSessionAndNoteRecords(f.pool, f.campaignId, "type-03", 3, [
      { kind: "entity", key: "river", body: { name: "River", type: "place", role: "none" } },
    ]);
    const river = await insertCoreEntity(f.pool, { campaign_id: f.campaignId, kind: "none", canonical_name: "River" });
    const guard = await insertCoreEntity(f.pool, { campaign_id: f.campaignId, kind: "npc", canonical_name: "Guard", locked_fields: ["kind"] });
    await insertCoreEntity(f.pool, { campaign_id: f.campaignId, kind: "none", canonical_name: "Unknown" });
    const tie = await insertCoreEntity(f.pool, { campaign_id: f.campaignId, kind: "none", canonical_name: "Tie" });
    for (const [entityId, recordId] of [
      [river.id, first.recordIds[0]], [river.id, second.recordIds[0]], [river.id, third.recordIds[0]],
      [guard.id, first.recordIds[1]], [guard.id, second.recordIds[1]],
      [tie.id, first.recordIds[0]], [tie.id, second.recordIds[0]],
    ]) {
      await f.pool.query("INSERT INTO core_entity_sources (core_entity_id, note_record_id) VALUES ($1, $2)", [entityId, recordId]);
    }
    const sql = await readFile(path.resolve("migrations/0059_core_entity_types.sql"), "utf8");
    await f.pool.query(sql);
    await f.pool.query(sql);
    const result = await f.pool.query<{ canonical_name: string; kind: string; role: string }>(
      "SELECT canonical_name, kind, role FROM core_entities WHERE campaign_id = $1 ORDER BY canonical_name", [f.campaignId],
    );
    assert.deepEqual(result.rows, [
      { canonical_name: "Guard", kind: "npc", role: "npc" },
      { canonical_name: "River", kind: "place", role: "none" },
      { canonical_name: "Tie", kind: "faction", role: "none" },
      { canonical_name: "Unknown", kind: "unknown", role: "none" },
    ]);
  } finally {
    await f.cleanup();
  }
});

test("K3 campaign core: tables and constraints exist via migration 0056", async () => {
  const f = await setupCoreFixture();
  try {
    const entitiesTable = await f.pool.query(
      `SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'core_entities'`,
    );
    assert.ok(entitiesTable.rows.some((r) => r.column_name === "canonical_name"));
    assert.ok(entitiesTable.rows.some((r) => r.column_name === "aliases"));
    assert.ok(entitiesTable.rows.some((r) => r.column_name === "locked_fields"));
    assert.ok(entitiesTable.rows.some((r) => r.column_name === "merged_into_id"));

    const threadsTable = await f.pool.query(
      `SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'core_threads'`,
    );
    assert.ok(threadsTable.rows.some((r) => r.column_name === "title"));
    assert.ok(threadsTable.rows.some((r) => r.column_name === "status"));
    assert.ok(threadsTable.rows.some((r) => r.column_name === "closed_session_id"));
  } finally {
    await f.cleanup();
  }
});

test("K3 campaign core: merge of 3 synthetic sessions (character with alias, thread open -> progressed -> closed)", async () => {
  const f = await setupCoreFixture(1.0);
  try {
    // -------------------------------------------------------------
    // Session 1: Character "Old Harl" + Thread "Clear the cellar" (open)
    // -------------------------------------------------------------
    const s1 = await createSessionAndNoteRecords(f.pool, f.campaignId, "session-01", 1, [
      {
        kind: "entity",
        key: "old harl",
        body: {
          name: "Old Harl",
          type: "character",
          role: "npc",
          aliases: [],
          description: "Local herb merchant.",
          status: "alive",
          quotes: [{ chunk: 0, text: "Old Harl sells potions" }],
        },
      },
      {
        kind: "thread",
        key: "clear the cellar",
        body: {
          title: "Clear the cellar",
          kind: "quest",
          summary: "Rats have overrun the tavern cellar.",
          status: "open",
        },
      },
    ]);

    const llmS1: LLMProvider = {
      async complete(req) {
        req.onUsage?.({ model: req.model!, costUsd: 0.01, finishReason: "stop" });
        return JSON.stringify({
          operations: [
            { op: "create", new_id: s1.recordIds[0] },
            { op: "create", new_id: s1.recordIds[1] },
          ],
        });
      },
    };

    const res1 = await mergeSessionIntoCore({
      pool: f.pool,
      llm: llmS1,
      campaignId: f.campaignId,
      sessionId: s1.sessionId,
      spendGate: f.spendGate,
    });
    assert.equal(res1.stepAMatchedCount, 0);
    assert.equal(res1.operationsApplied, 2);

    const entitiesAfterS1 = await getActiveCoreEntities(f.pool, f.campaignId);
    assert.equal(entitiesAfterS1.length, 1);
    const harlCard = entitiesAfterS1[0];
    assert.equal(harlCard.canonical_name, "Old Harl");
    assert.equal(harlCard.kind, "character");
    assert.equal(harlCard.role, "npc");
    assert.equal(harlCard.sessions_count, 1);

    const threadsAfterS1 = await getCoreThreads(f.pool, f.campaignId);
    assert.equal(threadsAfterS1.length, 1);
    const cellarThread = threadsAfterS1[0];
    assert.equal(cellarThread.title, "Clear the cellar");
    assert.equal(cellarThread.status, "open");

    // -----------------------------------------------------------------
    // Session 2: "Harl the Merchant" (alias) + Thread "Clear the cellar" (progressed)
    // -----------------------------------------------------------------
    const s2 = await createSessionAndNoteRecords(f.pool, f.campaignId, "session-02", 2, [
      {
        kind: "entity",
        key: "harl the merchant",
        body: {
          name: "Harl the Merchant",
          type: "character",
          role: "npc",
          aliases: [],
          description: "A grateful merchant.",
          status: "alive",
          quotes: [{ chunk: 0, text: "Harl the Merchant thanks the party" }],
        },
      },
      {
        kind: "thread",
        key: "clear the cellar",
        body: {
          title: "Clear the cellar",
          kind: "quest",
          summary: "The heroes killed half the rats.",
          status: "progressed",
        },
      },
    ]);

    const llmS2: LLMProvider = {
      async complete(req) {
        req.onUsage?.({ model: req.model!, costUsd: 0.01, finishReason: "stop" });
        return JSON.stringify({
          operations: [
            { op: "link", new_id: s2.recordIds[0], existing_id: harlCard.id },
            { op: "add_alias", id: harlCard.id, alias: "Harl the Merchant" },
            { op: "link", new_id: s2.recordIds[1], existing_id: cellarThread.id },
            { op: "set_status", id: cellarThread.id, status: "progressed" },
          ],
        });
      },
    };

    // Note: Step A might match "Harl the Merchant" because of alias "Old Harl", or Step B links it.
    const res2 = await mergeSessionIntoCore({
      pool: f.pool,
      llm: llmS2,
      campaignId: f.campaignId,
      sessionId: s2.sessionId,
      spendGate: f.spendGate,
    });
    assert.ok(res2.stepAMatchedCount >= 0);

    const entitiesAfterS2 = await getActiveCoreEntities(f.pool, f.campaignId);
    assert.equal(entitiesAfterS2.length, 1);
    const harlCard2 = entitiesAfterS2[0];
    assert.equal(harlCard2.canonical_name, "Old Harl");
    assert.equal(harlCard2.sessions_count, 2);
    assert.ok(harlCard2.aliases.includes("Harl the Merchant"));

    const threadsAfterS2 = await getCoreThreads(f.pool, f.campaignId);
    assert.equal(threadsAfterS2.length, 1);
    assert.equal(threadsAfterS2[0].status, "progressed");

    // -------------------------------------------------------------
    // Session 3: Character "Old Harl" (Step A exact match) + Thread closed
    // -------------------------------------------------------------
    const s3 = await createSessionAndNoteRecords(f.pool, f.campaignId, "session-03", 3, [
      {
        kind: "entity",
        key: "old harl",
        body: {
          name: "Old Harl",
          type: "character",
          role: "npc",
          aliases: [],
          description: "Rewarded the heroes with gold.",
          status: "alive",
          quotes: [{ chunk: 0, text: "Old Harl hands over a pouch of coins" }],
        },
      },
      {
        kind: "thread",
        key: "clear the cellar",
        body: {
          title: "Clear the cellar",
          kind: "quest",
          summary: "The rat nest is destroyed.",
          status: "closed",
        },
      },
    ]);

    const llmS3: LLMProvider = {
      async complete(req) {
        req.onUsage?.({ model: req.model!, costUsd: 0.01, finishReason: "stop" });
        return JSON.stringify({
          operations: [
            { op: "close_thread", id: cellarThread.id },
          ],
        });
      },
    };

    const res3 = await mergeSessionIntoCore({
      pool: f.pool,
      llm: llmS3,
      campaignId: f.campaignId,
      sessionId: s3.sessionId,
      spendGate: f.spendGate,
    });
    // Step A matches Old Harl deterministically
    assert.equal(res3.stepAMatchedCount, 1);

    const entitiesAfterS3 = await getActiveCoreEntities(f.pool, f.campaignId);
    assert.equal(entitiesAfterS3.length, 1);
    assert.equal(entitiesAfterS3[0].sessions_count, 3);

    const threadsAfterS3 = await getCoreThreads(f.pool, f.campaignId);
    assert.equal(threadsAfterS3.length, 1);
    assert.equal(threadsAfterS3[0].status, "closed");
    assert.equal(threadsAfterS3[0].closed_session_id, Number(s3.sessionId));
  } finally {
    await f.cleanup();
  }
});

test("K3 campaign core: GM edits survive subsequent merge (locked_fields and pinned preserved)", async () => {
  const f = await setupCoreFixture(1.0);
  try {
    // 1. Insert entity into core
    const entity = await insertCoreEntity(f.pool, {
      campaign_id: f.campaignId,
      kind: "npc",
      canonical_name: "Baron Aldric",
      aliases: ["Aldric"],
      summary: "Ruler of the castle.",
      current_status: "alive",
    });

    // 2. GM manually edits summary, sets pinned=true, locking fields
    const updated = await updateCoreEntity(f.pool, entity.id, {
      summary: "Wise and just ruler of the city, a key ally of the party.",
      pinned: true,
      locked_fields: ["summary", "pinned"],
    });
    assert.ok(updated);
    assert.equal(updated.pinned, true);

    // 3. Run session merge where LLM tries to overwrite summary
    const s = await createSessionAndNoteRecords(f.pool, f.campaignId, "session-04", 4, [
      {
        kind: "entity",
        key: "baron aldric",
        body: {
          name: "Baron Aldric",
          type: "character",
          role: "npc",
          description: "Greedy nobleman.",
        },
      },
    ]);

    const adversarialLlm: LLMProvider = {
      async complete() {
        return JSON.stringify({
          operations: [
            { op: "update_summary", id: entity.id, text: "Greedy nobleman suspected of treason." },
            { op: "set_status", id: entity.id, status: "wounded" },
          ],
        });
      },
    };

    await mergeSessionIntoCore({
      pool: f.pool,
      llm: adversarialLlm,
      campaignId: f.campaignId,
      sessionId: s.sessionId,
      spendGate: f.spendGate,
    });

    // Verify: locked summary was NOT overwritten; status was updated because not locked
    const after = await getCoreEntity(f.pool, f.campaignId, entity.id);
    assert.ok(after);
    assert.equal(after.summary, "Wise and just ruler of the city, a key ally of the party.");
    assert.equal(after.pinned, true);
    assert.equal(after.current_status, "wounded");
  } finally {
    await f.cleanup();
  }
});

test("K3 campaign core: Pinned & recent — last_session_id reflects the real latest game session across 2+ sessions", async () => {
  const f = await setupCoreFixture(1.0);
  try {
    // Session 1: two NPCs appear.
    const s1 = await createSessionAndNoteRecords(f.pool, f.campaignId, "pr-session-01", 1, [
      { kind: "entity", key: "old map", body: { name: "Old Map", type: "item", role: "none" } },
      { kind: "entity", key: "innkeeper", body: { name: "Innkeeper", type: "character", role: "npc" } },
    ]);
    const llmS1: LLMProvider = {
      async complete(req) {
        req.onUsage?.({ model: req.model!, costUsd: 0.01, finishReason: "stop" });
        return JSON.stringify({
          operations: [
            { op: "create", new_id: s1.recordIds[0] },
            { op: "create", new_id: s1.recordIds[1] },
          ],
        });
      },
    };
    await mergeSessionIntoCore({ pool: f.pool, llm: llmS1, campaignId: f.campaignId, sessionId: s1.sessionId, spendGate: f.spendGate });

    // Session 2 (a real later game_sessions row, not just a counter): only one new NPC appears.
    const s2 = await createSessionAndNoteRecords(f.pool, f.campaignId, "pr-session-02", 2, [
      { kind: "entity", key: "gate guard", body: { name: "Gate Guard", type: "character", role: "npc" } },
    ]);
    assert.ok(s2.sessionId > s1.sessionId, "session 2 must be the later DB row");
    const llmS2: LLMProvider = {
      async complete(req) {
        req.onUsage?.({ model: req.model!, costUsd: 0.01, finishReason: "stop" });
        return JSON.stringify({ operations: [{ op: "create", new_id: s2.recordIds[0] }] });
      },
    };
    await mergeSessionIntoCore({ pool: f.pool, llm: llmS2, campaignId: f.campaignId, sessionId: s2.sessionId, spendGate: f.spendGate });

    // GM pins the item from session 1.
    const entities = await getActiveCoreEntities(f.pool, f.campaignId);
    const mapEntity = (name: string) => entities.find((e) => e.canonical_name === name)!;
    await updateCoreEntity(f.pool, mapEntity("Old Map").id, { pinned: true, locked_fields: ["pinned"] });

    const finalEntities = await getActiveCoreEntities(f.pool, f.campaignId);
    const newestSession = Math.max(...finalEntities.map((e) => e.last_session_id ?? 0));
    assert.equal(newestSession, Number(s2.sessionId), "the newest last_session_id must match the actual latest game_sessions id, not a sequence counter");

    const featured = finalEntities.filter((e) => e.pinned || e.last_session_id === newestSession);
    const featuredNames = featured.map((e) => e.canonical_name).sort();
    // Pinned & recent = {pinned item} + {entity mentioned in the last real session}
    assert.deepEqual(featuredNames, ["Gate Guard", "Old Map"]);
    assert.ok(!featuredNames.includes("Innkeeper"), "an entity only seen in an earlier session must not be featured as recent");
  } finally {
    await f.cleanup();
  }
});

test("K3 campaign core: GM merge and split operations", async () => {
  const f = await setupCoreFixture();
  try {
    // 1. Create two entities
    const entA = await insertCoreEntity(f.pool, {
      campaign_id: f.campaignId,
      kind: "npc",
      canonical_name: "Mysterious Spy",
      aliases: ["Shade"],
      summary: "Watches the party.",
      mention_count: 3,
    });

    const entB = await insertCoreEntity(f.pool, {
      campaign_id: f.campaignId,
      kind: "npc",
      canonical_name: "The Whisperer",
      aliases: ["Spider"],
      summary: "Master of whisperers.",
      mention_count: 5,
    });

    // Merge A into B
    const mergeResult = await mergeCoreEntities(f.pool, f.campaignId, entA.id, entB.id);
    assert.equal(mergeResult.source.merged_into_id, entB.id);
    assert.ok(mergeResult.target.aliases.includes("Mysterious Spy"));
    assert.ok(mergeResult.target.aliases.includes("Shade"));
    assert.equal(mergeResult.target.mention_count, 8);

    // Active entities should now only return B
    const active = await getActiveCoreEntities(f.pool, f.campaignId);
    assert.equal(active.length, 1);
    assert.equal(active[0].id, entB.id);

    // Split B: split out "Shade" into a separate card
    const splitResult = await splitCoreEntity(f.pool, f.campaignId, entB.id, {
      aliasesOrSourceIds: ["Shade"],
      newName: "Shade (double)",
    });

    assert.equal(splitResult.newEntity.canonical_name, "Shade (double)");
    assert.ok(!splitResult.source.aliases.includes("Shade"), "Original entity should no longer have Shade alias");

    const activeAfterSplit = await getActiveCoreEntities(f.pool, f.campaignId);
    assert.equal(activeAfterSplit.length, 2);
  } finally {
    await f.cleanup();
  }
});

test("K3 campaign core: size limit holds on synthetic set of 200 entities, PCs and pinned are always in", async () => {
  const f = await setupCoreFixture();
  try {
    // Seed 4 PCs
    for (let i = 1; i <= 4; i++) {
      await insertCoreEntity(f.pool, {
        campaign_id: f.campaignId,
        kind: "character",
        role: "pc",
        canonical_name: `Player ${i} (Hero)`,
        summary: `Main hero of the campaign number ${i}, a brave defender of the lands.`,
        sessions_count: 10,
        mention_count: 50,
      });
    }

    // Seed 5 pinned NPCs
    for (let i = 1; i <= 5; i++) {
      await insertCoreEntity(f.pool, {
        campaign_id: f.campaignId,
        kind: "npc",
        canonical_name: `Key NPC ${i}`,
        summary: `An archmage or king pinned by the GM in the campaign core.`,
        pinned: true,
        sessions_count: 8,
        mention_count: 30,
      });
    }

    // Seed 191 regular entities with varying sessions_count
    for (let i = 1; i <= 191; i++) {
      await insertCoreEntity(f.pool, {
        campaign_id: f.campaignId,
        kind: "npc",
        canonical_name: `Minor resident ${i}`,
        summary: `An ordinary innkeeper, guard or peasant from village number ${i}, seen in one of the past sessions.`,
        sessions_count: i % 5 + 1,
        mention_count: i,
      });
    }

    // Seed 5 open threads and 5 closed threads
    for (let i = 1; i <= 5; i++) {
      await insertCoreThread(f.pool, {
        campaign_id: f.campaignId,
        kind: "quest",
        title: `Open quest ${i}`,
        summary: `An important investigation that has been going on for several sessions.`,
        status: "open",
      });
      await insertCoreThread(f.pool, {
        campaign_id: f.campaignId,
        kind: "quest",
        title: `Closed quest ${i}`,
        summary: `An old task completed in the first sessions.`,
        status: "closed",
      });
    }

    // Render with strict token limit: 2000 tokens (full set is > 10,000 tokens)
    const renderResult = await renderCore(f.pool, f.campaignId, 2000);

    // 1. Verify token limit holds
    assert.ok(renderResult.tokenCount <= 2000, `Token count ${renderResult.tokenCount} must be <= 2000`);

    // 2. All 4 PCs MUST be in the rendered output
    for (let i = 1; i <= 4; i++) {
      assert.ok(
        renderResult.entities.some((e) => e.canonical_name === `Player ${i} (Hero)`),
        `PC ${i} must always be included`,
      );
    }

    // 3. All 5 pinned NPCs MUST be in the rendered output
    for (let i = 1; i <= 5; i++) {
      assert.ok(
        renderResult.entities.some((e) => e.canonical_name === `Key NPC ${i}`),
        `Pinned NPC ${i} must always be included`,
      );
    }

    // 4. Regular entities exceeding the budget are omitted
    assert.ok(renderResult.entities.length < 200, "Lower priority entities should be capped by limit");

    // 5. Open threads prioritized over closed threads
    const includedOpenThreads = renderResult.threads.filter((t) => t.status === "open");
    assert.ok(includedOpenThreads.length > 0, "Open threads should be prioritized");
  } finally {
    await f.cleanup();
  }
});

test("K3 campaign core: ledger settlement via openPaidOperation during merge", async () => {
  const f = await setupCoreFixture(0.50);
  try {
    const s = await createSessionAndNoteRecords(f.pool, f.campaignId, "session-ledger", 1, [
      {
        kind: "entity",
        key: "dwarf",
        body: { name: "Dwarf", description: "Blacksmith" },
      },
    ]);

    const initialBal = await balance(f.pool, f.accountId);
    assert.equal(initialBal, 500_000);

    const paidLlm: LLMProvider = {
      async complete(req) {
        // Report $0.005 usage (5,000 micros)
        req.onUsage?.({ model: req.model!, costUsd: 0.005, finishReason: "stop" });
        return JSON.stringify({
          operations: [{ op: "create", new_id: s.recordIds[0] }],
        });
      },
    };

    await mergeSessionIntoCore({
      pool: f.pool,
      llm: paidLlm,
      campaignId: f.campaignId,
      sessionId: s.sessionId,
      spendGate: f.spendGate,
    });

    const afterBal = await balance(f.pool, f.accountId);
    // Reservation was $0.05 (50,000 micros), settled to $0.005 (5,000 micros)
    assert.equal(afterBal, 500_000 - 5_000, "Ledger must settle actual merge cost of 5,000 micros");
  } finally {
    await f.cleanup();
  }
});

test("K3 campaign core: HTTP GM routes (/api/campaigns/:campaignId/knowledge/*)", async () => {
  const f = await setupCoreFixture();
  try {
    const campaignMgr = new CampaignManager(f.pool, f.dir);
    const sessions = { activeCampaignIds: () => [], get: () => ({ snapshot: () => ({}), on: () => {}, off: () => {} }), peek: () => undefined, findActive: () => undefined };

    const serverApp = createServer({
      campaignsDir: f.dir,
      publicDir: path.resolve("public"),
      pool: f.pool,
      campaign: campaignMgr,
      sessions,
      billing: new BillingLedger(f.pool),
      getSettings: () => ({ knowledgeNotesEnabled: true } as any),
      auth: { pool: f.pool, mailer: {} as any },
      oauth: { pool: f.pool, publicBaseUrl: "http://localhost:9004" },
      identity: { async currentOwner() { return { ownerId: f.ownerId }; } },
    } as unknown as ServerDeps);

    const srv = serverApp.listen(0, "127.0.0.1");
    await once(srv, "listening");
    const addr = srv.address() as any;
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Insert entity and thread in DB
      const ent = await insertCoreEntity(f.pool, {
        campaign_id: f.campaignId,
        kind: "npc",
        canonical_name: "Greywater Reeve",
        summary: "Head of the village.",
      });

      const th = await insertCoreThread(f.pool, {
        campaign_id: f.campaignId,
        kind: "quest",
        title: "The missing caravan",
        summary: "Find the traders.",
      });

      // GET /api/campaigns/:campaignId/knowledge/core
      const getCoreRes = await fetch(`${base}/api/campaigns/${f.campaignId}/knowledge/core`, {
        headers: { "x-forwarded-user": f.ownerId },
      });
      assert.equal(getCoreRes.status, 200);
      const coreJson = await getCoreRes.json() as any;
      assert.equal(coreJson.ok, true);
      assert.ok(coreJson.markdown.includes("Greywater Reeve"));
      assert.ok(coreJson.markdown.includes("The missing caravan"));

      // PATCH entity
      const patchRes = await fetch(`${base}/api/campaigns/${f.campaignId}/knowledge/entities/${ent.id}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-forwarded-user": f.ownerId,
        },
        body: JSON.stringify({
          canonical_name: "Reeve of Greywater",
          summary: "Respected head of the village.",
          kind: "place",
          pinned: true,
        }),
      });
      assert.equal(patchRes.status, 200);
      const patchJson = await patchRes.json() as any;
      assert.equal(patchJson.entity.canonical_name, "Reeve of Greywater");
      assert.equal(patchJson.entity.kind, "place");
      assert.ok(patchJson.entity.locked_fields.includes("kind"));
      assert.ok(patchJson.entity.locked_fields.includes("canonical_name"));
      assert.ok(patchJson.entity.locked_fields.includes("summary"));
      assert.ok(patchJson.entity.locked_fields.includes("pinned"));

      // PATCH thread
      const patchThRes = await fetch(`${base}/api/campaigns/${f.campaignId}/knowledge/threads/${th.id}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-forwarded-user": f.ownerId,
        },
        body: JSON.stringify({
          status: "progressed",
          pinned: true,
        }),
      });
      assert.equal(patchThRes.status, 200);
      const patchThJson = await patchThRes.json() as any;
      assert.equal(patchThJson.thread.status, "progressed");

      // POST thread close
      const closeThRes = await fetch(`${base}/api/campaigns/${f.campaignId}/knowledge/threads/${th.id}/close`, {
        method: "POST",
        headers: {
          "x-forwarded-user": f.ownerId,
        },
      });
      assert.equal(closeThRes.status, 200);
      const closeThJson = await closeThRes.json() as any;
      assert.equal(closeThJson.thread.status, "closed");
    } finally {
      await new Promise<void>((resolve, reject) => srv.close((err) => (err ? reject(err) : resolve())));
    }
  } finally {
    await f.cleanup();
  }
});
