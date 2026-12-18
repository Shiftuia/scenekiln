import { unlink } from "node:fs/promises";
import path from "node:path";
import type pg from "pg";
import type { TranscriptionProvider } from "../transcription/provider.js";
import type { LLMProvider } from "../llm/provider.js";
import type { ImageProvider } from "../image/provider.js";
import { presentCharacterNames, DEFAULT_MAX_MINUTES_WITHOUT_IMAGE } from "../llm/scene-analysis.js";
import { buildSceneAnalysis } from "../llm/scene-analysis.js";
import type { PromptWriterResult } from "../llm/scene-analysis.js";
import { getPrompts } from "../llm/prompts.js";
import type { SessionManager, SessionDirs } from "../session/session-manager.js";
import { keyFor } from "../session/session-manager.js";
import { DEFAULT_CAMPAIGN_LANGUAGE, type ChunkRecord, type ReferenceMode } from "../types.js";
import { extensionForMimeType } from "../image/mime.js";
import { getImageDimensions } from "../image/resize.js";
import { sanitizeImagePromptDetailed } from "../image/prompt-sanitizer.js";
import { composeImagePrompt, resolvePresent, type ComposeCharacter } from "../image/compose-prompt.js";
import { buildReferenceSet, type ReferenceCharacter } from "../image/reference-set.js";
import { getImageModelCapabilities } from "../image/model-capabilities.js";
import { computeFocalPriority } from "../llm/focal-rotation.js";
import { resolveStyle, type StyleSelection } from "../image/style-presets.js";
import { evaluateAudioChunk, isTranscriptSilent, SKIP_REASON, type DurationProbe } from "./chunk-guard.js";
import type { ObjectStore } from "../storage/object-store.js";
import { withReadableFile, withReadableFiles } from "../storage/read-through.js";
import { recordGenerationCost, type GenerationCostInput } from "../costs/cost-recorder.js";
import { recordImage } from "../image/image-recorder.js";
import { ProviderCostError } from "../costs/provider-cost-error.js";
import { usdToMicros } from "../costs/money.js";
import type { SpendGate } from "../identity/edition.js";
import { resolveAccountId, SELF_HOST_OWNER_ID } from "../identity/identity.js";
import { openRouterUserId } from "../openrouter/user.js";
import { shouldAutoPause } from "../session/lifecycle-config.js";
import { runStage } from "../pipelines/core/runner.js";
import type { StageContext } from "../pipelines/core/context.js";
import type { StageScope } from "../pipelines/core/results.js";
import { makeTranscribeStage } from "../pipelines/chunk/transcribe.stage.js";
import { makeSceneStage } from "../pipelines/chunk/scene.stage.js";
import { makePromptStage } from "../pipelines/chunk/prompt.stage.js";
import { makeImageStage, sanitizedPromptFromError } from "../pipelines/chunk/image.stage.js";
import { makeStoryStage } from "../pipelines/chunk/story.stage.js";
import { makeSpeakerAttributionStage } from "../pipelines/chunk/speaker-attribution.stage.js";
import { buildChunkContext, type ChunkContextSettings } from "../pipelines/chunk/context.js";
import { loadPromptFile } from "../llm/prompts.js";
import type { RollcallManager } from "../rollcall/rollcall-manager.js";
import { computeRollcallStatus, HOST_SLOT_ID } from "../rollcall/rollcall-manager.js";
import { mixRollcallPrefix, type RollcallSample } from "../rollcall/audio-mix.js";
import { trimPrefixSegments, type RollcallIntro } from "../rollcall/trim-segments.js";
import type { SpeakerAttributionEntry } from "../pipelines/chunk/speaker-attribution.stage.js";
import { checkChunkRollcallQuality } from "../rollcall/chunk-quality.js";
import { formatDiarizedTranscript } from "../transcription/format.js";

/** Campaign data used to ground scene analysis and attach the campaign photo to scene image requests. */
export interface CampaignSceneSource {
  getCampaign(id: string): Promise<{
    name: string;
    gameMasterName?: string;
    /** App-level owner seam (identity.ts) — resolved to the billing account before any gated provider call. */
    ownerId?: string;
    characters: ({ id?: string; name: string; description: string; playerName?: string } & ComposeCharacter)[];
    stylePresetId?: string;
    styleCustomText?: string;
    allowBlood?: boolean;
    referenceMode?: ReferenceMode;
    language?: string;
  }>;
  /** The image to send as the reference input — the downscaled derivative when one exists, else the original upload. */
  getCampaignPhoto(id: string): Promise<{ path: string; mimeType: string } | undefined>;
  /** Roster with per-character reference images resolved (optional: sources without crops fall back to the group photo only). */
  getRosterWithReferences?(id: string): Promise<ReferenceCharacter[]>;
}

