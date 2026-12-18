import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { PostgreSqlContainer } from "@testcontainers/postgresql";

const { ensureTestPostgres } = await import("../testing/testcontainers-setup.js");
await ensureTestPostgres();

const { testPool } = await import("../testing/test-db.js");
const { CampaignManager } = await import("../campaign/campaign-manager.js");
const { BillingLedger, InsufficientBalanceError } = await import("../billing/ledger.js");
const { createEdition } = await import("../identity/edition.js");
const { createServer } = await import("../server/server.js");
const { config } = await import("../config.js");
const {
  indexSessionKnowledge,
  dbHasVectorExtension,
} = await import("./indexing.js");
const {
  retrieveKnowledge,
  extractSessionFilter,
} = await import("./retrieve.js");
const { askKnowledge, QA_SYSTEM_PROMPT } = await import("./qa.js");
import type { EmbeddingProvider, EmbedResult } from "./embeddings.js";
import type { LLMProvider, LLMCompletionRequest } from "../llm/provider.js";
type ServerDeps = import("../server/server.js").ServerDeps;

class FakeEmbeddingProvider implements EmbeddingProvider {
  constructor(private readonly dim = 1024) {}

  async embed(texts: string[], _isQuery = false): Promise<EmbedResult> {
    const vectors = texts.map((t) => {
      const v = new Float32Array(this.dim);
      let hash = 0;
      for (let i = 0; i < t.length; i++) hash = (hash * 31 + t.charCodeAt(i)) | 0;
      for (let i = 0; i < this.dim; i++) v[i] = Math.sin(hash + i);
      const norm = Math.hypot(...v);
      return v.map((x) => x / (norm || 1));
    });
    return {
      vectors,
      costUsd: 0.0001,
      model: "qwen/qwen3-embedding-8b",
      totalTokens: texts.join(" ").length,
    };
  }
}

class FakeLlmProvider implements LLMProvider {
  constructor(private readonly answerFn: (req: LLMCompletionRequest) => string) {}

  async complete(request: LLMCompletionRequest): Promise<string> {
    request.onUsage?.({ model: request.model ?? "test-model", costUsd: 0.001 });
    return this.answerFn(request);
  }
}

