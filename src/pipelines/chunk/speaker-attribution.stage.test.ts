import { test } from "node:test";
import assert from "node:assert/strict";
import { makeSpeakerAttributionStage } from "./speaker-attribution.stage.js";
import { runStage } from "../core/runner.js";
import type { LLMCompletionRequest } from "../../llm/provider.js";

test("rollcall-prefix strategy: an already-computed speaker map passes through untouched with no model call", async () => {
  const stage = makeSpeakerAttributionStage();
  let called = false;
  const result = await stage.run(
    {
      transcript: "[00:00] Speaker 0: heading into the dungeon",
      roster: [{ name: "Tobin" }, { name: "Sela" }],
      rollcallSpeakerMap: [
        { label: "Speaker 0", character: "Tobin", confidence: "high" },
        { label: "Speaker 1", character: null, confidence: "low" },
      ],
    },
    {
      llm: { async complete() { called = true; return "{}"; } },
      resolveModel: () => undefined,
      logger: () => undefined,
      now: () => new Date(),
    },
  );
  assert.equal(called, false);
  assert.equal(result.model, null);
  assert.equal(result.costUsd, null);
  assert.equal(result.output.strategy, "rollcall-prefix");
  assert.equal(result.output.speakers.length, 2);
  assert.equal(result.output.speakers[0].character, "Tobin");
});

test("llm-context strategy: no rollcall map means an LLM call against the roster, with cost captured", async () => {
  let request: LLMCompletionRequest | undefined;
  const stage = makeSpeakerAttributionStage();
  const result = await stage.run(
    {
      transcript: "[00:00] Speaker 0: Tobin, cover me\n[00:03] Speaker 1: got it",
      roster: [{ name: "Tobin", description: "warrior" }, { name: "Sela", description: "mage" }],
      model: "google/gemini-3.1-flash-lite",
    },
    {
      llm: {
        async complete(req) {
          request = req;
          req.onUsage?.({ model: req.model!, costUsd: 0.0005 });
          return JSON.stringify({ speakers: [{ label: "Speaker 0", character: null, confidence: "low" }, { label: "Speaker 1", character: "Tobin", confidence: "medium" }] });
        },
      },
      resolveModel: () => undefined,
      logger: () => undefined,
      now: () => new Date(),
    },
  );
  assert.equal(result.output.strategy, "llm-context");
  assert.equal(result.costUsd, 0.0005);
  assert.match(request!.user, /ROSTER/);
  assert.match(request!.user, /Tobin/);
  assert.ok(request!.jsonSchema);
  assert.equal(result.output.speakers.find((s) => s.label === "Speaker 0")!.character, null);
});

test("llm-context strategy rejects an out-of-vocabulary confidence instead of silently accepting it", async () => {
  const stage = makeSpeakerAttributionStage();
  await assert.rejects(
    () =>
      stage.run(
        { transcript: "t", roster: [], model: "m" },
        {
          llm: { async complete() { return JSON.stringify({ speakers: [{ label: "Speaker 0", character: null, confidence: "certain" }] }); } },
          resolveModel: () => undefined,
          logger: () => undefined,
          now: () => new Date(),
        },
      ),
    /Invalid enum value/,
  );
});

