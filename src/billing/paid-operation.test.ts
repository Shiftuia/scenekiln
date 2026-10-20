import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { testPool } from "../testing/test-db.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { BillingLedger, InsufficientBalanceError } from "./ledger.js";
import { createEdition } from "../identity/edition.js";
import type { IdentityProvider } from "../identity/identity.js";
import { createServer, type ServerDeps } from "../server/server.js";
import { RecapStore } from "../recap/recap-store.js";
import { DiskObjectStore } from "../storage/disk-object-store.js";
import { SessionManager } from "../session/session-manager.js";
import { CampaignGraphManager } from "../facts/graph-manager.js";
import { extractSessionFacts } from "../facts/session-facts.js";
import { extractSessionCardsForSession } from "../cards/session-cards.js";
import { EntityCardManager } from "../cards/card-manager.js";
import { recordGenerationCost } from "../costs/cost-recorder.js";
import type { LLMProvider } from "../llm/provider.js";
import { openPaidOperation } from "./paid-operation.js";

async function newAccount(pool: pg.Pool, fundUsd = 0): Promise<number> {
  const res = await pool.query<{ id: string }>("INSERT INTO accounts (email) VALUES ($1) RETURNING id", [`mr05-${randomUUID()}@example.test`]);
  const accountId = Number(res.rows[0].id);
  if (fundUsd > 0) {
    await new BillingLedger(pool).grantPromo({ accountId, amountMicrosUsd: Math.round(fundUsd * 1_000_000), reason: "test funding", issuedByAccountId: accountId, idempotencyKey: randomUUID() });
  }
  return accountId;
}

async function balance(pool: pg.Pool, accountId: number): Promise<number> {
  const res = await pool.query<{ balance_micros_usd: string }>("SELECT balance_micros_usd FROM account_balance WHERE account_id = $1", [accountId]);
  return Number(res.rows[0]?.balance_micros_usd ?? 0);
}

const SCENE = {
  summary: "The party found a sword.",
  current_scene: { location: "cave", description: "dark", characters_present: [], important_visual_elements: [] },
  generate_image: false,
  reason: "",
  image_prompt: "",
};

/** A hosted campaign owned by a fresh account, with one ended session holding one DONE, imaged, analysed chunk. */
async function fixture(fundUsd: number, mode: "hosted" | "self-host" = "hosted") {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "mr05-"));
  const accountId = mode === "hosted" ? await newAccount(pool, fundUsd) : 1;
  const ownerId = mode === "hosted" ? String(accountId) : "local";
  const campaign = new CampaignManager(pool, dir);
  const created = await campaign.createCampaign("MR-05", undefined, ownerId);
  const withHero = await campaign.addCharacter(created.id, "Hero", "Warrior", undefined, { visual: "Tall warrior" });
  const session = new SessionManager(pool, dir, 600);
  const dirs = await session.startNew(created.id, 600, { language: "en" });
  const sessionId = session.sessionId!;
  const chunk = session.createChunk(0, path.join(dirs.audio, "chunk-001.webm"));
  session.updateChunk(chunk.id, { status: "DONE", imagePath: path.join(dirs.images, "chunk-001.png"), recapCaption: "The heroes enter the hall.", analysis: SCENE });
  await session.flush();
  const billing = new BillingLedger(pool);
  const spendGate = createEdition(mode, billing).spendGate;
  return { pool, dir, accountId, ownerId, campaign, campaignId: created.id, characterId: withHero.characters[0]!.id, sessionId, chunkId: chunk.id, spendGate, billing };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function serve(f: Fixture, extra: Partial<ServerDeps>) {
  const identity: IdentityProvider = { async currentOwner() { return { ownerId: f.ownerId }; } };
  const app = createServer({ pool: f.pool, campaign: f.campaign, campaignsDir: f.dir, publicDir: path.resolve("public"), identity, spendGate: f.spendGate, getSettings: () => ({ knowledgeGraphEnabled: true }), ...extra } as unknown as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    base: `http://127.0.0.1:${address.port}/api/campaigns/${f.campaignId}`,
    close: async () => {
      await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
      await rm(f.dir, { recursive: true, force: true });
    },
  };
}

const post = (url: string, body: unknown = {}) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

function recapStore(f: Fixture, onSynthesize: () => void, costUsd?: number) {
  return new RecapStore(f.pool, f.dir, {
    objectStore: new DiskObjectStore(f.dir),
    tts: { async synthesize() { onSynthesize(); return { audioBuffer: Buffer.from("fake-mp3"), mimeType: "audio/mpeg", model: "tts", costUsd }; } },
    scriptSource: { async build() { onSynthesize(); return { script: "The heroes enter.", segments: [{ chunkId: f.chunkId, text: "The heroes enter.", imagePath: path.join(f.dir, "x.png") }] }; } },
    ttsVoice: "rex", maxScriptChars: 4000, languageDefault: "en", probeAudioDuration: async () => 3,
  }, { minImages: 1, captionCoverageMin: 0 }, undefined, f.spendGate);
}

test("MR-05: hosted account at $0 gets 402 on POST /graph/ask and the provider is never called", async () => {
  const f = await fixture(0);
  let asked = false;
  const s = await serve(f, { askCampaignGraph: async () => { asked = true; return { answer: "free", costUsd: 0 }; } });
  try {
    const res = await post(`${s.base}/graph/ask`, { question: "Who is the hero?" });
    assert.equal(res.status, 402, await res.text());
    assert.equal(asked, false);
    assert.equal(await balance(f.pool, f.accountId), 0);
  } finally { await s.close(); }
});

