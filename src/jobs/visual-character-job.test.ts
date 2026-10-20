import { test } from "node:test";
import assert from "node:assert/strict";
import { registerVisualCharacter, enqueueVisualCharacter } from "./visual-character-job.js";
import { CampaignManager, isVisualReady } from "../campaign/campaign-manager.js";
import type { PgBoss } from "pg-boss";

function fakeBoss() {
  const calls: { createQueue?: [string, unknown]; work?: [string]; send?: [string, unknown, unknown] } = {};
  let handler: ((jobs: unknown[]) => Promise<void>) | undefined;
  const boss = {
    createQueue: async (name: string, opts: unknown) => { calls.createQueue = [name, opts]; },
    work: async (name: string, fn: (jobs: unknown[]) => Promise<void>) => { calls.work = [name]; handler = fn; },
    send: async (name: string, data: unknown, opts: unknown) => { calls.send = [name, data, opts]; },
  } as unknown as PgBoss;
  return { boss, calls, runHandler: (data: unknown) => handler!([{ data }]) };
}

test("registerVisualCharacter creates the visual.character queue with a singleton policy and 3 retries", async () => {
  const { boss, calls } = fakeBoss();
  await registerVisualCharacter(boss, {} as CampaignManager, async () => ({ visual: "" }));

  assert.deepEqual(calls.createQueue, ["visual.character", { policy: "singleton", retryLimit: 3, retryDelay: 5 }]);
  assert.deepEqual(calls.work, ["visual.character"]);
});

test("enqueueVisualCharacter sends the job keyed by campaign id", async () => {
  const { boss, calls } = fakeBoss();
  await enqueueVisualCharacter(boss, "c1");

  assert.equal(calls.send?.[0], "visual.character");
  assert.deepEqual(calls.send?.[1], { campaignId: "c1" });
  assert.deepEqual(calls.send?.[2], { singletonKey: "campaign:c1" });
});

test("the registered handler generates and commits a visual for each not-ready character, and re-throws on generation failure so pg-boss retries", async () => {
  const { boss, runHandler } = fakeBoss();
  const character = { id: "ch1", name: "Alice", description: "a rogue", visualRevision: 0 };
  const committed: unknown[] = [];
  const campaign = {
    getCampaign: async () => ({ id: "c1", characters: [character] }),
    beginVisual: async (_id: string, characterId: string) => (characterId === "ch1" ? { ...character, visualStatus: "generating" } : undefined),
    finishVisual: async (_id: string, characterId: string, revision: number, result: unknown) => { committed.push([characterId, revision, result]); return true; },
  } as unknown as CampaignManager;

  await registerVisualCharacter(boss, campaign, async () => ({ visual: "a tall rogue in a green cloak" }));
  await runHandler({ campaignId: "c1" });

  assert.deepEqual(committed, [["ch1", 0, { visual: "a tall rogue in a green cloak" }]]);

  // Failure path: generate() throws -> finishVisual records the error, then the handler re-throws for pg-boss's own retry/backoff.
  committed.length = 0;
  const failing = { ...campaign, getCampaign: async () => ({ id: "c1", characters: [character] }) } as unknown as CampaignManager;
  await registerVisualCharacter(boss, failing, async () => { throw new Error("boom"); });
  await assert.rejects(() => runHandler({ campaignId: "c1" }), /boom/);
  const failureResult = committed[0]?.[2] as { error?: string };
  assert.equal(failureResult?.error, "boom");
});

test("isVisualReady characters are skipped without calling beginVisual", async () => {
  const { boss, runHandler } = fakeBoss();
  const ready = { id: "ch1", visualStatus: "ready", visual: "x", visualReadyRevision: 0, visualRevision: 0 };
  assert.ok(isVisualReady(ready as never));
  let beginCalled = false;
  const campaign = {
    getCampaign: async () => ({ id: "c1", characters: [ready] }),
    beginVisual: async () => { beginCalled = true; return undefined; },
    finishVisual: async () => true,
  } as unknown as CampaignManager;

  await registerVisualCharacter(boss, campaign, async () => ({ visual: "" }));
  await runHandler({ campaignId: "c1" });

  assert.equal(beginCalled, false);
});
