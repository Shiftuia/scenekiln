/**
 * Bug (filed from a live smoke test): with
 * knowledgeNotesEnabled on and PAID_CALLS_ENABLED off, POST /knowledge/ask
 * and POST /knowledge/notes/:id/build threw PaidCallsDisabledError and the
 * response ended up as a plain 500 — all 3 live smoke questions returned
 * 500 instead of a controlled 4xx. The /ask fix (catching the error in the
 * route's try/catch) landed in ; /notes/:id/build needed its own
 * fix here because it responds 202 and fires the LLM call in a detached
 * promise afterward, so no catch around the response can turn that later
 * rejection into an HTTP status — it needs a pre-check instead.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { config } from "../config.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { createServer, type ServerDeps } from "./server.js";
import { testPool } from "../testing/test-db.js";
import type { GlobalSettings } from "../types.js";
import { PaidCallsDisabledError } from "../costs/paid-calls-guard.js";

async function startServer(deps: Partial<ServerDeps>) {
  const app = createServer(deps as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { server, base: `http://127.0.0.1:${address.port}` };
}

test("POST /knowledge/ask: 409 paid_calls_disabled (not 500) when notes v2 is on but PAID_CALLS_ENABLED is off", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-knowledge-ask-gate-"));
  const originalEnabled = config.paidCallsEnabled;
  config.paidCallsEnabled = false;

  try {
    const campaign = new CampaignManager(pool, dir);
    const created = await campaign.createCampaign("Ask gate test");

    const deps: Partial<ServerDeps> = {
      campaign,
      campaignsDir: dir,
      publicDir: path.resolve("public"),
      pool,
      getSettings: () => ({ knowledgeNotesEnabled: true } as GlobalSettings),
      // Simulates the real failure path: deps.askKnowledge ultimately calls
      // the LLM, which throws PaidCallsDisabledError from the paid-calls guard.
      askKnowledge: async () => {
        throw new PaidCallsDisabledError("openrouter", "test-model");
      },
    };

    const { server, base } = await startServer(deps);
    try {
      const res = await fetch(`${base}/api/campaigns/${created.id}/knowledge/ask`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: "Who is River Singer?" }),
      });
      assert.equal(res.status, 409);
      const body = await res.json();
      assert.equal(body.error, "paid_calls_disabled");
      assert.match(body.message, /PAID_CALLS_ENABLED/i);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  } finally {
    config.paidCallsEnabled = originalEnabled;
    await rm(dir, { recursive: true, force: true });
  }
});

test("POST /knowledge/notes/:sessionId/build: 409 paid_calls_disabled (not 500) when PAID_CALLS_ENABLED is off", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-knowledge-build-gate-"));
  const originalEnabled = config.paidCallsEnabled;
  config.paidCallsEnabled = false;

  try {
    const campaign = new CampaignManager(pool, dir);
    const created = await campaign.createCampaign("Build gate test");

    const deps: Partial<ServerDeps> = {
      campaign,
      campaignsDir: dir,
      publicDir: path.resolve("public"),
      pool,
      getSettings: () => ({ knowledgeNotesEnabled: true } as GlobalSettings),
      llm: {} as ServerDeps["llm"],
    };

    const { server, base } = await startServer(deps);
    try {
      const res = await fetch(`${base}/api/campaigns/${created.id}/knowledge/notes/1/build`, {
        method: "POST",
      });
      assert.equal(res.status, 409);
      const body = await res.json();
      assert.equal(body.error, "paid_calls_disabled");
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  } finally {
    config.paidCallsEnabled = originalEnabled;
    await rm(dir, { recursive: true, force: true });
  }
});

test("POST /knowledge/ask: 200 proceeds normally once PAID_CALLS_ENABLED is true", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-knowledge-ask-gate-on-"));
  const originalEnabled = config.paidCallsEnabled;
  config.paidCallsEnabled = true;

  try {
    const campaign = new CampaignManager(pool, dir);
    const created = await campaign.createCampaign("Ask gate on test");

    const deps: Partial<ServerDeps> = {
      campaign,
      campaignsDir: dir,
      publicDir: path.resolve("public"),
      pool,
      getSettings: () => ({ knowledgeNotesEnabled: true } as GlobalSettings),
      askKnowledge: async () => ({ answer: "River Singer is a bard.", citations: [], confidence: "high" as const }),
    };

    const { server, base } = await startServer(deps);
    try {
      const res = await fetch(`${base}/api/campaigns/${created.id}/knowledge/ask`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: "Who is River Singer?" }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.answer, "River Singer is a bard.");
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  } finally {
    config.paidCallsEnabled = originalEnabled;
    await rm(dir, { recursive: true, force: true });
  }
});
