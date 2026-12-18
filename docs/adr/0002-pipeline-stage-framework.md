# ADR 0002 — Pipeline stage framework: typed I/O, `stage_results`, one runner for cost/logging

Status: **Accepted for the framework + facts/graph-ask wiring; chunk-pipeline wiring deferred**
(2026-09-26 — the original ask: the different pipelines are visible, but their
inputs, outputs and results should be easy to maintain).

## 1. Decision in one paragraph

Every LLM-backed step across scenekiln's three pipelines (chunk atmosphere, session facts,
campaign graph-ask) becomes a `Stage<I, O>` — a typed function `(input, ctx) -> output` with a
stable `id`/`version`, no side effects of its own. A single `runStage()` in
`src/pipelines/core/runner.ts` is the only place that calls a stage, measures duration, and
writes both `stage_results` (input/output/replay key) and `generation_costs` (existing table,
unchanged) — a stage's own `run()` body never touches either table or calls
`recordGenerationCost`/`saveStageResult` directly. `StageContext` (`llm`, `resolveModel`,
`logger`, `spendGate`) is the one seam a stage gets to the outside world.

## 2. What actually shipped this refactor

- `migrations/0040_stage_results.sql` — new, additive-only table (see its own header comment
  for the exact shape). Existing `chunks.analysis` and `fact_extraction_calls.raw_response`
  are untouched — this is a second, parallel record for stage-level replay/inspection, not a
  replacement. Dedup during the transition period is acceptable (per the card's own
  instruction) and will be cleaned up in a later card once every LLM call actually flows
  through a stage.
- `src/pipelines/core/{stage,context,runner,results}.ts` — the framework itself.
- `src/pipelines/campaign/graph-ask.stage.ts` — `askGraph` (src/facts/ask.ts, unchanged) wrapped
  as a `Stage`. **Not yet wired into `src/index.ts`'s `askCampaignGraph`** — see §3.
- `src/pipelines/session/` stubs (`facts-map.stage.ts` / `facts-reduce.stage.ts`) — initially drafted as typed `Stage` wrappers around `mapChunk`/`reduceSessionFacts`, but removed in CQ-08 as orphaned dead code since `extractSessionFacts` continues using `src/facts/extraction.ts` directly.

## 3. What did NOT ship this refactor, and why

The card's target shape lists `chunk/transcribe.stage.ts`, `scene.stage.ts`, `prompt.stage.ts`,
`image.stage.ts` as the chunk pipeline's stages, with `chunk-processor.ts` becoming a thin
orchestrator over them. That rewrite is **not done in this refactor**. Reason: `chunk-processor.ts`
is the one file in the whole codebase where a bug is a live financial bug — it opens/settles a
real spend-gate reserve around each of three provider calls (STT, analyst+prompt-writer as one
gated unit, image), with careful ordering around `ProviderCostError`, retry-resume-from-failed-
stage, and the moderation-fallback image retry. Splitting it into four independently-callable
stages while preserving that exact reserve/settle sequencing, the "resume from whichever stage
failed" behavior, and the byte-for-byte-identical-prompts requirement this refactor itself sets as
its bar for "behaviour preserved" is a correctness-critical rewrite that deserves its own card
with full `chunk-processor.test.ts` regression coverage run before/after, not a rider on an
otherwise-additive infra card. Doing it carelessly here risks exactly the double-spend bug
ADR 0001 already documents as the worst failure mode in this codebase.

Follow-up: ("scenekiln: move chunk-processor.ts onto the Stage/runner
framework — transcribe/scene/prompt/image, without changing the real billing formulas") tracks
this, scoped explicitly to require the full offline test suite green before/after with no diff
in `chunk-processor.test.ts` assertions on spend-gate call order.

`graph-ask.stage.ts` exists (typed, unit-testable) but isn't wired into `index.ts` yet either,
for a smaller reason: `askCampaignGraph`'s current `recordGenerationCost` call always writes a
`graph_qa` row (even when `askGraph`'s `onUsage` never fired, i.e. `model === ""`), which
`runStage`'s cost-recording condition (`result.model || result.costUsd !== undefined`) does not
exactly reproduce. Wiring it needs either a small runner tweak or an explicit "always record"
override flag — five minutes of work, but "behaviour preserved" is this refactor's hard requirement
and that one edge case deserves its own look, not a guess. Left for the same follow-up card.

Same reasoning, smaller stakes, for session extraction stages:
`extractAndReduce`'s actual loop (in `src/facts/extraction.ts`) sequences
`CHUNKS_PER_REDUCE_BATCH`-sized reduce batches with a graph reload between each one, and
recovers a `ReduceOverflowError` by splitting the batch and recursing up to `MAX_SPLIT_DEPTH`
times (`reduceWithOverflowRecovery`) — reproducing that inside `runStage` calls without
changing behaviour is a correctness-sensitive rewrite deferred from this refactor. The draft
wrapper stubs (`facts-map.stage.ts` / `facts-reduce.stage.ts`) remained unwired and were
removed as dead code in CQ-08; extraction remains on `src/facts/extraction.ts`.

## 4. Target layout (unchanged from the card body, kept here as the map)

```text
src/pipelines/
  core/
    stage.ts        // Stage<I, O> { pipeline; id; version; run(input, ctx) }
    context.ts       // StageContext: llm, resolveModel, logger, spendGate
    runner.ts        // runStage(): calls the stage, writes stage_results + generation_costs, replays a saved result unless forceRerun
    results.ts       // stage_results: hashStageInput / saveStageResult / findStageResult
  campaign/
    graph-ask.stage.ts   // done, not yet wired (see §3)
  chunk/                 // chunk pipeline stages (transcribe, scene, prompt, image, story, speaker-attribution)
```

## 5. Rules for whoever wires the remaining stages in

- Typed I/O + zod schema for any LLM-facing output, `id`, `version` bumped whenever the
  prompt/logic changes — per stage.
- `stage_results` migration only adds; never remove `fact_extraction_calls`/`chunks.analysis`
  reads until every consumer has moved to `stage_results` and a separate card does the cutover.
- Cost is written ONLY by `runStage` — a stage calling `ctx.llm` directly outside `runStage`
  (or writing `generation_costs`/`stage_results` itself) is a bug; add a lint rule or test
  guard for this once the chunk pipeline is actually split (the card's own suggestion).
- Rerun/reanalyze is one shared command: `npm run pipeline:rerun -- --stage <id> --session
  <slug> [--from-saved] [--paid]`, paid only with the literal `--paid` flag, never from the
  environment (same convention `facts-rebuild.ts` already established and that must survive
  the migration to `runStage`, since a future `pipeline:rerun` will call it under the hood).