export interface ChunkProcessorDeps {
  transcription: TranscriptionProvider;
  llm: LLMProvider;
  image: ImageProvider;
  session: SessionManager;
  dirs: SessionDirs;
  campaign: CampaignSceneSource;
  deleteAudioAfterProcessing: boolean;
  /** Per-call model ids (settings.analystModel / promptWriterModel); unset = provider default. */
  getModels?: () => { analyst?: string; promptWriter?: string; story?: string };
  /** settings.maxMinutesWithoutImage; unset = DEFAULT_MAX_MINUTES_WITHOUT_IMAGE. */
  getMaxMinutesWithoutImage?: () => number | undefined;
  /** settings.minChunkSeconds; unset = DEFAULT_MIN_CHUNK_SECONDS (see chunk-guard.ts). */
  getMinChunkSeconds?: () => number | undefined;
  /** ChunkContext (ADR 0002, src/pipelines/chunk/context.ts): whether/how far back stages read the predecessor chunk's transcript tail. Unset = disabled (matches settings.previousTranscriptTailEnabled's default false). */
  getChunkContextSettings?: () => ChunkContextSettings;
  /** config.sessionLifecycleEnabled — gates the auto-pause-on-forgotten-recording rule (see maybeAutoPauseSession) so it's a no-op while the card 4 flag is off. */
  getSessionLifecycleEnabled?: () => boolean;
  /** Test seam: replaces the ffprobe duration lookup used by the silent-chunk guard. */
  probeAudioDuration?: DurationProbe;
  /** Transcript .txt / generated image bytes are written through this when set (design doc §4) — for the disk driver this produces the identical file at the identical location as before. Optional for back-compat with tests that assert on plain fs writes; when omitted, falls back to fs.writeFile directly (pre-ObjectStore behavior). */
  objectStore?: ObjectStore;
  /** Needed alongside objectStore to derive a store key from an absolute fs path (see chunk-processor's writeArtifact()). */
  campaignsDir?: string;
  /** Postgres pool for generation_costs writes (see src/costs/cost-recorder.ts). Optional so tests that don't care about cost tracking don't need a live DB. Also the stage_results pool (ADR 0002) — see runStage calls below. */
  pool?: pg.Pool;
  /** Edition-aware spend gate (ADR 0002): reserved before each paid provider call, settled to the real usage.cost after. self-host always allows; hosted delegates to the billing ledger. Optional — unset means no spend gate (back-compat for tests / a deployment with no billing configured), matching how `pool` already opts out of cost logging. */
  spendGate?: SpendGate;
  /** settings-free reserve ceiling per gated call (config.generationReserveUsd, conservative flat default). Required alongside billing for the gate to actually run. */
  getGenerationReserveUsd?: () => number;
  /** Rollcall storage (ADR 0002) — unset means the rollcall feature is inert: no rollcall-prefix mixing is attempted and speaker-attribution always uses the llm-context strategy. */
  rollcall?: RollcallManager;
  /**
   * Settings-driven rollcall quality thresholds (§1).
   * Unset = built-in defaults (minCoverage: 0.50, maxExtraSpeakers: 1).
   * Called on each chunk so a settings change applies to subsequent chunks
   * without restarting the session.
   */
  getRollcallQualityThresholds?: () => { minCoverage: number; maxExtraSpeakers: number };
  /** settings.focalCapEnabled / focalCapMax. Unset = flag off, max 2. */
  getFocalCapSettings?: () => { enabled: boolean; max: number };
  /** Resolves the configured image model id (same resolution as the ImageProvider itself) — needed here only to look up its reference-count cap (src/image/model-capabilities.ts) for buildReferenceSet's trim. Unset = treated as unknown model (conservative 4-reference default). */
  getImageModelId?: () => string;
  /**
   * F4 (code review): the pg-boss job id driving this call, when
   * there is one (chunk-process-job.ts's handler; unset on the inline
   * backend, which has no redelivery to dedup against). Used as the spend-
   * gate reserve ref's stable component — see openSpendGate's doc comment.
   */
  jobId?: string;
}

/** The `reason` shown on a chunk whose image was skipped for lack of balance (chunk pill tooltip / inspector) — distinct from chunk-guard's silent/short-chunk SKIP_REASON. */
export const BALANCE_SKIP_REASON = "skipped: insufficient balance";

/**
 * Gates one paid provider call (STT / LLM analysis / image / story) behind a
 * conservative reserve, per the promo-balance worker's decision on
 * insufficient-balance behaviour: the provider is never called at all when
 * the reserve can't be covered — the session keeps going in text-only mode
 * (transcript/facts still write; no image) rather than failing the chunk.
 * No-ops (always allowed) when billing isn't wired (tests, or a deployment
 * that hasn't configured it), matching how `pool` already opts out of cost
 * logging above.
 */
async function openSpendGate(
  deps: ChunkProcessorDeps,
  session: SessionManager,
  chunkId: string,
  callType: string,
  ownerId: string | undefined,
): Promise<{ allowed: boolean; settle: (actualCostUsd: number | null | undefined) => Promise<void> }> {
  if (!deps.spendGate || !deps.getGenerationReserveUsd) {
    return { allowed: true, settle: async () => undefined };
  }
  const spendGate = deps.spendGate;
  const accountId = resolveAccountId(ownerId ?? SELF_HOST_OWNER_ID);
  const reserveMicros = Math.max(1, usdToMicros(deps.getGenerationReserveUsd()));
  const ref = deps.jobId ? `${deps.jobId}:${callType}` : `${chunkId}:${callType}:${crypto.randomUUID()}`;

  const { allowed } = await spendGate.reserve(accountId, reserveMicros, ref);
  if (!allowed) {
    session.log(`Balance exhausted before ${callType} for ${chunkId}; continuing without the provider call (text mode)`, "warn");
    return { allowed: false, settle: async () => undefined };
  }

  let settled = false;
  return {
    allowed: true,
    settle: async (actualCostUsd) => {
      if (settled) return; // defensive — a call site must settle exactly once
      settled = true;
      const actualMicros = actualCostUsd === undefined ? 0 : actualCostUsd === null ? reserveMicros : usdToMicros(actualCostUsd);
      try {
        await spendGate.settle(accountId, ref, actualMicros);
      } catch (err) {
        session.log(`Billing settle failed for ${chunkId} (${callType}): ${err instanceof Error ? err.message : String(err)}`, "error");
      }
    },
  };
}