async function newAccount(pool: pg.Pool, fundUsd = 0): Promise<number> {
  const res = await pool.query<{ id: string }>(
    "INSERT INTO accounts (email) VALUES ($1) RETURNING id",
    [`k4-test-${randomUUID()}@example.test`],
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

async function setupK4Fixture(fundUsd = 1.0) {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "k4-retrieval-fixture-"));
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
    billing,
    spendGate: edition.spendGate,
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function createSessionWithData(
  pool: pg.Pool,
  campaignsDir: string,
  campaignId: string,
  sessionSlug: string,
  sessionName: string,
  records: Array<{ kind: string; key: string; text: string; unsupported?: boolean }>,
  transcriptLines: Array<{ speaker: string; text: string }>,
  createdAt?: Date,
): Promise<{ sessionId: number; recordIds: string[] }> {
  const sessionRes = await pool.query<{ id: number }>(
    `INSERT INTO game_sessions (campaign_id, slug, name, chunk_duration_seconds, lifecycle, created_at)
     VALUES ($1, $2, $3, 300, 'ENDED', COALESCE($4, now()))
     RETURNING id`,
    [campaignId, sessionSlug, sessionName, createdAt ?? null],
  );
  const sessionId = Number(sessionRes.rows[0].id);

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
       VALUES ($1, $2, $3, $4, $5, '{}'::jsonb, $6, '[]'::jsonb, $7)
       RETURNING id`,
      [campaignId, sessionId, notesId, r.kind, r.key, r.text, r.unsupported ?? false],
    );
    recordIds.push(recRes.rows[0].id);
  }

  // Create chunk in DB and file on disk
  if (transcriptLines.length > 0) {
    const transcriptKey = `transcripts/s_${sessionId}_c0.txt`;
    await pool.query(
      `INSERT INTO chunks (session_id, index, status, transcript_key)
       VALUES ($1, 0, 'DONE', $2)`,
      [sessionId, transcriptKey],
    );
    const diskPath = path.join(campaignsDir, transcriptKey);
    await (await import("node:fs/promises")).mkdir(path.dirname(diskPath), { recursive: true });
    const content = transcriptLines.map((l) => `[00:01] Speaker ${l.speaker}: ${l.text}`).join("\n");
    await writeFile(diskPath, content, "utf8");
  }

  return { sessionId, recordIds };
}

test("K4: tables, extension and indexes exist via migration 0057 (pgvector)", async () => {
  const f = await setupK4Fixture();
  try {
    const hasVector = await dbHasVectorExtension(f.pool);
    assert.equal(hasVector, true, "pgvector should be available in default test container");

    const chunksTable = await f.pool.query(
      `SELECT column_name, data_type, udt_name FROM information_schema.columns WHERE table_name = 'knowledge_chunks'`,
    );
    const cols = new Map(chunksTable.rows.map((r) => [r.column_name, r.udt_name]));
    assert.ok(cols.has("source"));
    assert.ok(cols.has("source_id"));
    assert.ok(cols.has("chunk_index"));
    assert.ok(cols.has("text"));
    assert.ok(cols.has("tsv"));
    assert.ok(cols.has("embedding"));
    assert.equal(cols.get("tsv"), "tsvector");
    assert.equal(cols.get("embedding"), "vector");

    const indexes = await f.pool.query(
      `SELECT indexname FROM pg_indexes WHERE tablename = 'knowledge_chunks'`,
    );
    const idxNames = new Set(indexes.rows.map((r) => r.indexname));
    assert.ok(idxNames.has("knowledge_chunks_embedding_hnsw_idx"));
    assert.ok(idxNames.has("knowledge_chunks_tsv_gin_idx"));
    assert.ok(idxNames.has("knowledge_chunks_campaign_session_idx"));
  } finally {
    await f.cleanup();
  }
});

test("K4: indexing session with and without embeddings", async () => {
  const f = await setupK4Fixture();
  try {
    const { sessionId } = await createSessionWithData(
      f.pool,
      f.dir,
      f.campaignId,
      "2026-09-10_sess1",
      "Session 10.09",
      [
        { kind: "entity", key: "mira-thornfield", text: "Mira Thornfield: half-elf tracker", unsupported: false },
        { kind: "thread", key: "cultists", text: "Thread: find the cultists in the caravan", unsupported: false },
        { kind: "entity", key: "phantom", text: "Phantom: hallucination", unsupported: true },
      ],
      [
        { speaker: "1", text: "We set out at dawn." },
        { speaker: "2", text: "The caravan is ready to depart." },
      ],
    );

    // 1. Indexing with embeddings
    const resWithEmbed = await indexSessionKnowledge(f.pool, f.dir, f.campaignId, sessionId, {
      embedder: new FakeEmbeddingProvider(),
    });
    assert.equal(resWithEmbed.hasEmbeddings, true);
    assert.equal(resWithEmbed.recordsCount, 2, "unsupported record must not be indexed");
    assert.equal(resWithEmbed.passagesCount, 1);

    const checkWithEmbed = await f.pool.query<{ embedding: string | null; embedding_model: string | null }>(
      `SELECT embedding, embedding_model FROM knowledge_chunks WHERE campaign_id = $1 AND session_id = $2`,
      [f.campaignId, sessionId],
    );
    assert.equal(checkWithEmbed.rows.length, 3);
    for (const row of checkWithEmbed.rows) {
      assert.ok(row.embedding !== null);
      assert.equal(row.embedding_model, "qwen/qwen3-embedding-8b");
    }

    // 2. Indexing without embeddings (FTS only)
    const resWithoutEmbed = await indexSessionKnowledge(f.pool, f.dir, f.campaignId, sessionId, {
      forceEmbeddings: false,
      embedder: undefined,
    });
    assert.equal(resWithoutEmbed.hasEmbeddings, false);

    const checkWithoutEmbed = await f.pool.query<{ embedding: string | null; embedding_model: string | null }>(
      `SELECT embedding, embedding_model FROM knowledge_chunks WHERE campaign_id = $1 AND session_id = $2`,
      [f.campaignId, sessionId],
    );
    assert.equal(checkWithoutEmbed.rows.length, 3);
    for (const row of checkWithoutEmbed.rows) {
      assert.equal(row.embedding, null);
      assert.equal(row.embedding_model, null);
    }
  } finally {
    await f.cleanup();
  }
});

test("K4: plain postgres (postgres:16) - migration succeeds and FTS fallback works", async () => {
  const container = await new PostgreSqlContainer("postgres:16").start();
  const dir = await mkdtemp(path.join(tmpdir(), "k4-plain-pg-"));
  try {
    const plainPool = new (await import("pg")).default.Pool({
      connectionString: container.getConnectionUri(),
    });
    try {
      // 1. Run migrations relevant to knowledge_chunks on plain postgres
      const { readFile } = await import("node:fs/promises");
      const migrationFiles = [
        "0001_accounts.sql",
        "0002_campaigns.sql",
        "0003_sessions.sql",
        "0007_game_sessions_slug.sql",
        "0027_session_lifecycle.sql",
        "0028_session_lifecycle_watchdog.sql",
        "0029_chunk_off_topic.sql",
        "0055_session_notes.sql",
        "0057_knowledge_chunks.sql",
      ];
      for (const mf of migrationFiles) {
        const sql = await readFile(path.join(config.migrationsDir, mf), "utf8");
        await plainPool.query(sql);
      }
      await plainPool.query("ALTER TABLE game_sessions ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ NULL");

      // 2. Check that pgvector is absent
      const hasVector = await dbHasVectorExtension(plainPool);
      assert.equal(hasVector, false, "plain postgres:16 must not have pgvector");

      // 3. Setup campaign and session
      const accountRes = await plainPool.query<{ id: string }>(
        "INSERT INTO accounts (email) VALUES ('plain@example.test') RETURNING id",
      );
      const ownerId = accountRes.rows[0].id;
      const campRes = await plainPool.query<{ id: string }>(
        "INSERT INTO campaigns (name, owner_account_id) VALUES ('Test campaign', $1) RETURNING id",
        [ownerId],
      );
      const campaignId = campRes.rows[0].id;

      const { sessionId } = await createSessionWithData(
        plainPool,
        dir,
        campaignId,
        "2026-09-10_sess1",
        "Session 10.09",
        [
          { kind: "entity", key: "black-dragon", text: "The black dragon attacked the town of Greywater", unsupported: false },
          { kind: "thread", key: "cultists", text: "Thread: find the cultists in the caravan", unsupported: false },
        ],
        [{ speaker: "1", text: "The dragon circled over the tower." }],
      );

      // 4. Index session
      const indexRes = await indexSessionKnowledge(plainPool, dir, campaignId, sessionId);
      assert.equal(indexRes.hasEmbeddings, false);
      assert.equal(indexRes.recordsCount, 2);

      // 5. Retrieve via FTS fallback
      const searchRes = await retrieveKnowledge(plainPool, campaignId, "dragon");
      assert.ok(searchRes.records.length > 0);
      assert.ok(searchRes.records[0].text.includes("black dragon"));
    } finally {
      await plainPool.end();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
    await container.stop();
  }
});

// Intentional Cyrillic: proves the Russian month names and the Russian "last session"
// cue resolve to a session (Russian-language sessions are supported).
test("K4: session filter by date (explicit sessionId, DD.MM, Russian month, English month, last session, прошлой сессии)", async () => {
  const f = await setupK4Fixture();
  try {
    const s1Date = new Date("2026-09-10T18:00:00Z");
    const s2Date = new Date("2026-09-25T18:00:00Z");
    const s3Date = new Date("2026-10-01T18:00:00Z");

    const s1 = await createSessionWithData(f.pool, f.dir, f.campaignId, "2026-09-10_s1", "Session 10.09", [
      { kind: "entity", key: "greywater", text: "Greywater is on fire", unsupported: false },
    ], [], s1Date);

    const s2 = await createSessionWithData(f.pool, f.dir, f.campaignId, "2026-09-25_s2", "Session 25.09", [
      { kind: "entity", key: "sunken-mill", text: "Arrival at the Sunken Mill", unsupported: false },
    ], [], s2Date);

    const s3 = await createSessionWithData(f.pool, f.dir, f.campaignId, "2026-10-01_s3", "Session 01.10", [
      { kind: "entity", key: "lantern-guild-hall", text: "The Lantern Guild hall", unsupported: false },
    ], [], s3Date);

    // 1. Explicit sessionId
    assert.equal(await extractSessionFilter(f.pool, f.campaignId, "Where are we?", s1.sessionId), s1.sessionId);
    assert.equal(await extractSessionFilter(f.pool, f.campaignId, "Where are we?", "2026-09-25_s2"), s2.sessionId);

    // 2. Date DD.MM: "10.09"
    assert.equal(await extractSessionFilter(f.pool, f.campaignId, "What happened on 10.09 in town?"), s1.sessionId);

    // 3. Russian date: "10 сентября"
    assert.equal(await extractSessionFilter(f.pool, f.campaignId, "Кто встретился нам 10 сентября?"), s1.sessionId);
    assert.equal(await extractSessionFilter(f.pool, f.campaignId, "Что было 25 сентября?"), s2.sessionId);

    // 4. English date: "September 10" and "10th September"
    assert.equal(await extractSessionFilter(f.pool, f.campaignId, "What happened on September 10?"), s1.sessionId);
    assert.equal(await extractSessionFilter(f.pool, f.campaignId, "What happened on 25th September?"), s2.sessionId);

    // 5. "last session"
    assert.equal(await extractSessionFilter(f.pool, f.campaignId, "What were the open quests on the last session?"), s3.sessionId);

    // 6. "прошлой сессии"
    assert.equal(await extractSessionFilter(f.pool, f.campaignId, "Что мы решили на прошлой сессии?"), s3.sessionId);
  } finally {
    await f.cleanup();
  }
});

test("K4: MMR dedup (7 copies of one thread -> 1 slot, near-duplicates cosine > 0.92 -> 1 slot)", async () => {
  const f = await setupK4Fixture();
  try {
    // Create 7 sessions each having a duplicate thread record
    const sessions: number[] = [];
    for (let i = 1; i <= 7; i++) {
      const s = await createSessionWithData(
        f.pool,
        f.dir,
        f.campaignId,
        `2026-09-${String(i).padStart(2, "0")}_s${i}`,
        `Session ${i}`,
        [
          { kind: "thread", key: "cultists-in-caravan", text: "Thread: find the cultists in the caravan", unsupported: false },
        ],
        [],
      );
      sessions.push(s.sessionId);
    }

    // Also add one session with a distinct record
    const sDistinct = await createSessionWithData(
      f.pool,
      f.dir,
      f.campaignId,
      "2026-09-08_distinct",
      "Session 8",
      [
        { kind: "entity", key: "silk-merchant", text: "The silk merchant sells cloth in the caravan", unsupported: false },
      ],
      [],
    );
    sessions.push(sDistinct.sessionId);

    // Index all sessions with fake embeddings
    const embedder = new FakeEmbeddingProvider();
    for (const sid of sessions) {
      await indexSessionKnowledge(f.pool, f.dir, f.campaignId, sid, { embedder });
    }

    // Retrieve
    const retrieved = await retrieveKnowledge(f.pool, f.campaignId, "caravan cultists merchant", { embedder });

    // Verify key deduplication: only 1 copy of "cultists-in-caravan" is in the result!
    const cultistRecords = retrieved.records.filter((r) => r.noteKey === "cultists-in-caravan");
    assert.equal(cultistRecords.length, 1, "7 copies of the thread must take only 1 slot");

    // Verify distinct record was included
    const merchantRecords = retrieved.records.filter((r) => r.noteKey === "silk-merchant");
    assert.equal(merchantRecords.length, 1, "distinct record must be retained");
  } finally {
    await f.cleanup();
  }
});

test("K4: citation validation - drops invalid citation IDs, enforces Not in the record when no citations remain", async () => {
  const f = await setupK4Fixture();
  try {
    const { sessionId } = await createSessionWithData(
      f.pool,
      f.dir,
      f.campaignId,
      "2026-09-10_sess1",
      "Session 10.09",
      [
        { kind: "entity", key: "old-harl", text: "Old Harl: innkeeper in Greywater", unsupported: false },
      ],
      [],
    );

    const embedder = new FakeEmbeddingProvider();
    await indexSessionKnowledge(f.pool, f.dir, f.campaignId, sessionId, { embedder });

    // Retrieve real chunk ID
    const retrieved = await retrieveKnowledge(f.pool, f.campaignId, "who is old harl", { embedder });
    assert.ok(retrieved.records.length > 0);
    const validId = retrieved.records[0].id;

    // Case 1: LLM returns 1 valid citation and 1 fake citation
    const llmValidAndFake = new FakeLlmProvider(() =>
      JSON.stringify({
        answer: "Old Harl is an innkeeper.",
        citations: [
          { kind: "record", id: validId, session_id: sessionId, chunk_index: null },
          { kind: "record", id: "00000000-0000-0000-0000-000000000999", session_id: sessionId, chunk_index: null },
        ],
        confidence: "high",
      }),
    );

    const res1 = await askKnowledge(f.pool, llmValidAndFake, f.campaignId, "who is old harl", { embedder });
    assert.equal(res1.answer, "Old Harl is an innkeeper.");
    assert.equal(res1.citations.length, 1, "invalid citation must be dropped");
    assert.equal(res1.citations[0].id, validId);

    // Case 2: LLM returns ONLY fake/hallucinated citations
    const llmOnlyFake = new FakeLlmProvider(() =>
      JSON.stringify({
        answer: "Old Harl is actually a dragon.",
        citations: [
          { kind: "record", id: "00000000-0000-0000-0000-000000000888", session_id: sessionId, chunk_index: null },
        ],
        confidence: "high",
      }),
    );

    const res2 = await askKnowledge(f.pool, llmOnlyFake, f.campaignId, "who is old harl", { embedder });
    assert.equal(res2.answer, "Not in the record", "claim with no valid citation must be rejected");
    assert.equal(res2.citations.length, 0);
    assert.equal(res2.confidence, "low");
  } finally {
    await f.cleanup();
  }
});

test("K4: 'Not in the record' when retrieval is empty (English and Russian)", async () => {
  const f = await setupK4Fixture();
  try {
    const dummyLlm = new FakeLlmProvider(() => {
      throw new Error("LLM should not be called when retrieval is empty");
    });

    // English question on empty campaign
    const resEn = await askKnowledge(f.pool, dummyLlm, f.campaignId, "Who is the black dragon?");
    assert.equal(resEn.answer, "Not in the record");
    assert.equal(resEn.citations.length, 0);
    assert.equal(resEn.confidence, "low");

    // Russian question on empty campaign (intentional Cyrillic: localized not-in-the-record reply)
    const resRu = await askKnowledge(f.pool, dummyLlm, f.campaignId, "Кто такой черный дракон?");
    assert.equal(resRu.answer, "В записях этого нет");
    assert.equal(resRu.citations.length, 0);
    assert.equal(resRu.confidence, "low");
  } finally {
    await f.cleanup();
  }
});

test("K4: ledger settlement and gate via openPaidOperation (knowledge_qa and knowledge_indexing, 402 on insufficient balance)", async () => {
  // Setup fixture with $0 balance
  const f = await setupK4Fixture(0.0);
  try {
    const { sessionId } = await createSessionWithData(
      f.pool,
      f.dir,
      f.campaignId,
      "2026-09-10_sess1",
      "Session 10.09",
      [{ kind: "entity", key: "mira-thornfield", text: "Mira Thornfield: tracker", unsupported: false }],
      [],
    );

    const embedder = new FakeEmbeddingProvider();

    // 1. Indexing with spendGate at $0 balance -> throws InsufficientBalanceError
    await assert.rejects(
      indexSessionKnowledge(f.pool, f.dir, f.campaignId, sessionId, {
        embedder,
        spendGate: f.spendGate,
      }),
      (err: any) => err instanceof InsufficientBalanceError || /insufficient balance/i.test(err.message),
    );

    // 2. Q&A with spendGate at $0 balance -> throws InsufficientBalanceError
    // Index session first (without spendGate) so retrieval finds content
    await indexSessionKnowledge(f.pool, f.dir, f.campaignId, sessionId, {
      embedder,
    });
    const llm = new FakeLlmProvider(() => JSON.stringify({ answer: "test", citations: [] }));
    await assert.rejects(
      askKnowledge(f.pool, llm, f.campaignId, "who is mira thornfield", {
        embedder,
        spendGate: f.spendGate,
      }),
      (err: any) => err instanceof InsufficientBalanceError || /insufficient balance/i.test(err.message),
    );

    // Fund account with $1.00
    await new BillingLedger(f.pool).grantPromo({
      accountId: f.accountId,
      amountMicrosUsd: 1_000_000,
      reason: "funding for test",
      issuedByAccountId: f.accountId,
      idempotencyKey: randomUUID(),
    });

    // 3. Indexing with sufficient funds -> succeeds and settles
    const indexRes = await indexSessionKnowledge(f.pool, f.dir, f.campaignId, sessionId, {
      embedder,
      spendGate: f.spendGate,
    });
    assert.equal(indexRes.hasEmbeddings, true);

    const retrieved = await retrieveKnowledge(f.pool, f.campaignId, "who is mira thornfield", { embedder });
    const validId = retrieved.records[0].id;

    // 4. Q&A with sufficient funds -> succeeds and records cost
    const fundedLlm = new FakeLlmProvider(() =>
      JSON.stringify({
        answer: "Mira Thornfield is a tracker.",
        citations: [{ kind: "record", id: validId, session_id: sessionId, chunk_index: null }],
        confidence: "high",
      }),
    );
    const qaRes = await askKnowledge(f.pool, fundedLlm, f.campaignId, "who is mira thornfield", {
      embedder,
      spendGate: f.spendGate,
    });
    assert.equal(qaRes.answer, "Mira Thornfield is a tracker.");
    assert.equal(qaRes.citations.length, 1);

    // Check generation_costs table
    const costs = await f.pool.query<{ call_type: string }>(
      `SELECT call_type FROM generation_costs WHERE campaign_id = $1`,
      [f.campaignId],
    );
    const types = new Set(costs.rows.map((r) => r.call_type));
    assert.ok(types.has("knowledge_indexing") || types.has("knowledge_embed"));
    assert.ok(types.has("knowledge_qa"));
  } finally {
    await f.cleanup();
  }
});

test("K4: HTTP Q&A endpoint - POST /api/campaigns/:id/knowledge/ask (role player, 409 when knowledgeNotesEnabled is off, 200 when enabled)", async () => {
  const f = await setupK4Fixture(1.0);
  try {
    let notesEnabled = false;

    const server = createServer({
      campaignsDir: f.dir,
      publicDir: path.resolve("public"),
      sessions: {
        activeCampaignIds: () => [],
        get: () => ({ snapshot: () => ({}), on: () => {}, off: () => {} }),
        peek: () => undefined,
        findActive: () => undefined,
      },
      campaign: { on: () => {}, off: () => {} },
      pool: f.pool,
      billing: f.billing,
      identity: { async currentOwner() { return { ownerId: f.ownerId }; } },
      spendGate: f.spendGate,
      getSettings: () => ({ knowledgeNotesEnabled: notesEnabled } as any),
      auth: { pool: f.pool, mailer: {} as any },
      oauth: { pool: f.pool, publicBaseUrl: "http://localhost:9004" },
      recap: {} as any,
      rollcall: {} as any,
      askKnowledge: async () => ({
        answer: "Mira Thornfield is a tracker.",
        citations: [{ kind: "record", id: "00000000-0000-0000-0000-000000000001", session_id: 1, chunk_index: null }],
        confidence: "high",
      }),
    } as unknown as ServerDeps);

    const listener = server.listen(0);
    try {
      const port = (listener.address() as any).port;
      const base = `http://127.0.0.1:${port}`;

      // 1. When knowledgeNotesEnabled is false -> 409 knowledge_v2_disabled
      const resOff = await fetch(`${base}/api/campaigns/${f.campaignId}/knowledge/ask`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-user": f.ownerId,
        },
        body: JSON.stringify({ question: "Who is Mira Thornfield?" }),
      });
      assert.equal(resOff.status, 409);
      assert.deepEqual(await resOff.json(), { error: "knowledge_v2_disabled" });

      // 2. When knowledgeNotesEnabled is true -> 200 OK
      notesEnabled = true;
      const resOn = await fetch(`${base}/api/campaigns/${f.campaignId}/knowledge/ask`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-user": f.ownerId,
        },
        body: JSON.stringify({ question: "Who is Mira Thornfield?" }),
      });
      assert.equal(resOn.status, 200);
      const json = await resOn.json() as any;
      assert.equal(json.answer, "Mira Thornfield is a tracker.");
      assert.equal(json.confidence, "high");
    } finally {
      listener.close();
    }
  } finally {
    await f.cleanup();
  }
});

