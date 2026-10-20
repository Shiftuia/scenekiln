import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createServer } from "./server.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { testPool } from "../testing/test-db.js";
import { BillingLedger } from "../billing/ledger.js";
import { createEdition } from "../identity/edition.js";
import { insertCoreEntity, linkCoreEntitySource } from "../knowledge/core/storage.js";
import { config } from "../config.js";
import type { ServerDeps } from "./server.js";
import type { GlobalSettings } from "../types.js";

test("Knowledge v2 endpoints: core with sources, citations fragment, notes list, estimate, and build", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "kv2-routes-test-"));
  const pool = await testPool();

  const acctRes = await pool.query<{ id: string }>(
    "INSERT INTO accounts (email) VALUES ($1) RETURNING id",
    [`kv2-routes-${randomUUID()}@example.test`],
  );
  const accountId = Number(acctRes.rows[0].id);
  const ownerId = String(accountId);

  const billing = new BillingLedger(pool);
  await billing.grantPromo({
    accountId,
    amountMicrosUsd: 1_000_000,
    reason: "test funding",
    issuedByAccountId: accountId,
    idempotencyKey: randomUUID(),
  });
  const edition = createEdition("hosted", billing);

  const campaignMgr = new CampaignManager(pool, dir);
  const campaign = await campaignMgr.createCampaign("Кампания Северных Земель", undefined, ownerId);
  const campaignId = campaign.id;

  // Insert session
  const sessRes = await pool.query<{ id: number }>(
    `INSERT INTO game_sessions (campaign_id, slug, name, chunk_duration_seconds, lifecycle)
     VALUES ($1, 'session-1', 'Первая сессия', 300, 'ENDED')
     RETURNING id`,
    [campaignId],
  );
  const sessionId = Number(sessRes.rows[0].id);

  // Insert session_notes
  const notesRes = await pool.query<{ id: string }>(
    `INSERT INTO session_notes (campaign_id, session_id, model, prompt_version, status, metrics, cost_micros)
     VALUES ($1, $2, 'test-model', 'k2-v1', 'done', '{"quotes_total": 5, "quotes_verified": 4}'::jsonb, 24000)
     RETURNING id`,
    [campaignId, sessionId],
  );
  const notesId = notesRes.rows[0].id;

  // Insert note_records
  const noteRecRes = await pool.query<{ id: string }>(
    `INSERT INTO note_records (campaign_id, session_id, notes_id, kind, key, text, quotes)
     VALUES ($1, $2, $3, 'entity', 'варвар торвальд', 'Торвальд — вождь северного племени.', '[{"chunk": 1, "text": "Я Торвальд, вождь"}]'::jsonb)
     RETURNING id`,
    [campaignId, sessionId, notesId],
  );
  const noteRecId = noteRecRes.rows[0].id;

  // Insert core entity and link source
  const coreEntity = await insertCoreEntity(pool, {
    campaign_id: campaignId,
    kind: "npc",
    canonical_name: "Торвальд",
    aliases: ["Вождь"],
    summary: "Вождь северного племени.",
    current_status: "жив",
  });
  await linkCoreEntitySource(pool, coreEntity.id, noteRecId);

  // Insert knowledge_chunks for citation lookup
  const chunkRes = await pool.query<{ id: string }>(
    `INSERT INTO knowledge_chunks (campaign_id, session_id, source, source_id, chunk_index, text)
     VALUES ($1, $2, 'transcript', 'chunk-14', 14, 'Мы вошли в древнюю гробницу и увидели Торвальда.')
     RETURNING id`,
    [campaignId, sessionId],
  );
  const citationChunkId = chunkRes.rows[0].id;

  let notesEnabled = true;

  const app = createServer({
    campaignsDir: dir,
    publicDir: path.resolve("public"),
    pool,
    billing,
    identity: { async currentOwner() { return { ownerId }; } },
    spendGate: edition.spendGate,
    getSettings: () => ({ knowledgeNotesEnabled: notesEnabled } as GlobalSettings),
    campaign: { on: () => {}, off: () => {} },
    sessions: {
      activeCampaignIds: () => [],
      get: () => ({ snapshot: () => ({}), on: () => {}, off: () => {} }),
      peek: () => undefined,
      findActive: () => undefined,
    },
    llm: {
      async complete() { return "{}"; },
    } as any,
    auth: { pool, mailer: {} as any },
    oauth: { pool, publicBaseUrl: "http://localhost:9004" },
    recap: {} as any,
    rollcall: {} as any,
  } as unknown as ServerDeps);

  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}/api/campaigns/${campaignId}/knowledge`;

    // 1. GET /core -> entities include sources
    const coreRes = await fetch(`${base}/core`, {
      headers: { "x-forwarded-user": ownerId },
    });
    assert.equal(coreRes.status, 200);
    const coreJson = await coreRes.json() as any;
    assert.equal(coreJson.ok, true);
    assert.ok(Array.isArray(coreJson.entities));
    const thorvald = coreJson.entities.find((e: any) => e.canonical_name === "Торвальд");
    assert.ok(thorvald);
    assert.ok(Array.isArray(thorvald.sources));
    assert.equal(thorvald.sources.length, 1);
    assert.equal(thorvald.sources[0].id, noteRecId);
    assert.equal(thorvald.sources[0].sessionId, sessionId);

    // 2. GET /citations/:id -> returns citation passage
    const citRes = await fetch(`${base}/citations/${citationChunkId}`, {
      headers: { "x-forwarded-user": ownerId },
    });
    assert.equal(citRes.status, 200);
    const citJson = await citRes.json() as any;
    assert.equal(citJson.ok, true);
    assert.equal(citJson.citation.kind, "passage");
    assert.equal(citJson.citation.sessionId, sessionId);
    assert.equal(citJson.citation.chunkIndex, 14);
    assert.match(citJson.citation.text, /Торвальда/);

    // 3. GET /notes -> returns session notes list
    const notesListRes = await fetch(`${base}/notes`, {
      headers: { "x-forwarded-user": ownerId },
    });
    assert.equal(notesListRes.status, 200);
    const notesListJson = await notesListRes.json() as any;
    assert.equal(notesListJson.ok, true);
    assert.ok(Array.isArray(notesListJson.notes));
    const s1Notes = notesListJson.notes.find((n: any) => n.sessionId === sessionId);
    assert.ok(s1Notes);
    assert.equal(s1Notes.status, "done");
    assert.equal(s1Notes.costMicros, 24000);
    assert.equal(s1Notes.costUsd, 0.024);
    assert.equal(s1Notes.metrics.quotes_total, 5);

    // 4. GET /notes/:sessionId/estimate -> returns estimated cost
    const estRes = await fetch(`${base}/notes/${sessionId}/estimate`, {
      headers: { "x-forwarded-user": ownerId },
    });
    assert.equal(estRes.status, 200);
    const estJson = await estRes.json() as any;
    assert.equal(estJson.ok, true);
    assert.ok(typeof estJson.estimatedCostUsd === "number");

    // 5. POST /notes/:sessionId/build -> triggers build notes (requires PAID_CALLS_ENABLED; off by default in tests)
    const originalPaidCallsEnabled = config.paidCallsEnabled;
    config.paidCallsEnabled = true;
    try {
      const buildRes = await fetch(`${base}/notes/${sessionId}/build`, {
        method: "POST",
        headers: { "x-forwarded-user": ownerId },
      });
      assert.equal(buildRes.status, 202);
      const buildJson = await buildRes.json() as any;
      assert.equal(buildJson.ok, true);
      assert.equal(buildJson.status, "running");
    } finally {
      config.paidCallsEnabled = originalPaidCallsEnabled;
    }

    // 5b. POST /notes/:sessionId/build -> 409 paid_calls_disabled when PAID_CALLS_ENABLED is off
    const buildPaidOffRes = await fetch(`${base}/notes/${sessionId}/build`, {
      method: "POST",
      headers: { "x-forwarded-user": ownerId },
    });
    assert.equal(buildPaidOffRes.status, 409);
    const buildPaidOffJson = await buildPaidOffRes.json() as any;
    assert.equal(buildPaidOffJson.error, "paid_calls_disabled");

    // 6. When knowledgeNotesEnabled is false -> POST /notes/:sessionId/build returns 409
    notesEnabled = false;
    const buildOffRes = await fetch(`${base}/notes/${sessionId}/build`, {
      method: "POST",
      headers: { "x-forwarded-user": ownerId },
    });
    assert.equal(buildOffRes.status, 409);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("GET /core returns ALL entities for the UI even when the campaign exceeds the prompt token budget; renderCore still trims for the LLM", async () => {
  const { config } = await import("../config.js");
  const dir = await mkdtemp(path.join(tmpdir(), "kv2-routes-budget-test-"));
  const pool = await testPool();

  const acctRes = await pool.query<{ id: string }>(
    "INSERT INTO accounts (email) VALUES ($1) RETURNING id",
    [`kv2-budget-${randomUUID()}@example.test`],
  );
  const accountId = Number(acctRes.rows[0].id);
  const ownerId = String(accountId);

  const billing = new BillingLedger(pool);
  const edition = createEdition("hosted", billing);

  const campaignMgr = new CampaignManager(pool, dir);
  const campaign = await campaignMgr.createCampaign("Переполненная кампания", undefined, ownerId);
  const campaignId = campaign.id;

  // Seed more entities than fit into a small token budget.
  const originalMaxTokens = config.knowledgeCoreMaxTokens;
  config.knowledgeCoreMaxTokens = 200;
  const entityCount = 83;
  try {
    for (let i = 1; i <= entityCount; i++) {
      await insertCoreEntity(pool, {
        campaign_id: campaignId,
        kind: "npc",
        canonical_name: `Житель ${i}`,
        summary: `Второстепенный персонаж номер ${i}, упомянутый в одной из сессий кампании.`,
        sessions_count: i % 5 + 1,
        mention_count: i,
      });
    }

    const app = createServer({
      campaignsDir: dir,
      publicDir: path.resolve("public"),
      pool,
      billing,
      identity: { async currentOwner() { return { ownerId }; } },
      spendGate: edition.spendGate,
      getSettings: () => ({ knowledgeNotesEnabled: true } as GlobalSettings),
      campaign: { on: () => {}, off: () => {} },
      sessions: {
        activeCampaignIds: () => [],
        get: () => ({ snapshot: () => ({}), on: () => {}, off: () => {} }),
        peek: () => undefined,
        findActive: () => undefined,
      },
      llm: { async complete() { return "{}"; } } as any,
      auth: { pool, mailer: {} as any },
      oauth: { pool, publicBaseUrl: "http://localhost:9004" },
      recap: {} as any,
      rollcall: {} as any,
    } as unknown as ServerDeps);

    const server = app.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const base = `http://127.0.0.1:${address.port}/api/campaigns/${campaignId}/knowledge`;

      const coreRes = await fetch(`${base}/core`, { headers: { "x-forwarded-user": ownerId } });
      assert.equal(coreRes.status, 200);
      const coreJson = await coreRes.json() as any;
      assert.equal(coreJson.ok, true);

      // UI list: all 83 entities present, not just what fits the token budget.
      assert.equal(coreJson.entities.length, entityCount, "the /core route must return every non-merged entity for the UI");

      // The prompt markdown/tokenCount still reflect renderCore's budget trimming.
      assert.ok(coreJson.tokenCount <= 250, `prompt markdown should stay near the ${config.knowledgeCoreMaxTokens}-token budget, got ${coreJson.tokenCount}`);
      const markdownEntityLines = (coreJson.markdown.match(/^- \[npc\]/gm) ?? []).length;
      assert.ok(markdownEntityLines < entityCount, "renderCore's markdown for the LLM prompt must remain trimmed");
    } finally {
      server.close();
    }
  } finally {
    config.knowledgeCoreMaxTokens = originalMaxTokens;
    await rm(dir, { recursive: true, force: true });
  }
});