interface GatedStageContext {
  settle: (actualCostUsd: number | null | undefined) => void;
}

interface RunGatedStageOptions<T> {
  deps: ChunkProcessorDeps;
  chunk: ChunkRecord;
  callType: GenerationCostInput["callType"];
  ownerId?: string;
  run: (ctx: GatedStageContext) => Promise<T>;
  onInsufficientBalance?: () => Promise<void>;
  onFailure?: (err: unknown) => void;
}

/**
 * Standardized lifecycle wrapper around paid provider stages:
 * opens the spend gate reserve, runs the stage work, settles on success,
 * captures ProviderCostError or releases on generic failure, and records costs.
 */
async function runGatedStage<T>(opts: RunGatedStageOptions<T>): Promise<{ ok: true; value: T } | { ok: false }> {
  const { deps, chunk, callType, ownerId, onInsufficientBalance, onFailure, run } = opts;
  const gate = await openSpendGate(deps, deps.session, chunk.id, callType, ownerId);
  if (!gate.allowed) {
    if (onInsufficientBalance) await onInsufficientBalance();
    return { ok: false };
  }

  let settledCost: number | null | undefined = null;
  const ctx: GatedStageContext = {
    settle(cost) {
      settledCost = cost;
    },
  };

  try {
    const value = await run(ctx);
    await gate.settle(settledCost);
    return { ok: true, value };
  } catch (err) {
    if (err instanceof ProviderCostError) {
      void logCost(deps, chunk, { callType, model: err.model, costUsd: err.costUsd, succeeded: false });
      await gate.settle(err.costUsd);
    } else {
      await gate.settle(undefined);
    }
    if (onFailure) onFailure(err);
    return { ok: false };
  }
}

/**
 * Records one generation_costs row for a provider call attempt that a
 * runStage call couldn't (failure paths, and the ANALYZING catch's
 * pre-existing "always attribute to analyst" quirk). Never throws.
 */
async function logCost(deps: ChunkProcessorDeps, chunk: ChunkRecord, input: Omit<GenerationCostInput, "campaignId" | "sessionId" | "chunkIndex">): Promise<number | undefined> {
  if (!deps.pool) return undefined;
  return recordGenerationCost(deps.pool, {
    ...input,
    campaignId: deps.session.activeCampaignId,
    sessionId: deps.session.dbSessionId,
    chunkIndex: chunk.index,
  });
}

/** stage_results scope for this chunk (ADR 0002) — same triple every stage call within processChunk uses. */
function stageScope(deps: ChunkProcessorDeps, chunk: ChunkRecord): StageScope {
  return { campaignId: deps.session.activeCampaignId!, sessionId: deps.session.dbSessionId, chunkIndex: chunk.index };
}

/** StageContext for the chunk pipeline's stages. */
function chunkStageContext(deps: ChunkProcessorDeps, session: SessionManager): StageContext {
  return { llm: deps.llm, resolveModel: () => undefined, logger: (message, level) => session.log(message, level), now: () => new Date() };
}

/** Writes an artifact through the object store when configured, else plain fs.writeFile. */
async function writeArtifact(deps: ChunkProcessorDeps, absPath: string, data: Buffer | string, contentType: string): Promise<void> {
  if (deps.objectStore && deps.campaignsDir) {
    const key = path.relative(deps.campaignsDir, absPath).split(path.sep).join("/");
    await deps.objectStore.putObject(key, typeof data === "string" ? Buffer.from(data, "utf-8") : data, contentType);
    return;
  }
  const { writeFile } = await import("node:fs/promises");
  await writeFile(absPath, data as never);
}

/**
 * Step 1: Transcription stage.
 * Validates audio duration, manages rollcall mixing, invokes transcribe Stage,
 * handles trimming / diarization / quality check, saves transcript artifacts,
 * triggers speaker attribution, cleans up audio, and validates non-silent transcript.
 */