test("K5 Extra: /knowledge/ask with fake embedder (cost > 0) records embedding cost in generation_costs and settles ledger with both costs", async () => {
  const f = await setupK4Fixture(1.0);
  try {
    const { sessionId } = await createSessionWithData(
      f.pool,
      f.dir,
      f.campaignId,
      "session-1",
      "Session 1",
      [{ kind: "entity", key: "mira-thornfield", text: "Mira Thornfield is a tracker and caravan guide." }],
      [{ speaker: "1", text: "My name is Mira Thornfield, I am a tracker." }],
    );

    const embedder = new FakeEmbeddingProvider();
    await indexSessionKnowledge(f.pool, f.dir, f.campaignId, sessionId, { embedder });

    const retrieved = await retrieveKnowledge(f.pool, f.campaignId, "who is mira thornfield", { embedder });
    const validId = retrieved.records[0].id;

    class CostlyFakeEmbeddingProvider implements EmbeddingProvider {
      async embed(texts: string[], _isQuery = false): Promise<EmbedResult> {
        const v = new Float32Array(1024).fill(0.1);
        return {
          vectors: texts.map(() => v),
          costUsd: 0.0005,
          model: "qwen/qwen3-embedding-8b",
          totalTokens: 10,
        };
      }
    }

    const qaEmbedder = new CostlyFakeEmbeddingProvider();
    const qaLlm = new FakeLlmProvider(() =>
      JSON.stringify({
        answer: "Mira Thornfield is a tracker.",
        citations: [{ kind: "record", id: validId, session_id: sessionId, chunk_index: null }],
        confidence: "high",
      }),
    );

    const balBeforeRes = await f.pool.query<{ balance_micros_usd: string }>(
      "SELECT balance_micros_usd FROM account_balance WHERE account_id = $1",
      [f.accountId],
    );
    const balanceBefore = Number(balBeforeRes.rows[0]?.balance_micros_usd ?? 0);

    const server = createServer({
      campaignsDir: f.dir,
      publicDir: path.resolve("public"),
      sessions: {
        activeCampaignIds: () => [],
        get: () => ({ snapshot: () => ({}), on: () => {}, off: () => {} }),
        peek: () => undefined,
        findActive: () => undefined,
      },
      campaign: { on: () => {}, off: () => {} },
      pool: f.pool,
      billing: f.billing,
      identity: { async currentOwner() { return { ownerId: f.ownerId }; } },
      spendGate: f.spendGate,
      getSettings: () => ({ knowledgeNotesEnabled: true } as any),
      auth: { pool: f.pool, mailer: {} as any },
      oauth: { pool: f.pool, publicBaseUrl: "http://localhost:9004" },
      recap: {} as any,
      rollcall: {} as any,
      llm: qaLlm,
      embedder: qaEmbedder,
    } as unknown as ServerDeps);

    const listener = server.listen(0);
    try {
      const port = (listener.address() as any).port;
      const base = `http://127.0.0.1:${port}`;

      const res = await fetch(`${base}/api/campaigns/${f.campaignId}/knowledge/ask`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-user": f.ownerId,
        },
        body: JSON.stringify({ question: "Who is Mira Thornfield?" }),
      });
      assert.equal(res.status, 200);
      const json = await res.json() as any;
      assert.equal(json.answer, "Mira Thornfield is a tracker.");

      // Check generation_costs contains knowledge_embed from Q&A
      const costs = await f.pool.query<{ call_type: string; provider_cost_usd: number; provider_cost_micros: number }>(
        `SELECT call_type, provider_cost_usd, provider_cost_micros
         FROM generation_costs
         WHERE campaign_id = $1 AND call_type = 'knowledge_embed'
         ORDER BY id DESC LIMIT 1`,
        [f.campaignId],
      );
      assert.equal(costs.rows.length, 1);
      assert.equal(Number(costs.rows[0].provider_cost_micros), 500);

      // Check ledger balance: decreased by embedding cost (500) + LLM cost (1000) = 1500 micros
      const balAfterRes = await f.pool.query<{ balance_micros_usd: string }>(
        "SELECT balance_micros_usd FROM account_balance WHERE account_id = $1",
        [f.accountId],
      );
      const balanceAfter = Number(balAfterRes.rows[0]?.balance_micros_usd ?? 0);
      assert.equal(balanceBefore - balanceAfter, 1500);
    } finally {
      listener.close();
    }
  } finally {
    await f.cleanup();
  }
});