test("MR-05: hosted account at $0 gets 402 on POST /reference/generate and no image is generated", async () => {
  const f = await fixture(0);
  let generated = false;
  const s = await serve(f, { generateCharacterSheet: async () => { generated = true; return {}; } });
  try {
    const res = await post(`${s.base}/characters/${f.characterId}/reference/generate`, { usePhoto: false });
    assert.equal(res.status, 402, await res.text());
    assert.equal(generated, false);
  } finally { await s.close(); }
});

test("MR-05: hosted account at $0 gets 402 on POST /recap and no narration/TTS call is made", async () => {
  const f = await fixture(0);
  let providerCalls = 0;
  const s = await serve(f, { recap: recapStore(f, () => { providerCalls++; }) });
  try {
    const res = await post(`${s.base}/sessions/${f.sessionId}/recap`);
    assert.equal(res.status, 402, await res.text());
    await sleep(50);
    assert.equal(providerCalls, 0);
  } finally { await s.close(); }
});

test("MR-05: graph Q&A settles the reserve to the real generation_costs amount (campaign owner pays)", async () => {
  const f = await fixture(1);
  const s = await serve(f, {
    askCampaignGraph: async (campaignId) => {
      await recordGenerationCost(f.pool, { campaignId, callType: "graph_qa", model: "m", costUsd: 0.003, succeeded: true });
      return { answer: "the hero", costUsd: 0.003 };
    },
  });
  try {
    const res = await post(`${s.base}/graph/ask`, { question: "Who?" });
    assert.equal(res.status, 200, await res.text());
    assert.equal(await balance(f.pool, f.accountId), 1_000_000 - 3_000);
  } finally { await s.close(); }
});

test("MR-05: a reference generation that throws releases its reserve", async () => {
  const f = await fixture(1);
  const s = await serve(f, { generateCharacterSheet: async () => { throw new Error("provider outage"); } });
  try {
    const res = await post(`${s.base}/characters/${f.characterId}/reference/generate`, { usePhoto: false });
    assert.equal(res.status, 400);
    assert.equal(await balance(f.pool, f.accountId), 1_000_000);
  } finally { await s.close(); }
});

test("MR-05: recap debits exactly the TTS cost it recorded once generation finishes", async () => {
  const f = await fixture(1);
  const s = await serve(f, { recap: recapStore(f, () => undefined, 0.002) });
  try {
    const res = await post(`${s.base}/sessions/${f.sessionId}/recap`);
    assert.equal(res.status, 202, await res.text());
    for (let i = 0; i < 100 && (await balance(f.pool, f.accountId)) !== 1_000_000 - 2_000; i++) await sleep(20);
    assert.equal(await balance(f.pool, f.accountId), 1_000_000 - 2_000);
  } finally { await s.close(); }
});

test("MR-05: self-host at $0 is never gated — graph Q&A still calls the provider", async () => {
  const f = await fixture(0, "self-host");
  const current = await balance(f.pool, 1);
  if (current > 0) await f.billing.debit(1, current, `test:drain:${randomUUID()}`);
  let asked = false;
  const s = await serve(f, { askCampaignGraph: async () => { asked = true; return { answer: "ok", costUsd: null }; } });
  try {
    const res = await post(`${s.base}/graph/ask`, { question: "Who?" });
    assert.equal(res.status, 200, await res.text());
    assert.equal(asked, true);
  } finally { await s.close(); }
});

const throwingLlm: LLMProvider = { async complete() { throw new Error("provider must not be called"); } };

test("MR-05: fact extraction for a $0 hosted owner never calls the provider and is marked skipped_insufficient_balance, watermark untouched", async () => {
  const f = await fixture(0);
  try {
    await extractSessionFacts(f.pool, f.dir, throwingLlm, new CampaignGraphManager(f.pool), f.campaignId, f.sessionId, undefined, [], "en", f.spendGate);
    const row = await f.pool.query<{ fact_extraction_status: string; fact_extraction_last_chunk_index: number | null }>(
      "SELECT fact_extraction_status, fact_extraction_last_chunk_index FROM game_sessions WHERE campaign_id = $1 AND slug = $2", [f.campaignId, f.sessionId]);
    assert.equal(row.rows[0].fact_extraction_status, "skipped_insufficient_balance");
    assert.equal(row.rows[0].fact_extraction_last_chunk_index, null, "a later rerun must still see these chunks");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("MR-05: card extraction for a $0 hosted owner never calls the provider and is marked skipped_insufficient_balance", async () => {
  const f = await fixture(0);
  try {
    await extractSessionCardsForSession(f.pool, throwingLlm, new EntityCardManager(f.pool), f.campaignId, f.sessionId, undefined, "en", f.spendGate);
    const row = await f.pool.query<{ card_extraction_status: string }>("SELECT card_extraction_status FROM game_sessions WHERE campaign_id = $1 AND slug = $2", [f.campaignId, f.sessionId]);
    assert.equal(row.rows[0].card_extraction_status, "skipped_insufficient_balance");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("openPaidOperation: an unknown (null) provider cost keeps the whole reserve instead of guessing it free", async () => {
  const f = await fixture(1);
  try {
    const op = await openPaidOperation(f.spendGate, f.pool, f.campaignId, "graph_qa", 0.1);
    await op.run(() => recordGenerationCost(f.pool, { campaignId: f.campaignId, callType: "graph_qa", model: "m", costUsd: null, succeeded: true }));
    assert.equal(await balance(f.pool, f.accountId), 1_000_000 - 100_000);
    await assert.rejects(openPaidOperation(f.spendGate, f.pool, f.campaignId, "graph_qa", 5), InsufficientBalanceError);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});