async function processTranscriptionStep(
  deps: ChunkProcessorDeps,
  chunk: ChunkRecord,
  scope: StageScope,
  stageCtx: StageContext,
): Promise<boolean> {
  const { session } = deps;

  // F3: a transcript_key already persisted means STT already ran and was already billed
  if (chunk.transcriptPath && !chunk.transcript) {
    handleFailure(session, chunk.id, "TRANSCRIBING", new Error(`Transcript for ${chunk.id} is persisted (${chunk.transcriptPath}) but could not be read — retry without re-transcribing`));
    return false;
  }

  if (chunk.transcript) {
    return true;
  }

  session.updateChunk(chunk.id, { status: "TRANSCRIBING", error: undefined, skipReason: undefined });
  session.setStatus("TRANSCRIBING");

  // Silent/too-short guard runs before the transcode + API call
  const verdict = await withReadableFile(deps.objectStore, deps.campaignsDir, chunk.audioPath, (localPath) =>
    evaluateAudioChunk(localPath, {
      minChunkSeconds: deps.getMinChunkSeconds?.(),
      probe: deps.probeAudioDuration,
    }),
  );
  if (verdict.skip) {
    await markSkipped(deps, session, chunk.id, `${verdict.detail}; not transcribed`);
    return false;
  }

  const format = path.extname(chunk.audioPath).slice(1).toLowerCase() || "wav";
  const campaign = await deps.campaign.getCampaign(session.activeCampaignId!).catch(() => undefined);
  const roster = campaign?.characters ?? [];
  const rosterIds = roster.map((c) => c.id).filter((id): id is string => !!id);

  let rollcallIntros: RollcallIntro[] | undefined;
  let rollcallSamples: Awaited<ReturnType<RollcallManager["listForSession"]>> | undefined;
  if (deps.rollcall && rosterIds.length > 0) {
    const samples = await deps.rollcall.listForSession(session.dbSessionId!);
    const hasHostSample = samples.some((s) => s.characterId === HOST_SLOT_ID);
    const targetRosterIds = hasHostSample ? [HOST_SLOT_ID, ...rosterIds] : rosterIds;
    if (computeRollcallStatus(samples, targetRosterIds).complete) {
      rollcallSamples = samples;
      const hostIntro: RollcallIntro[] = hasHostSample
        ? [
            {
              characterId: HOST_SLOT_ID,
              characterName: "Host",
              // Intentional Russian: spoken host cues ("host", "game master") used for self-intro matching.
              aliases: ["ведущий", "ведущая", "мастер", ...(campaign?.gameMasterName ? [campaign.gameMasterName] : [])],
              isHost: true,
            },
          ]
        : [];
      rollcallIntros = [
        ...hostIntro,
        ...roster
          .filter((c) => c.id && rosterIds.includes(c.id))
          .map((c) => ({ characterId: c.id!, characterName: c.name, aliases: c.playerName ? [c.playerName] : undefined })),
      ];
    }
  }

  session.log(`Model call: transcribing ${chunk.id}`);
  const transcribeStage = makeTranscribeStage(deps.transcription);

  const gatedResult = await runGatedStage({
    deps,
    chunk,
    callType: "stt",
    ownerId: campaign?.ownerId,
    onInsufficientBalance: async () => {
      await markSkipped(deps, session, chunk.id, "insufficient balance; not transcribed", BALANCE_SKIP_REASON);
    },
    onFailure: (err) => {
      handleFailure(session, chunk.id, "TRANSCRIBING", err);
    },
    run: async (gctx) => {
      let prefixDurationSeconds = 0;
      const { text: transcript, segments: rawSegments, costUsd: sttCostUsd } = await withReadableFile(
        deps.objectStore,
        deps.campaignsDir,
        chunk.audioPath,
        (localPath) =>
          rollcallSamples && rollcallSamples.length > 0
            ? withReadableFiles(
                deps.objectStore,
                deps.campaignsDir,
                rollcallSamples.map((s) => ({ path: path.join(deps.campaignsDir ?? "", s.storageKey), mimeType: s.mime, characterId: s.characterId })),
                async (resolvedSamples) => {
                  const mixInput: RollcallSample[] = resolvedSamples.map((s) => ({ characterId: s.characterId, audioPath: s.path }));
                  let mixed: Awaited<ReturnType<typeof mixRollcallPrefix>> | undefined;
                  try {
                    mixed = await mixRollcallPrefix(mixInput, localPath);
                    prefixDurationSeconds = mixed.prefixDurationSeconds;
                    return await runStage(
                      transcribeStage,
                      { audioPath: mixed.mixedAudioPath, format: "mp3", language: campaign?.language ?? DEFAULT_CAMPAIGN_LANGUAGE },
                      scope,
                      stageCtx,
                      { pool: deps.pool, costCallType: "stt", forceRerun: true, forceRecordCost: true },
                    ).then((r) => r.output);
                  } catch (err) {
                    session.log(`Rollcall prefix mixing failed, falling back to plain transcription: ${err instanceof Error ? err.message : String(err)}`, "warn");
                    prefixDurationSeconds = 0;
                    rollcallIntros = undefined;
                    return runStage(
                      transcribeStage,
                      { audioPath: localPath, format, language: campaign?.language ?? DEFAULT_CAMPAIGN_LANGUAGE },
                      scope,
                      stageCtx,
                      { pool: deps.pool, costCallType: "stt", forceRerun: true, forceRecordCost: true },
                    ).then((r) => r.output);
                  } finally {
                    await mixed?.cleanup();
                  }
                },
              )
            : runStage(
                transcribeStage,
                { audioPath: localPath, format, language: campaign?.language ?? DEFAULT_CAMPAIGN_LANGUAGE },
                scope,
                stageCtx,
                { pool: deps.pool, costCallType: "stt", forceRerun: true, forceRecordCost: true },
              ).then((r) => r.output),
      );
      gctx.settle(sttCostUsd ?? null);
      return { transcript, rawSegments, prefixDurationSeconds };
    },
  });

  if (!gatedResult.ok) return false;

  const { transcript, rawSegments, prefixDurationSeconds } = gatedResult.value;

  let segments = rawSegments;
  let rollcallSpeakerMap: SpeakerAttributionEntry[] | undefined;
  let rollcallQuality: "ok" | "degraded" | "failed" | undefined;
  let rollcallQualityReasons: string[] | undefined;
  if (prefixDurationSeconds > 0 && rawSegments?.length && rollcallIntros) {
    const trimmed = trimPrefixSegments(rawSegments, prefixDurationSeconds, rollcallIntros);
    segments = trimmed.segments;

    const thresholds = deps.getRollcallQualityThresholds?.();
    const qualityResult = checkChunkRollcallQuality({
      rollcallCharacterIds: rollcallIntros.map((intro) => intro.characterId),
      rollcallSpeakerMap: trimmed.speakerMap,
      bodySegments: segments ?? [],
      hasHostSlot: rollcallIntros.some((intro) => intro.isHost),
      minCoverage: thresholds?.minCoverage,
      maxExtraSpeakers: thresholds?.maxExtraSpeakers,
    });

    rollcallQuality = qualityResult.quality;
    rollcallQualityReasons = qualityResult.reasons.length > 0 ? qualityResult.reasons : undefined;

    if (qualityResult.quality === "failed") {
      session.log(
        `Rollcall quality check FAILED for chunk ${chunk.id}: ${qualityResult.reasons.join("; ")} — falling back to llm-context speaker attribution`,
        "warn",
      );
      rollcallSpeakerMap = undefined;
    } else if (qualityResult.quality === "degraded") {
      session.log(
        `Rollcall quality check DEGRADED for chunk ${chunk.id}: ${qualityResult.reasons.join("; ")} — using ${qualityResult.verifiedEntries.length}/${trimmed.speakerMap.length} verified rollcall entries`,
        "warn",
      );
      rollcallSpeakerMap = qualityResult.verifiedEntries;
    } else {
      rollcallSpeakerMap = trimmed.speakerMap;
    }
  }

  const transcript_ = (segments && rollcallSpeakerMap ? formatDiarizedTranscript(segments) : undefined) ?? transcript;
  const transcriptPath = path.join(deps.dirs.transcripts, `${chunk.id}.txt`);
  await writeArtifact(deps, transcriptPath, transcript_, "text/plain; charset=utf-8");
  if (segments?.length) {
    await writeArtifact(deps, path.join(deps.dirs.transcripts, `${chunk.id}.segments.json`), JSON.stringify(segments, null, 1), "application/json");
  }
  session.updateChunk(chunk.id, { transcript: transcript_, transcriptPath });

  if (segments?.length) {
    try {
      const attribution = await runStage(
        makeSpeakerAttributionStage(),
        {
          transcript: transcript_,
          roster: roster.map((c) => ({ name: c.name, description: c.description, playerName: c.playerName })),
          language: campaign?.language,
          rollcallSpeakerMap,
          rollcallQuality,
          rollcallQualityReasons,
        },
        scope,
        stageCtx,
        { pool: deps.pool, costCallType: "speaker_attribution" },
      );
      session.updateChunk(chunk.id, {
        speakerAttribution: {
          speakers: attribution.output.speakers,
          strategy: attribution.output.strategy,
          quality: attribution.output.quality,
          reasons: attribution.output.reasons,
        },
      });
    } catch (err) {
      session.log(`Speaker attribution failed (non-blocking): ${err instanceof Error ? err.message : String(err)}`, "warn");
    }
  }

  if (deps.deleteAudioAfterProcessing) {
    if (deps.objectStore && deps.campaignsDir) {
      const key = path.relative(deps.campaignsDir, chunk.audioPath).split(path.sep).join("/");
      await deps.objectStore.deleteObject(key).catch(() => undefined);
    } else {
      await unlink(chunk.audioPath).catch(() => undefined);
    }
  }

  if (isTranscriptSilent(transcript_, segments)) {
    await markSkipped(deps, session, chunk.id, `transcript has ${transcript_.trim().length} characters; analysis skipped`);
    return false;
  }

  return true;
}

