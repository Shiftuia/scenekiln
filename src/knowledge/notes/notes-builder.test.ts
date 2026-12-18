import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type pg from "pg";

const { ensureTestPostgres } = await import("../../testing/testcontainers-setup.js");
await ensureTestPostgres();

const { testPool } = await import("../../testing/test-db.js");
const { CampaignManager } = await import("../../campaign/campaign-manager.js");
const { BillingLedger } = await import("../../billing/ledger.js");
const { createEdition } = await import("../../identity/edition.js");
const { buildSessionNotes, enqueueNotesForEndedSession } = await import("./notes-builder.js");
const { getSessionNotes } = await import("./storage.js");
import type { LLMProvider, LLMCompletionRequest } from "../../llm/provider.js";
import { LABEL_KNOWN } from "./prompts.js";

async function newAccount(pool: pg.Pool, fundUsd = 0): Promise<number> {
  const res = await pool.query<{ id: string }>(
    "INSERT INTO accounts (email) VALUES ($1) RETURNING id",
    [`notes-test-${randomUUID()}@example.test`],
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

/** Sets up a test campaign with 1 or 2 sessions and chunks. */
async function setupCampaignFixture(fundUsd = 1.0) {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "k2-notes-fixture-"));
  const accountId = await newAccount(pool, fundUsd);
  const ownerId = String(accountId);

  const campaignMgr = new CampaignManager(pool, dir);
  const created = await campaignMgr.createCampaign("The Lantern Road", undefined, ownerId);
  const campaignId = created.id;

  // Add characters
  await campaignMgr.addCharacter(campaignId, "Tobin Ash", "Warrior", undefined, { visual: "Dwarf in plate armor" });
  await campaignMgr.addCharacter(campaignId, "Sela Vane", "Rogue", undefined, { visual: "Elf with daggers" });

  const billing = new BillingLedger(pool);
  const edition = createEdition("hosted", billing);

  return {
    pool,
    dir,
    accountId,
    campaignId,
    edition,
    spendGate: edition.spendGate,
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** Helper to add a session with a transcript chunk to the database and filesystem. */
async function addSessionWithTranscript(
  pool: pg.Pool,
  campaignsDir: string,
  campaignId: string,
  sessionSlug: string,
  chunkTexts: string[],
): Promise<number> {
  const sessionRes = await pool.query<{ id: number }>(
    `INSERT INTO game_sessions (campaign_id, slug, name, chunk_duration_seconds, lifecycle)
     VALUES ($1, $2, $3, 300, 'ENDED')
     RETURNING id`,
    [campaignId, sessionSlug, `Session ${sessionSlug}`],
  );
  const dbSessionId = sessionRes.rows[0].id;

  for (let i = 0; i < chunkTexts.length; i++) {
    const chunkRelPath = `${campaignId}/sessions/${sessionSlug}/transcripts/chunk-${String(i + 1).padStart(3, "0")}.txt`;
    const fullPath = path.join(campaignsDir, chunkRelPath);
    await mkdir(path.dirname(fullPath), { recursive: true });
    await writeFile(fullPath, chunkTexts[i], "utf-8");

    await pool.query(
      `INSERT INTO chunks (session_id, index, status, transcript_key)
       VALUES ($1, $2, 'DONE', $3)`,
      [dbSessionId, i, chunkRelPath],
    );
  }

  return dbSessionId;
}

test("K2 notes builder: full flow, ledger reserve -> settle, quote verification, and note records persistence", async () => {
  const f = await setupCampaignFixture(0.5); // Funded $0.50
  try {
    const session1Slug = "session-01";
    const transcriptChunk1 = `[00:01] Speaker 1: We arrived in the village of Greywater on the orders of Old Harl.
[00:05] Speaker 2: Old Harl asks us to investigate goblin attacks on the trade road.
[00:10] Speaker 1: The keeper of the Drunken Boar tavern, Dara, gives us the cellar key.`;

    const dbSessionId = await addSessionWithTranscript(
      f.pool,
      f.dir,
      f.campaignId,
      session1Slug,
      [transcriptChunk1],
    );

    let llmCallCount = 0;
    const fakeLlm: LLMProvider = {
      async complete(req: LLMCompletionRequest) {
        llmCallCount++;
        // Billed cost $0.02 each
        req.onUsage?.({ model: req.model!, costUsd: 0.02, finishReason: "stop" });
        if (llmCallCount === 1) {
          // Call 1: Entities
          return JSON.stringify({
            entities: [
              {
                name: "Old Harl",
                type: "character",
                role: "npc",
                aliases: ["Harl"],
                description: "Elder of the village of Greywater, gave the quest.",
                status: "alive",
                known: false,
                quotes: [{ chunk: 0, text: "Old Harl asks us to investigate goblin attacks" }],
              },
              {
                name: "Dara",
                type: "character",
                role: "npc",
                aliases: [],
                description: "Keeper of the Drunken Boar tavern.",
                status: "alive",
                known: false,
                quotes: [{ chunk: 0, text: "Dara, gives us the cellar key" }],
              },
            ],
          });
        }
        // Call 2: Relations, threads, route
        return JSON.stringify({
          relations: [
            {
              from: "Dara",
              to: "Old Harl",
              label: "answers to",
              type_hint: "related_to",
              when: "now",
              certainty: "high",
              quote: { chunk: 0, text: "We arrived in the village of Greywater" },
            },
          ],
          threads: [
            {
              title: "Goblin attacks",
              status: "open",
              description: "Investigate the attacks on the road.",
              given_by: "Old Harl",
              involved: ["Old Harl"],
              quote: { chunk: 0, text: "investigate goblin attacks on the trade road" },
            },
          ],
          route: [
            {
              place: "Greywater village",
              parent: "",
              chunk_from: 0,
              chunk_to: 0,
              what_happened: "The party arrived in the village.",
              quote: { chunk: 0, text: "We arrived in the village of Greywater" },
            },
          ],
        });
      },
    };

    const initialBal = await balance(f.pool, f.accountId);
    assert.equal(initialBal, 500_000); // 0.50 USD

    const res = await buildSessionNotes(
      f.pool,
      f.dir,
      fakeLlm,
      f.campaignId,
      session1Slug,
      {},
      f.spendGate,
    );

    assert.equal(res.status, "done");
    assert.ok(res.notesId);

    // Verify ledger settlement: reserve was $0.15, actual cost was 2 * $0.02 = $0.04 (40,000 micros)
    const afterBal = await balance(f.pool, f.accountId);
    assert.equal(afterBal, 500_000 - 40_000, "Should settle to exact provider cost of $0.04");

    // Check DB persistence in session_notes
    const savedNotes = await getSessionNotes(f.pool, f.campaignId, dbSessionId);
    assert.ok(savedNotes);
    assert.equal(savedNotes.status, "done");
    assert.equal(savedNotes.cost_micros, 40_000);

    // Check DB persistence in note_records
    const records = await f.pool.query<{ kind: string; key: string; unsupported: boolean }>(
      `SELECT kind, key, unsupported FROM note_records WHERE notes_id = $1 ORDER BY kind, key`,
      [res.notesId],
    );
    assert.equal(records.rows.length, 5); // 2 entities + 1 relation + 1 thread + 1 place = 5
    assert.ok(records.rows.some((r) => r.kind === "entity" && r.key === "old harl"));
    assert.ok(records.rows.some((r) => r.kind === "thread" && r.key === "goblin attacks"));

    // Check idempotency without force: re-running should not call LLM and return skipped_idempotent
    const idempotentRun = await buildSessionNotes(
      f.pool,
      f.dir,
      fakeLlm,
      f.campaignId,
      session1Slug,
      { force: false },
      f.spendGate,
    );
    assert.equal(idempotentRun.status, "skipped_idempotent");
    assert.equal(await balance(f.pool, f.accountId), afterBal, "Balance unchanged on idempotent rerun");
  } finally {
    await f.cleanup();
  }
});

test("K2 notes builder: insufficient balance marks status skipped_insufficient_balance without making calls", async () => {
  const f = await setupCampaignFixture(0.05); // Only $0.05, reserve is $0.15 -> insufficient!
  try {
    const sessionSlug = "session-unfunded";
    await addSessionWithTranscript(f.pool, f.dir, f.campaignId, sessionSlug, [
      "[00:01] Speaker 1: The tavern is noisy.",
    ]);

    const throwingLlm: LLMProvider = {
      async complete() {
        throw new Error("LLM should not be called when balance is insufficient");
      },
    };

    const res = await buildSessionNotes(
      f.pool,
      f.dir,
      throwingLlm,
      f.campaignId,
      sessionSlug,
      {},
      f.spendGate,
    );

    assert.equal(res.status, "skipped_insufficient_balance");

    const sessionRow = await f.pool.query<{ id: number }>(
      "SELECT id FROM game_sessions WHERE campaign_id = $1 AND slug = $2",
      [f.campaignId, sessionSlug],
    );
    const dbSessionId = sessionRow.rows[0].id;
    const saved = await getSessionNotes(f.pool, f.campaignId, dbSessionId);
    assert.equal(saved?.status, "skipped_insufficient_balance");

    // Balance untouched
    assert.equal(await balance(f.pool, f.accountId), 50_000);
  } finally {
    await f.cleanup();
  }
});

test("K2 notes builder: passes known entities from prior session notes to second session", async () => {
  const f = await setupCampaignFixture(1.0);
  try {
    const s1Slug = "session-01";
    const s2Slug = "session-02";

    await addSessionWithTranscript(f.pool, f.dir, f.campaignId, s1Slug, [
      "[00:01] Speaker 1: We saved the merchant Pell.",
    ]);
    await addSessionWithTranscript(f.pool, f.dir, f.campaignId, s2Slug, [
      "[00:01] Speaker 1: Merchant Pell sells us healing potions in gratitude.",
    ]);

    let promptUserHeaders: string[] = [];
    const trackingLlm: LLMProvider = {
      async complete(req: LLMCompletionRequest) {
        promptUserHeaders.push(req.user);
        req.onUsage?.({ model: req.model!, costUsd: 0.01, finishReason: "stop" });
        return JSON.stringify({
          entities: [
            {
              name: "Merchant Pell",
              type: "character",
              role: "npc",
              aliases: ["Pell"],
              description: "A grateful merchant.",
              status: "alive",
              known: true,
              quotes: [{ chunk: 0, text: "Merchant Pell" }],
            },
          ],
          relations: [],
          threads: [],
          route: [],
        });
      },
    };

    // Run session 1
    await buildSessionNotes(f.pool, f.dir, trackingLlm, f.campaignId, s1Slug, {}, f.spendGate);

    // Run session 2
    promptUserHeaders = [];
    await buildSessionNotes(f.pool, f.dir, trackingLlm, f.campaignId, s2Slug, {}, f.spendGate);

    // Verify session 2 prompt included Merchant Pell in the KNOWN FROM PAST SESSIONS block
    assert.ok(promptUserHeaders.length >= 1);
    assert.match(promptUserHeaders[0], new RegExp(LABEL_KNOWN));
    assert.match(promptUserHeaders[0], /Merchant Pell/);
  } finally {
    await f.cleanup();
  }
});

test("K2 notes builder extra: provider error after first call marks status failed and settles partial cost in ledger", async () => {
  const f = await setupCampaignFixture(0.50);
  try {
    const sessionSlug = "session-partial-fail";
    await addSessionWithTranscript(f.pool, f.dir, f.campaignId, sessionSlug, [
      "[00:01] Speaker 1: The tavern is noisy. Old Harl asks for help.",
    ]);

    let _call1Count = 0;
    const partialFailLlm: LLMProvider = {
      async complete(req: LLMCompletionRequest) {
        if (req.jsonSchema?.name === "session_entities") {
          _call1Count++;
          req.onUsage?.({ model: req.model!, costUsd: 0.02, finishReason: "stop" });
          return JSON.stringify({
            entities: [
              {
                name: "Old Harl",
                type: "character",
                role: "npc",
                aliases: [],
                description: "Village elder.",
                status: "alive",
                quotes: [{ chunk: 0, text: "Old Harl" }],
              },
            ],
          });
        }
        // Call 2: fail with provider error (both primary and fallback)
        req.onUsage?.({ model: req.model!, costUsd: 0.0, finishReason: "stop" });
        throw new Error("Provider 500 error during call 2");
      },
    };

    const initialBal = await balance(f.pool, f.accountId);
    assert.equal(initialBal, 500_000); // 0.50 USD

    await assert.rejects(
      async () => {
        await buildSessionNotes(
          f.pool,
          f.dir,
          partialFailLlm,
          f.campaignId,
          sessionSlug,
          {},
          f.spendGate,
        );
      },
      /Provider 500 error during call 2/,
    );

    // Verify session notes status in DB is 'failed'
    const sessionRow = await f.pool.query<{ id: number }>(
      "SELECT id FROM game_sessions WHERE campaign_id = $1 AND slug = $2",
      [f.campaignId, sessionSlug],
    );
    const dbSessionId = sessionRow.rows[0].id;
    const saved = await getSessionNotes(f.pool, f.campaignId, dbSessionId);
    assert.ok(saved);
    assert.equal(saved.status, "failed");

    // Invariant 2d: ledger settled the partial cost of Call 1 ($0.02 = 20,000 micros),
    // NOT the whole reserve ($0.15 = 150,000 micros) and NOT 0.
    const afterBal = await balance(f.pool, f.accountId);
    assert.equal(afterBal, 500_000 - 20_000, "Ledger must settle Call 1 partial cost ($0.02), not full reserve or zero");
  } finally {
    await f.cleanup();
  }
});

test("K2 notes builder extra: knowledgeNotesEnabled off -> enqueueNotesForEndedSession doesn't call builder", async () => {
  let builderCalled = false;
  const mockBuilder = async () => {
    builderCalled = true;
    return { status: "done" as const };
  };

  const depsOff = {
    getSettings: () => ({ knowledgeNotesEnabled: false }),
    pool: {} as unknown as pg.Pool,
    campaignsDir: "/tmp",
    llm: {} as unknown as LLMProvider,
    buildNotes: mockBuilder as any,
  };

  const resOff = enqueueNotesForEndedSession(depsOff, "c-1", "s-1");
  assert.equal(resOff, undefined);
  assert.equal(builderCalled, false, "Builder must NOT be called when knowledgeNotesEnabled is false");

  const depsOn = {
    getSettings: () => ({ knowledgeNotesEnabled: true }),
    pool: {} as unknown as pg.Pool,
    campaignsDir: "/tmp",
    llm: {} as unknown as LLMProvider,
    buildNotes: mockBuilder as any,
  };

  const resOn = enqueueNotesForEndedSession(depsOn, "c-1", "s-1");
  assert.ok(resOn !== undefined);
  await resOn;
  assert.equal(builderCalled, true, "Builder MUST be called when knowledgeNotesEnabled is true");
});

