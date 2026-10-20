import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { testPool } from "../testing/test-db.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { generateCharacterSheet } from "./character-sheet-generator.js";

async function createAccount(pool: any): Promise<number> {
  const result = await pool.query("INSERT INTO accounts (email) VALUES ($1) RETURNING id", [`repro-${crypto.randomUUID()}@example.test`]);
  return Number(result.rows[0].id);
}

test("MR-06: concurrent character reference generation does not duplicate paid provider calls", async () => {
  const pool = await testPool();
  const accountId = await createAccount(pool);
  const tempDir = await mkdtemp(path.join(tmpdir(), "ref-gen-repro-"));
  const campaignManager = new CampaignManager(pool, tempDir);

  const campaign = await campaignManager.createCampaign("Ref Camp", undefined, String(accountId));
  const updatedCampaign = await campaignManager.addCharacter(campaign.id, "Hero", "Warrior in armor", undefined, { visual: "Tall warrior" });
  const character = updatedCampaign.characters[0]!;

  let generateCallCount = 0;
  const mockImageProvider: any = {
    generateImage: async () => {
      generateCallCount++;
      await new Promise((r) => setTimeout(r, 50));
      return {
        imageBuffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64"),
        mimeType: "image/png",
        costUsd: 0.04,
        model: "flux-schnell",
      };
    },
  };

  const [res1, res2] = await Promise.all([
    generateCharacterSheet({ pool, campaign: campaignManager, image: mockImageProvider }, { campaignId: campaign.id, characterId: character.id, usePhoto: false }),
    generateCharacterSheet({ pool, campaign: campaignManager, image: mockImageProvider }, { campaignId: campaign.id, characterId: character.id, usePhoto: false }),
  ]);

  assert.equal(generateCallCount, 1, "generateImage must only be invoked once for concurrent requests");
  assert.equal(res1.id, res2.id, "both callers should receive the same generated reference");

  const imageRows = await pool.query("SELECT * FROM images WHERE campaign_id = $1 AND kind = 'character_reference'", [campaign.id]);
  assert.equal(imageRows.rowCount, 1, "exactly one character reference should be created and billed");

  await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
});