/**
 * Step 2: Scene analysis stage.
 * Executes analyst and prompt-writer stages under a unified spend gate,
 * builds the unified SceneAnalysis object, and updates session scene state.
 */
async function processAnalysisStep(
  deps: ChunkProcessorDeps,
  chunk: ChunkRecord,
  scope: StageScope,
  stageCtx: StageContext,
): Promise<ReturnType<typeof buildSceneAnalysis> | undefined> {
  const { session } = deps;
  const currentChunk = session.getChunk(chunk.id);
  if (!currentChunk?.transcript) return undefined;
  if (currentChunk.analysis) return currentChunk.analysis;

  session.updateChunk(chunk.id, { status: "ANALYZING", error: undefined });
  session.setStatus("ANALYZING");

  const campaignData = await deps.campaign.getCampaign(session.activeCampaignId!).catch(() => undefined);
  const previous = session.getPreviousImage();
  const isHistoricalRetry = session.getChunkOrderIndex(chunk.id) < session.getChunkOrderLength() - 1;
  const context = isHistoricalRetry ? session.getContextForChunk(chunk.id) : {};
  const drySpell = session.getDrySpellContext(chunk.id);
  const maxMinutesWithoutImage = deps.getMaxMinutesWithoutImage?.() ?? DEFAULT_MAX_MINUTES_WITHOUT_IMAGE;
  const style = resolveStyle(session.getStyleSelection(), toStyleSelection(campaignData), (w) => session.log(w, "warn"));
  const models = deps.getModels?.();
  const prompts = getPrompts();
  const chunkContext = buildChunkContext(session, chunk.index, deps.getChunkContextSettings?.() ?? { enabled: false, tailChars: 0 });

  session.log(`Model call: analyzing scene for ${chunk.id}`);

  const gatedResult = await runGatedStage({
    deps,
    chunk,
    callType: "analyst",
    ownerId: campaignData?.ownerId,
    onInsufficientBalance: async () => {
      await markSkipped(deps, session, chunk.id, "insufficient balance; analysis skipped", BALANCE_SKIP_REASON);
    },
    onFailure: (err) => {
      handleFailure(session, chunk.id, "ANALYZING", err);
    },
    run: async (gctx) => {
      const analyst = await runStage(
        makeSceneStage(prompts.analyst),
        {
          previousScene: isHistoricalRetry ? context.previousScene : session.getCurrentScene(),
          previousImageDescription: isHistoricalRetry ? context.previousImageDescription : previous?.description,
          initialDescription: session.getInitialDescription(),
          carryover: session.getCarryoverContext(),
          campaignName: campaignData?.name,
          gameMasterName: campaignData?.gameMasterName,
          characters: campaignData?.characters,
          transcript: currentChunk.transcript!,
          language: campaignData?.language ?? session.getLanguage(),
          allowBlood: campaignData?.allowBlood !== false,
          models,
          openRouterUser: openRouterUserId(campaignData?.ownerId),
          drySpell: { ...drySpell, maxMinutesWithoutImage },
          previousTranscriptTail: chunkContext.previousTranscriptTail,
        },
        scope,
        stageCtx,
        { pool: deps.pool, costCallType: "analyst", forceRerun: true, forceRecordCost: true },
      ).then((r) => r.output);

      let analysisCostUsd: number | null = analyst.costUsd;
      let visual: PromptWriterResult | undefined;
      if (analyst.generate_image) {
        const focalCap = deps.getFocalCapSettings?.() ?? { enabled: false, max: 2 };
        const promptResult = await runStage(
          makePromptStage(prompts.writer),
          {
            scene: analyst.current_scene,
            styleHints: style.toneHint,
            allowBlood: campaignData?.allowBlood !== false,
            model: models?.promptWriter,
            openRouterUser: openRouterUserId(campaignData?.ownerId),
            focalCapEnabled: focalCap.enabled,
            focalCapMax: focalCap.max,
            backgroundStreaks: focalCap.enabled
              ? session.getBackgroundStreaks(chunk.id, (campaignData?.characters ?? []).map((c) => c.name))
              : undefined,
          },
          scope,
          stageCtx,
          { pool: deps.pool, costCallType: "prompt_writer", forceRerun: true, forceRecordCost: true },
        );
        visual = promptResult.output;
        analysisCostUsd = analysisCostUsd === null || visual.costUsd === null ? null : (usdToMicros(analysisCostUsd) + usdToMicros(visual.costUsd)) / 1_000_000;
      }

      gctx.settle(analysisCostUsd);
      return { analyst, visual };
    },
  });

  if (!gatedResult.ok) return undefined;

  const { analyst, visual } = gatedResult.value;
  const analysis = buildSceneAnalysis(analyst, models, prompts, visual);
  session.updateChunk(chunk.id, { analysis });
  session.setScene(analysis.current_scene, analysis.summary, chunk.index);
  session.log(
    `Analysis for ${chunk.id}: generate_image=${analysis.generate_image}` +
      (analysis.image_class ? ` (${analysis.image_class})` : "") +
      (drySpell.minutesSinceLastImage !== undefined ? `, ${drySpell.minutesSinceLastImage} min since last image` : ", no image yet") +
      `, ${drySpell.consecutiveNoImageDecisions} no-image segment(s) before it — ${analysis.reason}`,
  );
  return analysis;
}

