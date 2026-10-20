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

/** Sets up a test campaign with 1 or 2 sessions and chunks in Russian. */
async function setupCampaignFixture(fundUsd = 1.0) {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "k2-notes-fixture-"));
  const accountId = await newAccount(pool, fundUsd);
  const ownerId = String(accountId);

  const campaignMgr = new CampaignManager(pool, dir);
  const created = await campaignMgr.createCampaign("Тайна Серебряного Пика", undefined, ownerId);
  const campaignId = created.id;

  // Add characters
  await campaignMgr.addCharacter(campaignId, "Торин", "Воин", undefined, { visual: "Гном в латах" });
  await campaignMgr.addCharacter(campaignId, "Элария", "Плут", undefined, { visual: "Эльфийка с кинжалами" });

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
    [campaignId, sessionSlug, `Сессия ${sessionSlug}`],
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
    const transcriptChunk1 = `[00:01] Speaker 1: Мы прибыли в деревню Ольховка по поручению бургомистра Вейна.
[00:05] Speaker 2: Бургомистр Вейн просит нас расследовать нападения гоблинов на торговый тракт.
[00:10] Speaker 1: Староста трактира «Хмельной вепрь» Гаррет даёт нам ключ от подвала.`;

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
                name: "Бургомистр Вейн",
                type: "character",
                role: "npc",
                aliases: ["Вейн"],
                description: "Глава деревни Ольховка, выдал задание.",
                status: "жив",
                known: false,
                quotes: [{ chunk: 0, text: "Бургомистр Вейн просит нас расследовать нападения гоблинов" }],
              },
              {
                name: "Гаррет",
                type: "character",
                role: "npc",
                aliases: [],
                description: "Староста трактира «Хмельной вепрь».",
                status: "жив",
                known: false,
                quotes: [{ chunk: 0, text: "Гаррет дает нам ключ от подвала" }],
              },
            ],
          });
        }
        // Call 2: Relations, threads, route
        return JSON.stringify({
          relations: [
            {
              from: "Гаррет",
              to: "Бургомистр Вейн",
              label: "подчиняется",
              type_hint: "related_to",
              when: "now",
              certainty: "high",
              quote: { chunk: 0, text: "Мы прибыли в деревню Ольховка" },
            },
          ],
          threads: [
            {
              title: "Нападения гоблинов",
              status: "open",
              description: "Расследовать нападения на тракт.",
              given_by: "Бургомистр Вейн",
              involved: ["Бургомистр Вейн"],
              quote: { chunk: 0, text: "расследовать нападения гоблинов на торговый тракт" },
            },
          ],
          route: [
            {
              place: "Деревня Ольховка",
              parent: "",
              chunk_from: 0,
              chunk_to: 0,
              what_happened: "Отряд прибыл в деревню.",
              quote: { chunk: 0, text: "Мы прибыли в деревню Ольховка" },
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
    assert.ok(records.rows.some((r) => r.kind === "entity" && r.key === "бургомистр вейн"));
    assert.ok(records.rows.some((r) => r.kind === "thread" && r.key === "нападения гоблинов"));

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
      "[00:01] Speaker 1: В таверне шумно.",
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
      "[00:01] Speaker 1: Мы спасли торговца Олафа.",
    ]);
    await addSessionWithTranscript(f.pool, f.dir, f.campaignId, s2Slug, [
      "[00:01] Speaker 1: Торговец Олаф продает нам целебные зелья в благодарность.",
    ]);

    let promptUserHeaders: string[] = [];
    const trackingLlm: LLMProvider = {
      async complete(req: LLMCompletionRequest) {
        promptUserHeaders.push(req.user);
        req.onUsage?.({ model: req.model!, costUsd: 0.01, finishReason: "stop" });
        return JSON.stringify({
          entities: [
            {
              name: "Торговец Олаф",
              type: "character",
              role: "npc",
              aliases: ["Олаф"],
              description: "Благодарный купец.",
              status: "жив",
              known: true,
              quotes: [{ chunk: 0, text: "Торговец Олаф" }],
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

    // Verify session 2 prompt included Торговец Олаф in "ИЗВЕСТНО ИЗ ПРОШЛЫХ СЕССИЙ"
    assert.ok(promptUserHeaders.length >= 1);
    assert.match(promptUserHeaders[0], /ИЗВЕСТНО ИЗ ПРОШЛЫХ СЕССИЙ/);
    assert.match(promptUserHeaders[0], /Торговец Олаф/);
  } finally {
    await f.cleanup();
  }
});

test("K2 notes builder extra: provider error after first call marks status failed and settles partial cost in ledger", async () => {
  const f = await setupCampaignFixture(0.50);
  try {
    const sessionSlug = "session-partial-fail";
    await addSessionWithTranscript(f.pool, f.dir, f.campaignId, sessionSlug, [
      "[00:01] Speaker 1: В таверне шумно. Бургомистр Вейн просит о помощи.",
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
                name: "Бургомистр Вейн",
                type: "character",
                role: "npc",
                aliases: [],
                description: "Глава города.",
                status: "жив",
                quotes: [{ chunk: 0, text: "Бургомистр Вейн" }],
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