test("stage_results wiring: a saved rollcall-prefix result replays without a model call on the next run", async () => {
  const rows: Record<string, unknown>[] = [];
  const pool = {
    calls: [] as string[],
    async query(sql: string, params: unknown[] = []) {
      this.calls.push(sql.trim().slice(0, 30));
      if (sql.includes("SELECT output")) {
        const [campaignId, pipeline, stage, stageVersion, inputHash] = params;
        const match = rows
          .filter((r) => r.campaign_id === campaignId && r.pipeline === pipeline && r.stage === stage && r.stage_version === stageVersion && r.input_hash === inputHash && r.status === "ok")
          .sort((a, b) => (b.created_at as Date).getTime() - (a.created_at as Date).getTime())[0];
        return { rows: match ? [{ output: match.output, model: match.model, cost_micros: match.cost_micros, duration_ms: match.duration_ms, created_at: match.created_at }] : [] };
      }
      if (sql.includes("INSERT INTO stage_results")) {
        const [campaign_id, session_id, chunk_index, pipeline, stage, stage_version, input_hash, output, model, cost_usd, cost_micros, duration_ms, status, error] = params;
        rows.push({ campaign_id, session_id, chunk_index, pipeline, stage, stage_version, input_hash, output: output ? JSON.parse(output as string) : null, model, cost_usd, cost_micros: cost_micros === null ? null : String(cost_micros), duration_ms, status, error, created_at: new Date() });
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const stage = makeSpeakerAttributionStage();
  const input = { transcript: "t", roster: [], rollcallSpeakerMap: [{ label: "Speaker 0", character: "Tobin", confidence: "high" as const }] };
  const ctx = { llm: { async complete() { throw new Error("must not be called"); } }, resolveModel: () => undefined, logger: () => undefined, now: () => new Date() };
  const scope = { campaignId: "camp", sessionId: 1, chunkIndex: 0 };

  const first = await runStage(stage, input, scope, ctx, { pool: pool as never });
  assert.equal(first.replayed, false);
  assert.equal(rows.length, 1);

  const second = await runStage(stage, input, scope, ctx, { pool: pool as never });
  assert.equal(second.replayed, true);
  assert.equal(second.output.speakers[0].character, "Tobin");
});

test("speaker-attribution stage version 2 forwards quality and reasons in output", async () => {
  const stage = makeSpeakerAttributionStage();
  assert.equal(stage.version, "2");
  const result = await stage.run(
    {
      transcript: "text",
      roster: [{ name: "Tobin" }],
      rollcallSpeakerMap: [{ label: "Speaker 0", character: "Tobin", confidence: "high" }],
      rollcallQuality: "degraded",
      rollcallQualityReasons: ["Rollcall speaker coverage is low"],
    },
    { llm: { async complete() { throw new Error("no LLM"); } }, resolveModel: () => undefined, logger: () => undefined, now: () => new Date() },
  );
  assert.equal(result.output.quality, "degraded");
  assert.deepEqual(result.output.reasons, ["Rollcall speaker coverage is low"]);
});

test("§2: a degraded rollcall-prefix result never carries 'high' confidence through, even though trim-segments assigned it", async () => {
  const stage = makeSpeakerAttributionStage();
  const result = await stage.run(
    {
      transcript: "text",
      roster: [{ name: "Tobin" }],
      rollcallSpeakerMap: [{ label: "Speaker 0", character: "Tobin", confidence: "high" }],
      rollcallQuality: "degraded",
      rollcallQualityReasons: ["low coverage"],
    },
    { llm: { async complete() { throw new Error("no LLM"); } }, resolveModel: () => undefined, logger: () => undefined, now: () => new Date() },
  );
  assert.equal(result.output.speakers[0].confidence, "medium");
});

test("§2: an 'ok' rollcall-prefix result keeps its high confidence (only degraded/failed are capped)", async () => {
  const stage = makeSpeakerAttributionStage();
  const result = await stage.run(
    {
      transcript: "text",
      roster: [{ name: "Tobin" }],
      rollcallSpeakerMap: [{ label: "Speaker 0", character: "Tobin", confidence: "high" }],
      rollcallQuality: "ok",
    },
    { llm: { async complete() { throw new Error("no LLM"); } }, resolveModel: () => undefined, logger: () => undefined, now: () => new Date() },
  );
  assert.equal(result.output.speakers[0].confidence, "high");
});

test("§2: a failed rollcall falling back to llm-context caps every line at medium confidence, even if the model claims 'high'", async () => {
  const stage = makeSpeakerAttributionStage();
  const result = await stage.run(
    {
      transcript: "[00:00] Speaker 0: let us go",
      roster: [{ name: "Tobin" }],
      model: "m",
      rollcallQuality: "failed",
      rollcallQualityReasons: ["voices merged"],
    },
    {
      llm: { async complete() { return JSON.stringify({ speakers: [{ label: "Speaker 0", character: "Tobin", confidence: "high" }] }); } },
      resolveModel: () => undefined,
      logger: () => undefined,
      now: () => new Date(),
    },
  );
  assert.equal(result.output.quality, "failed");
  assert.equal(result.output.speakers[0].confidence, "medium");
});

test("a normal llm-context run (no rollcall attempted at all) is left uncapped — the §2 cap only applies when a rollcall actually failed/degraded", async () => {
  const stage = makeSpeakerAttributionStage();
  const result = await stage.run(
    { transcript: "[00:00] Speaker 0: let us go", roster: [{ name: "Tobin" }], model: "m" },
    {
      llm: { async complete() { return JSON.stringify({ speakers: [{ label: "Speaker 0", character: "Tobin", confidence: "high" }] }); } },
      resolveModel: () => undefined,
      logger: () => undefined,
      now: () => new Date(),
    },
  );
  assert.equal(result.output.quality, undefined);
  assert.equal(result.output.speakers[0].confidence, "high");
});