/**
 * Step 3: Story generation task.
 * Initiates the asynchronous background story stage if configured,
 * returning a promise that is awaited before chunk completion.
 */
function startStoryTask(
  deps: ChunkProcessorDeps,
  chunk: ChunkRecord,
  scope: StageScope,
  stageCtx: StageContext,
  analysis: ReturnType<typeof buildSceneAnalysis>,
): Promise<void> {
  const latestChunk = deps.session.getChunk(chunk.id);
  if (deps.getModels?.().story && analysis.in_game !== false && !analysis.story && latestChunk?.transcript) {
    return runChunkStory(deps, latestChunk, stageCtx, scope);
  }
  return Promise.resolve();
}

/**
 * Step 4: Image generation stage.
 * Handles non-image completion paths, idempotency guard, reference set building,
 * prompt composition, preventive moderation pass, image generation stage,
 * artifact storage, database registration, and TV state update.
 */
async function processImageStep(
  deps: ChunkProcessorDeps,
  chunk: ChunkRecord,
  scope: StageScope,
  stageCtx: StageContext,
  analysis: ReturnType<typeof buildSceneAnalysis>,
  story: Promise<void>,
): Promise<void> {
  const { session } = deps;

  if (!analysis.generate_image) {
    session.updateChunk(chunk.id, {
      status: "DONE",
      completedAt: new Date().toISOString(),
      ...(analysis.in_game === false ? { offTopic: true } : {}),
    });
    session.setStatus("READY");
    fireAndForgetAutoPause(deps, session, chunk.id);
    await story;
    return;
  }

  const chunkAfterAnalysis = session.getChunk(chunk.id);
  if (chunkAfterAnalysis?.status === "DONE" && chunkAfterAnalysis.imagePath) {
    await story;
    return;
  }

  try {
    session.updateChunk(chunk.id, { status: "GENERATING_IMAGE", error: undefined });
    session.setStatus("GENERATING_IMAGE");
    session.setImageGenStatus("GENERATING");

    const campaignId = session.activeCampaignId!;
    const campaignPhoto = await deps.campaign.getCampaignPhoto(campaignId).catch(() => undefined);
    const campaignData = await deps.campaign.getCampaign(campaignId).catch(() => undefined);
    const allowBlood = campaignData?.allowBlood !== false;

    session.log(`Model call: generating image for ${chunk.id}`);
    const rosterWithRefs = deps.campaign.getRosterWithReferences
      ? await deps.campaign.getRosterWithReferences(campaignId).catch(() => undefined)
      : undefined;
    const roster = campaignData?.characters ?? [];
    const present = resolvePresent(roster, presentCharacterNames(analysis.current_scene));
    const focalCapSettings = deps.getFocalCapSettings?.() ?? { enabled: false, max: 2 };
    const style = resolveStyle(session.getStyleSelection(), toStyleSelection(campaignData), (w) => session.log(w, "warn"));
    const references = buildReferenceSet({
      mode: campaignData?.referenceMode,
      roster: rosterWithRefs ?? roster.map((c) => ({ name: c.name, visual: c.visual, photoLocation: c.photoLocation, anchor: c.anchor })),
      present,
      characterActions: analysis.character_actions,
      groupPhoto: campaignPhoto,
      maxReferences: getImageModelCapabilities(deps.getImageModelId?.() ?? "").maxReferences,
      priorityOrder: computeFocalPriority(
        present.map((c) => ({ name: c.name, current_action: analysis.character_actions?.find((a) => a.name === c.name)?.action })),
        focalCapSettings.enabled ? session.getBackgroundStreaks(chunk.id, roster.map((c) => c.name)) : {},
      ),
    });
    const composedPrompt = composeImagePrompt({
      styleOpener: style.styleOpener,
      styleBlock: style.styleBlock,
      scene: analysis.image_prompt,
      roster,
      presentNames: presentCharacterNames(analysis.current_scene),
      characterActions: analysis.character_actions,
      references: references.slots,
      focalCapEnabled: focalCapSettings.enabled,
      focalCapMax: focalCapSettings.max,
    });
    const preventive = sanitizeImagePromptDetailed(composedPrompt, "preventive", allowBlood);
    const imagePrompt = preventive.prompt;
    if (preventive.replaced.length) {
      session.log(
        `Preventive sanitize changed the image prompt for ${chunk.id}; replaced: ${preventive.replaced.map((t) => `"${t}"`).join(", ")}`,
        "warn",
      );
    }
    session.updateChunk(chunk.id, { composedImagePrompt: imagePrompt });
    session.log(`Image prompt for ${chunk.id} (allowBlood=${allowBlood}): ${imagePrompt}`);
    if (references.images.length) {
      session.log(`Reference images for ${chunk.id} (${references.images.length}): ${references.slots.map((s) => (s.kind === "group" ? "group photo" : s.name)).join(", ")}`);
    }

    const imageStage = makeImageStage(deps.image);

    const gatedResult = await runGatedStage({
      deps,
      chunk,
      callType: "image",
      ownerId: campaignData?.ownerId,
      onInsufficientBalance: async () => {
        session.setImageGenStatus("FAILED");
        await markSkipped(deps, session, chunk.id, "insufficient balance; image skipped", BALANCE_SKIP_REASON);
      },
      onFailure: (err) => {
        session.setImageGenStatus("FAILED");
        const sanitizedPrompt = sanitizedPromptFromError(err);
        if (sanitizedPrompt) session.updateChunk(chunk.id, { composedImagePrompt: sanitizedPrompt });
        handleFailure(session, chunk.id, "GENERATING_IMAGE", err);
      },
      run: async (gctx) => {
        const { result, sanitizedPrompt, costId } = await withReadableFiles(deps.objectStore, deps.campaignsDir, references.images, (localReferences) =>
          runStage(
            imageStage,
            {
              chunkId: chunk.id,
              prompt: imagePrompt,
              aspectRatio: "16:9",
              referenceImages: localReferences,
              openRouterUser: openRouterUserId(campaignData?.ownerId),
              ownerId: campaignData?.ownerId,
              allowBlood,
              seed: session.getImageSeed(),
            },
            scope,
            stageCtx,
            { pool: deps.pool, costCallType: "image", forceRerun: true, forceRecordCost: true },
          ).then((r) => ({ ...r.output, costId: r.generationCostId })),
        );
        gctx.settle(result.costUsd ?? null);
        return { result, sanitizedPrompt, costId };
      },
    });

    if (!gatedResult.ok) return;

    const { result, sanitizedPrompt, costId } = gatedResult.value;
    if (sanitizedPrompt) session.updateChunk(chunk.id, { composedImagePrompt: sanitizedPrompt });

    const ext = extensionForMimeType(result.mimeType);
    const fileName = `${chunk.id}.${ext}`;
    const imagePath = path.join(deps.dirs.images, fileName);
    await writeArtifact(deps, imagePath, result.imageBuffer, result.mimeType);
    const dimensions = await getImageDimensions(result.imageBuffer);
    if (deps.pool && deps.campaignsDir) {
      void recordImage(deps.pool, {
        campaignId,
        kind: "scene",
        sessionId: session.dbSessionId,
        chunkIndex: chunk.index,
        storageKey: keyFor(deps.campaignsDir, imagePath),
        width: dimensions?.width,
        height: dimensions?.height,
        mime: result.mimeType,
        source: "generated",
        model: result.model,
        provider: "openrouter",
        stylePresetId: style.presetId,
        styleBlock: style.styleBlock,
        prompt: imagePrompt,
        referenceImageLabels: references.slots.map((s) => (s.kind === "group" ? "group-photo" : s.name)),
        seed: session.getImageSeed(),
        allowBlood,
        costUsd: result.costUsd,
        generationCostId: costId,
        focalCapEnabled: focalCapSettings.enabled,
        focalCapMax: focalCapSettings.max,
      });
    }

    session.updateChunk(chunk.id, {
      imagePath,
      status: "DONE",
      completedAt: new Date().toISOString(),
      ...(analysis.recapCaption
        ? { recapCaption: analysis.recapCaption, recapCaptionLanguage: campaignData?.language ?? session.getLanguage(), recapCaptionGeneratedAt: new Date().toISOString() }
        : {}),
    });
    const sessionId = path.basename(deps.dirs.root);
    session.setCurrentImage(`/media/${campaignId}/sessions/${sessionId}/images/${fileName}`, imagePath, analysis.image_prompt, chunk.index);
    session.setImageGenStatus("COMPLETE");
    session.setStatus("READY");
  } finally {
    await story;
  }
}

