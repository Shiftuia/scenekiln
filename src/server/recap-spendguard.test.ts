import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { testPool } from "../testing/test-db.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { BillingLedger } from "../billing/ledger.js";
import { createEdition } from "../identity/edition.js";
import type { IdentityProvider } from "../identity/identity.js";
import { createServer, type ServerDeps } from "./server.js";
import { RecapStore } from "../recap/recap-store.js";
import { DiskObjectStore } from "../storage/disk-object-store.js";
import { SessionManager } from "../session/session-manager.js";
import { config } from "../config.js";
import { usdToMicros } from "../costs/money.js";

async function newAccount(pool: pg.Pool, fundUsd = 0): Promise<number> {
  const res = await pool.query<{ id: string }>(
    "INSERT INTO accounts (email) VALUES ($1) RETURNING id",
    [`k1-${randomUUID()}@example.test`],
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

async function insertCost(pool: pg.Pool, campaignId: string, costUsd: number): Promise<void> {
  await pool.query(
    `INSERT INTO generation_costs (campaign_id, call_type, model, provider_cost_usd, provider_cost_micros, succeeded)
     VALUES ($1, 'image', 'test-model', $2, $3, true)`,
    [campaignId, costUsd, usdToMicros(costUsd)],
  );
}

const SCENE = {
  summary: "The heroes entered a dungeon.",
  current_scene: { location: "dungeon", description: "gloomy", characters_present: [], important_visual_elements: [] },
  generate_image: false,
  reason: "",
  image_prompt: "",
};

async function fixture(fundUsd = 10) {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "k1-recap-"));
  const accountId = await newAccount(pool, fundUsd);
  const ownerId = String(accountId);
  const campaign = new CampaignManager(pool, dir);
  const created = await campaign.createCampaign("K1 Test Campaign", undefined, ownerId);
  const session = new SessionManager(pool, dir, 600);
  const dirs = await session.startNew(created.id, 600, { language: "en" });
  const sessionId = session.sessionId!;
  const chunk = session.createChunk(0, path.join(dirs.audio, "chunk-001.webm"));
  session.updateChunk(chunk.id, {
    status: "DONE",
    imagePath: path.join(dirs.images, "chunk-001.png"),
    recapCaption: "The heroes enter the dungeon.",
    analysis: SCENE,
  });
  await session.flush();
  const billing = new BillingLedger(pool);
  const spendGate = createEdition("hosted", billing).spendGate;
  return { pool, dir, accountId, ownerId, campaign, campaignId: created.id, sessionId, chunkId: chunk.id, spendGate, billing };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function serve(f: Fixture, extra: Partial<ServerDeps>) {
  const identity: IdentityProvider = { async currentOwner() { return { ownerId: f.ownerId }; } };
  const app = createServer({
    pool: f.pool,
    campaign: f.campaign,
    campaignsDir: f.dir,
    publicDir: path.resolve("public"),
    identity,
    spendGate: f.spendGate,
    getSettings: () => ({ knowledgeGraphEnabled: true }),
    ...extra,
  } as unknown as ServerDeps);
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

const post = (url: string, body: unknown = {}) =>
  fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

test("K1: with account spend cap exhausted, POST recap returns 402 matching /graph/ask, and provider is not called", async () => {
  const f = await fixture(10);
  let recapSynthesized = false;
  let askCalled = false;

  const recap = new RecapStore(f.pool, f.dir, {
    objectStore: new DiskObjectStore(f.dir),
    tts: {
      async synthesize() {
        recapSynthesized = true;
        return { audioBuffer: Buffer.from("fake-mp3"), mimeType: "audio/mpeg", model: "tts", costUsd: 0.002 };
      },
    },
    scriptSource: {
      async build() {
        return { script: "The heroes enter.", segments: [{ chunkId: f.chunkId, text: "The heroes enter.", imagePath: path.join(f.dir, "x.png") }] };
      },
    },
    ttsVoice: "rex",
    maxScriptChars: 4000,
    languageDefault: "en",
    probeAudioDuration: async () => 3,
  }, { minImages: 1, captionCoverageMin: 0 }, undefined, f.spendGate);

  const s = await serve(f, {
    recap,
    askCampaignGraph: async () => {
      askCalled = true;
      return { answer: "42", costUsd: 0.001 };
    },
  });

  try {
    // Exhaust this account's spend cap by inserting past committed spend equal to the configured cap
    await insertCost(f.pool, f.campaignId, config.spendCapAccountUsd);

    // 1. POST /graph/ask carries spendGuard -> returns 402 with Account spend cap reached
    const askRes = await post(`${s.base}/graph/ask`, { question: "Where are we?" });
    assert.equal(askRes.status, 402, "graph/ask must return 402 when account spend cap is reached");
    const askBody = await askRes.json() as { ok: boolean; error: string };
    assert.match(askBody.error, /Account spend cap reached/);
    assert.equal(askCalled, false, "provider must not be called when spend cap is exhausted");

    // 2. POST /sessions/:id/recap must also return 402 with Account spend cap reached
    const recapRes = await post(`${s.base}/sessions/${f.sessionId}/recap`);
    assert.equal(recapRes.status, 402, `recap must return 402 when account spend cap is reached, got ${recapRes.status}`);
    const recapBody = await recapRes.json() as { ok: boolean; error: string };
    assert.match(recapBody.error, /Account spend cap reached/);
    assert.equal(recapSynthesized, false, "recap TTS must not be called when spend cap is exhausted");
  } finally {
    await f.pool.query("DELETE FROM generation_costs WHERE campaign_id = $1", [f.campaignId]);
    await f.pool.query("DELETE FROM spend_reservations");
    await s.close();
  }
});
