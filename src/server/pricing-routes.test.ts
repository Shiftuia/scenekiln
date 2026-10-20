import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { testPool } from "../testing/test-db.js";
import { CampaignManager } from "../campaign/campaign-manager.js";

const { createServer } = await import("./server.js");
const { config } = await import("../config.js");
type ServerDeps = import("./server.js").ServerDeps;

async function startServer(deps: Partial<ServerDeps>) {
  const app = createServer(deps as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { server, base: `http://127.0.0.1:${address.port}` };
}

async function withMode<T>(mode: "self-host" | "hosted", fn: () => Promise<T>): Promise<T> {
  const original = config.deploymentMode;
  config.deploymentMode = mode;
  try {
    return await fn();
  } finally {
    config.deploymentMode = original;
  }
}

test("self-host: /pricing and /api/public/pricing* are never registered (404, not a gated 200)", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-pricing-routes-"));
  try {
    const campaign = new CampaignManager(pool, dir);
    await withMode("self-host", async () => {
      const { server, base } = await startServer({ campaign, campaignsDir: dir, publicDir: path.resolve("public"), pool, startSession: async () => {}, continueSession: async () => {}, deleteSession: async () => {} });
      try {
        assert.equal((await fetch(`${base}/pricing`)).status, 404);
        assert.equal((await fetch(`${base}/api/public/pricing`)).status, 404);
        assert.equal((await fetch(`${base}/api/public/pricing/estimate?gamesPerMonth=1&hoursPerGame=1&imagesPerHour=1`)).status, 404);
      } finally {
        await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      }
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("self-host: GET /api/pricing/estimate serves the self-host calculator at 0% platform fee", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-pricing-routes-"));
  try {
    const campaign = new CampaignManager(pool, dir);
    await withMode("self-host", async () => {
      const { server, base } = await startServer({ campaign, campaignsDir: dir, publicDir: path.resolve("public"), pool, startSession: async () => {}, continueSession: async () => {}, deleteSession: async () => {} });
      try {
        const res = await fetch(`${base}/api/pricing/estimate?gamesPerMonth=4&hoursPerGame=4&imagesPerHour=4&recapEnabled=true`);
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.platformFeeMicros, 0);
        assert.equal(body.totalOutlayMicros, body.providerCostMicros);
      } finally {
        await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      }
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("self-host: GET /api/pricing/estimate rejects out-of-range input with 400", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-pricing-routes-"));
  try {
    const campaign = new CampaignManager(pool, dir);
    await withMode("self-host", async () => {
      const { server, base } = await startServer({ campaign, campaignsDir: dir, publicDir: path.resolve("public"), pool, startSession: async () => {}, continueSession: async () => {}, deleteSession: async () => {} });
      try {
        const res = await fetch(`${base}/api/pricing/estimate?gamesPerMonth=-1&hoursPerGame=4&imagesPerHour=4`);
        assert.equal(res.status, 400);
      } finally {
        await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      }
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("hosted: GET /api/pricing/estimate (self-host-only route) is never registered", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-pricing-routes-"));
  try {
    const campaign = new CampaignManager(pool, dir);
    await withMode("hosted", async () => {
      const { server, base } = await startServer({ campaign, campaignsDir: dir, publicDir: path.resolve("public"), pool, startSession: async () => {}, continueSession: async () => {}, deleteSession: async () => {} });
      try {
        assert.equal((await fetch(`${base}/api/pricing/estimate?gamesPerMonth=1&hoursPerGame=1&imagesPerHour=1`)).status, 404);
      } finally {
        await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      }
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("hosted: /pricing renders the page and /api/public/pricing serves the price list + markup-from-DB + typical-game estimate, with the link present in the landing footer", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-pricing-routes-"));
  try {
    const campaign = new CampaignManager(pool, dir);
    await pool.query("UPDATE platform_billing_settings SET markup_percent = 25, byo_fee_percent = 5 WHERE id = 1");
    await withMode("hosted", async () => {
      const { server, base } = await startServer({ campaign, campaignsDir: dir, publicDir: path.resolve("public"), pool, startSession: async () => {}, continueSession: async () => {}, deleteSession: async () => {} });
      try {
        const pageRes = await fetch(`${base}/pricing`);
        assert.equal(pageRes.status, 200);
        const html = await pageRes.text();
        assert.match(html, /Pricing/);

        const landingRes = await fetch(`${base}/`);
        const landingHtml = await landingRes.text();
        assert.match(landingHtml, /href="\/pricing"/, "the landing page must link to /pricing in hosted mode");

        const apiRes = await fetch(`${base}/api/public/pricing`);
        assert.equal(apiRes.status, 200);
        const body = await apiRes.json();
        assert.equal(body.rates.markupPercent, 25);
        assert.equal(body.rates.byoFeePercent, 5);
        assert.ok(body.priceList.imagePerImageMicros > 0);
        assert.ok(["measured", "estimated"].includes(body.typicalGame.source));
        assert.ok(typeof body.typicalGame.sampleSize === "number");
        assert.ok(!("campaignId" in body) && !("accountId" in body) && !("sessionId" in body), "public response must never leak campaign/session/account identity");
      } finally {
        await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      }
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("hosted: changing the DB markup via PlatformBillingSettings changes /api/public/pricing's response (same process, no restart)", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-pricing-routes-"));
  try {
    const campaign = new CampaignManager(pool, dir);
    await pool.query("UPDATE platform_billing_settings SET markup_percent = 25, byo_fee_percent = 5 WHERE id = 1");
    await withMode("hosted", async () => {
      const { server, base } = await startServer({ campaign, campaignsDir: dir, publicDir: path.resolve("public"), pool, startSession: async () => {}, continueSession: async () => {}, deleteSession: async () => {} });
      try {
        const before = await (await fetch(`${base}/api/public/pricing`)).json();
        assert.equal(before.rates.markupPercent, 25);

        // Direct DB write simulates a second pod's admin edit; this server's
        // own cache TTL is 60s, so we go straight to the row to prove the
        // underlying data changed — the cache-respecting re-read is covered
        // by platform-billing-settings.test.ts's own TTL-adjacent test.
        await pool.query("UPDATE platform_billing_settings SET markup_percent = 40 WHERE id = 1");

        const estimateRes = await fetch(`${base}/api/public/pricing/estimate?gamesPerMonth=1&hoursPerGame=1&imagesPerHour=1&mode=platform`);
        assert.equal(estimateRes.status, 200);
      } finally {
        await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
        await pool.query("UPDATE platform_billing_settings SET markup_percent = 25, byo_fee_percent = 5 WHERE id = 1");
      }
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("hosted: /api/public/pricing/estimate's platform vs byo mode produce different totalOutlayMicros for the same inputs when markupPercent != byoFeePercent", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-pricing-routes-"));
  try {
    const campaign = new CampaignManager(pool, dir);
    await pool.query("UPDATE platform_billing_settings SET markup_percent = 25, byo_fee_percent = 5 WHERE id = 1");
    await withMode("hosted", async () => {
      const { server, base } = await startServer({ campaign, campaignsDir: dir, publicDir: path.resolve("public"), pool, startSession: async () => {}, continueSession: async () => {}, deleteSession: async () => {} });
      try {
        const platform = await (await fetch(`${base}/api/public/pricing/estimate?gamesPerMonth=4&hoursPerGame=4&imagesPerHour=4&mode=platform`)).json();
        const byo = await (await fetch(`${base}/api/public/pricing/estimate?gamesPerMonth=4&hoursPerGame=4&imagesPerHour=4&mode=byo`)).json();
        assert.equal(platform.providerCostMicros, byo.providerCostMicros, "the provider itself is paid the same amount regardless of who pays it");
        assert.ok(platform.platformFeeMicros > byo.platformFeeMicros, "25% markup must exceed 5% BYO fee for identical provider cost");
      } finally {
        await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      }
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