/**
 * Runs the full pipeline for one completed audio chunk:
 * audio -> transcript -> scene analysis -> (maybe) image -> update TV state.
 * Never throws — failures are recorded on the chunk and logged so recording
 * can keep going regardless of outcome. Sequential stage orchestrator over
 * the transcribe/scene/prompt/image Stages.
 */
export async function processChunk(deps: ChunkProcessorDeps, chunk: ChunkRecord): Promise<void> {
  const scope = stageScope(deps, chunk);
  const stageCtx = chunkStageContext(deps, deps.session);

  // 1. Transcription step
  const transcribed = await processTranscriptionStep(deps, chunk, scope, stageCtx);
  if (!transcribed) return;

  // 2. Scene analysis step
  const analysis = await processAnalysisStep(deps, chunk, scope, stageCtx);
  if (!analysis) return;

  // 3. Story step (concurrent background with image)
  const storyPromise = startStoryTask(deps, chunk, scope, stageCtx, analysis);

  // 4. Image step
  await processImageStep(deps, chunk, scope, stageCtx, analysis, storyPromise);
}

async function runChunkStory(deps: ChunkProcessorDeps, chunk: ChunkRecord, ctx: StageContext, scope: StageScope): Promise<void> {
  const { session } = deps;
  const campaign = await deps.campaign.getCampaign(session.activeCampaignId!);
  await runGatedStage({
    deps,
    chunk,
    callType: "story",
    ownerId: campaign.ownerId,
    onFailure: (err) => {
      session.log(`Story failed for ${chunk.id}: ${err instanceof Error ? err.message : String(err)}`, "warn");
    },
    run: async (gctx) => {
      const previous = chunk.index > 0 ? session.getChunk(`chunk-${String(chunk.index).padStart(3, "0")}`)?.analysis?.story : undefined;
      const chunkContext = buildChunkContext(session, chunk.index, deps.getChunkContextSettings?.() ?? { enabled: false, tailChars: 0 });
      const result = await runStage(makeStoryStage(loadPromptFile("story")), {
        transcript: chunk.transcript!,
        roster: campaign.characters.map(({ name, description, playerName }) => ({ name, description, playerName: playerName ?? undefined })),
        location: chunk.analysis!.current_scene.location ?? "",
        previous,
        language: campaign.language ?? session.getLanguage() ?? DEFAULT_CAMPAIGN_LANGUAGE,
        model: deps.getModels!().story!,
        openRouterUser: openRouterUserId(campaign.ownerId),
        previousTranscriptTail: chunkContext.previousTranscriptTail,
      }, scope, ctx, { pool: deps.pool, costCallType: "story", forceRerun: true });
      gctx.settle(result.costUsd ?? null);
      const latest = session.getChunk(chunk.id);
      if (latest?.analysis) session.updateChunk(chunk.id, { analysis: { ...latest.analysis, story: result.output } });
    },
  });
}