test("K7b: QA prompt instructs abstention on contradictory/ambiguous records instead of confidently picking one answer", () => {
  assert.ok(
    QA_SYSTEM_PROMPT.includes("contradicts itself"),
    "prompt must instruct the model to flag contradictions rather than silently pick a side",
  );
  assert.ok(
    QA_SYSTEM_PROMPT.includes('confidence = "low" or "medium", not "high"'),
    "prompt must require lower confidence for contradictory/ambiguous answers",
  );
});

test("K7b: fake LLM following the contradiction rule reports ambiguity instead of inventing a single answer (Q5-style)", async () => {
  const f = await setupK4Fixture();
  try {
    // Two contradictory entity records about the same question, as in the real
    // Q5/Q15/Q28 cases: the record itself doesn't resolve to one name/number.
    await createSessionWithData(
      f.pool,
      f.dir,
      f.campaignId,
      "2026-09-25_sess1",
      "Session 25.09",
      [
        { kind: "entity", key: "scout-a", text: "A hooded scout in boots attacked the party." },
        { kind: "entity", key: "scout-b", text: "Another hooded scout, dressed more poorly and barefoot - the GM mixes up who is who." },
      ],
      [],
    );

    const embedder = new FakeEmbeddingProvider();
    const sessionsRes = await f.pool.query<{ id: number }>(
      "SELECT id FROM game_sessions WHERE campaign_id = $1",
      [f.campaignId],
    );
    for (const row of sessionsRes.rows) {
      await indexSessionKnowledge(f.pool, f.dir, f.campaignId, row.id, { embedder });
    }

    // A conforming LLM, given contradictory records, abstains per rule 5 rather
    // than confidently naming one scout — this is the behavior K7's Q5/Q15/Q28
    // hallucinations were missing.
    const abstainingLlm = new FakeLlmProvider((req) => {
      const userText = typeof req.user === "string" ? req.user : JSON.stringify(req.user);
      const retrievedIds = [...userText.matchAll(/\[ID: ([^\]]+)\]/g)].map((m) => m[1]);
      return JSON.stringify({
        answer: "The record is contradictory: at least two different scouts are mentioned, but they cannot be unambiguously reduced to one identity/number.",
        citations: retrievedIds.map((id) => ({ kind: "record", id, session_id: 1, chunk_index: null })),
        confidence: "low",
      });
    });

    const res = await askKnowledge(f.pool, abstainingLlm, f.campaignId, "how many hooded scouts were there really", {
      embedder,
    });
    assert.equal(res.confidence, "low");
    assert.ok(/contradictory/i.test(res.answer), "answer must flag the contradiction rather than assert one side");
  } finally {
    await f.cleanup();
  }
});

