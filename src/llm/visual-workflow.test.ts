import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { testPool } from "../testing/test-db.js";
import { VisualWorkflow } from "./visual-workflow.js";

test("retry resolves only after failed visuals have been regenerated", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "dnd-visual-workflow-"));
  try {
    const pool = await testPool();
    const campaign = new CampaignManager(pool, path.join(base, "campaigns"));
    const created = await campaign.createCampaign("Visual workflow");
    await campaign.addCharacter(created.id, "Grimm", "Dwarf warrior");
    let fail = true;
    const workflow = new VisualWorkflow(campaign, async () => {
      if (fail) throw new Error("temporary generator failure");
      return { visual: "Dwarf warrior with a braided beard." };
    }, 60_000);

    workflow.queue(created.id);
    await workflow.idle(created.id);
    assert.equal((await campaign.getCampaign(created.id)).characters[0].visualStatus, "failed");

    fail = false;
    await workflow.retry(created.id);
    const character = (await campaign.getCampaign(created.id)).characters[0];
    assert.equal(character.visualStatus, "ready");
    assert.equal(character.visual, "Dwarf warrior with a braided beard.");
    workflow.close();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a failed generation stores the real error message on the character, not an opaque id (UX review §B4)", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "dnd-visual-workflow-error-"));
  try {
    const pool = await testPool();
    const campaign = new CampaignManager(pool, path.join(base, "campaigns"));
    const created = await campaign.createCampaign("Visual workflow error");
    await campaign.addCharacter(created.id, "Grimm", "Dwarf warrior");
    const workflow = new VisualWorkflow(campaign, async () => {
      throw new Error("Paid provider call blocked: openrouter model \"x\". PAID_CALLS_ENABLED is not set to true.");
    }, 60_000);

    workflow.queue(created.id);
    await workflow.idle(created.id);
    const character = (await campaign.getCampaign(created.id)).characters[0];
    assert.equal(character.visualStatus, "failed");
    assert.match(character.visualError ?? "", /PAID_CALLS_ENABLED/, "the GM must see the real failure reason, not an opaque error id");
    workflow.close();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