/** campaign getCampaign() result -> StyleSelection for resolveStyle(). */
function toStyleSelection(campaignData: { stylePresetId?: string; styleCustomText?: string } | undefined): StyleSelection | undefined {
  if (!campaignData) return undefined;
  return { stylePresetId: campaignData.stylePresetId, styleCustomText: campaignData.styleCustomText };
}

async function markSkipped(deps: ChunkProcessorDeps, session: SessionManager, chunkId: string, detail: string, reason: string = SKIP_REASON) {
  session.updateChunk(chunkId, { status: "DONE", skipReason: reason, completedAt: new Date().toISOString() });
  session.log(`${chunkId} ${reason} (${detail})`);
  session.setStatus("READY");
  fireAndForgetAutoPause(deps, session, chunkId);
}

/** Card 4 (session lifecycle) step 5: auto-pause forgotten recording. */
async function maybeAutoPauseSession(deps: ChunkProcessorDeps, session: SessionManager, chunkId: string): Promise<void> {
  if (!deps.getSessionLifecycleEnabled?.()) return;
  const outcomes = session.getChunkOutcomesSinceAutoPauseBoundary();
  const verdict = shouldAutoPause(outcomes);
  if (!verdict.pause) return;
  const reasonText = verdict.reason === "silent_streak"
    ? "consecutive silent/skipped segments — the game may have paused unnoticed"
    : "consecutive off-topic segments — the game may have wrapped up";
  const paused = await session.autoPauseForgottenRecording(reasonText);
  if (paused) session.log(`Auto-pause triggered by ${chunkId}: ${reasonText}`, "warn");
}

/** Fire-and-forget wrapper around maybeAutoPauseSession. */
function fireAndForgetAutoPause(deps: ChunkProcessorDeps, session: SessionManager, chunkId: string): void {
  void maybeAutoPauseSession(deps, session, chunkId).catch((err) => {
    session.log(`Auto-pause check failed for ${chunkId}: ${err instanceof Error ? err.message : String(err)}`, "warn");
  });
}

function handleFailure(
  session: SessionManager,
  chunkId: string,
  stage: ChunkRecord["status"],
  err: unknown,
) {
  const message = err instanceof Error ? err.message : String(err);
  session.updateChunk(chunkId, { status: "FAILED", error: `${stage}: ${message}` });
  session.log(`${stage} failed for ${chunkId}: ${message}`, "error");
  session.setStatus("READY");
}
