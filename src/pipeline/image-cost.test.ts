import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type pg from "pg";
import { processChunk } from "./chunk-processor.js";
import { SessionManager } from "../session/session-manager.js";
import { accountSpendMicros, globalSpendMicros } from "../costs/spend-guard.js";

async function generateImageWithCosts() {
  const costs: { id: number; callType: unknown; costUsd: number | null; costMicros: number | null; succeeded: unknown }[] = [];
  const imageCostIds: unknown[] = [];
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes("INSERT INTO generation_costs")) {
        const id = costs.length + 1;
        costs.push({ id, callType: params[3], costUsd: params[5] as number | null, costMicros: params[6] as number | null, succeeded: params[7] });
        return { rows: [{ id: String(id) }] };
      }
      if (sql.includes("SUM(")) {
        assert.match(sql, /FROM generation_costs/);
        const total = costs.filter((c) => c.succeeded && c.costMicros !== null).reduce((sum, c) => sum + c.costMicros!, 0);
        return { rows: [{ total: String(total) }] };
      }
      if (sql.includes("INSERT INTO images")) {
        const columns = sql.match(/INSERT INTO images\s*\(([^)]+)\)/)![1].split(",").map((c) => c.trim());
        imageCostIds.push(params[columns.indexOf("generation_cost_id")]);
        return { rows: [{ id: "1" }] };
      }
      if (sql.includes("INSERT INTO game_sessions")) return { rows: [{ id: 1 }] };
      if (sql.includes("INSERT INTO stage_results") || sql.includes("INSERT INTO audio_chunks") || sql.includes("UPDATE game_sessions") || sql.includes("UPDATE audio_chunks") || sql.includes("INSERT INTO chunks") || sql.includes("pg_notify")) return { rows: [] };
      throw new Error(`Unexpected query: ${sql}`);
    },
  } as unknown as pg.Pool;
  const base = await mkdtemp(path.join(tmpdir(), "scenekiln-image-cost-"));
  const session = new SessionManager(pool, base, 10);
  try {
    const dirs = await session.startNew("cost-campaign", 10, { carryoverContext: "" });
    const chunk = session.createChunk(0, "/fake/chunk-001.wav");
    await processChunk({
      pool, session, dirs, campaignsDir: base, deleteAudioAfterProcessing: false,
      probeAudioDuration: async () => 10,
      campaign: { async getCampaign() { return { name: "Cost campaign", characters: [] }; }, async getCampaignPhoto() { return undefined; } },
      transcription: { async transcribe() { return { text: "The party enters a dark cave.", model: "fake-stt", costUsd: 0 }; } },
      llm: { async complete(req) {
        if (req.jsonSchema?.name === "visual_direction") return JSON.stringify({ shot: "Wide shot of a cave", environment: "", lighting_mood: "", characters: [], focal_element: null });
        return JSON.stringify({ summary: "The party enters a cave.", current_scene: { location: "Cave", description: "A dark cave.", characters_present: [], important_visual_elements: [] }, generate_image: true, reason: "New location" });
      } },
      image: { async generateImage() { return { imageBuffer: Buffer.from("fake-png"), mimeType: "image/png", model: "fake-image", costUsd: 0.04 }; } },
    }, chunk);
    await session.flush();
    assert.equal(session.getChunk(chunk.id)?.status, "DONE", JSON.stringify(session.snapshot().logs));
    return { pool, costs, imageCostIds };
  } finally {
    await session.flush();
    await rm(base, { recursive: true, force: true });
  }
}

test("processChunk records one image cost and links the image to that row", async () => {
  const { costs, imageCostIds } = await generateImageWithCosts();
  const images = costs.filter((c) => c.callType === "image");
  assert.equal(images.length, 1);
  assert.equal(images[0].costUsd, 0.04);
  assert.deepEqual(imageCostIds, [images[0].id]);
  for (const callType of ["stt", "analyst", "prompt_writer"]) assert.equal(costs.filter((c) => c.callType === callType).length, 1);
});

test("spend-guard counts a generated image as $0.04, not $0.08", async () => {
  const { pool } = await generateImageWithCosts();
  assert.equal(await globalSpendMicros(pool, 24), 40_000);
  assert.equal(await accountSpendMicros(pool, 1, 24), 40_000);
});
