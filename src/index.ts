import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { config } from "./config.js";
import { validateStartupConfig, StartupConfigError } from "./startup-checks.js";
import { createPool } from "./db/pool.js";
import { runMigrations } from "./db/migrate.js";
import { SessionRegistry, SessionOperationError, updatePersistedSessionMeta, findActiveSession, purgeSessionPermanently } from "./session/session-manager.js";
import { VisualWorkflow } from "./llm/visual-workflow.js";
import { CampaignManager, listAllCampaignsForBootRecovery } from "./campaign/campaign-manager.js";
import { RecordingController } from "./session/recording-controller.js";
import type { ChunkProcessorStaticDeps } from "./session/recording-controller.js";
import { OpenRouterTranscriptionProvider } from "./transcription/openrouter.js";
import { OpenRouterDiarizedTranscriptionProvider } from "./transcription/openrouter-diarized.js";
import { GroqTranscriptionProvider } from "./transcription/groq.js";
import { OpenRouterProvider } from "./llm/openrouter.js";
import { GroqProvider } from "./llm/groq.js";
import { OpenRouterImageProvider } from "./image/openrouter.js";
import { generateCharacterSheet } from "./image/character-sheet-generator.js";
import type { LLMProvider } from "./llm/provider.js";
import type { TranscriptionProvider } from "./transcription/provider.js";
import { createServer, createHealthOnlyApp } from "./server/server.js";
import { SettingsStore } from "./settings/settings-store.js";
import { createOpenRouterVisionCompletion, generateVisualCards } from "./llm/visual-cards.js";
import { recordGenerationCost } from "./costs/cost-recorder.js";
import { CampaignGraphManager } from "./facts/graph-manager.js";
import type { FactNodeType } from "./facts/types.js";
import { EntityCardManager } from "./cards/card-manager.js";
import { buildJourney } from "./journey/journey.js";
import { extractSessionFacts } from "./facts/session-facts.js";
import { extractSessionCardsForSession } from "./cards/session-cards.js";
import { enqueueNotesForEndedSession as enqueueNotesForEndedSessionHook } from "./knowledge/notes/notes-builder.js";
import { askKnowledge } from "./knowledge/qa.js";
import { knowledgeGraphShouldRun, knowledgeCardsShouldRun } from "./settings/knowledge-gates.js";
import { resolveModel } from "./settings/model-resolver.js";
import { openRouterUserId } from "./openrouter/user.js";
import { createIdentityProvider } from "./identity/identity.js";
import { createEdition } from "./identity/edition.js";
import { reconcilePlatformAdmins } from "./identity/platform-admin.js";
import { ConsoleMagicLinkMailer } from "./identity/mailer.js";
import { createObjectStore } from "./storage/create-object-store.js";
import { RollcallManager } from "./rollcall/rollcall-manager.js";
import { DiskObjectStore } from "./storage/disk-object-store.js";
import { BillingLedger } from "./billing/ledger.js";
import { OpenRouterTtsProvider } from "./tts/openrouter.js";
import { FallbackTtsProvider } from "./tts/fallback.js";
import { LlmNarrationScriptSource } from "./recap/script-source.js";
import { RecapStore } from "./recap/recap-store.js";
import { sweepExpiredRecapAudio } from "./recap/retention.js";
import { sweepExpiredTranscripts } from "./session/transcript-retention.js";
import { makeOpenRouterKeyResolver } from "./byok/resolver.js";
import { installShutdownHandlers } from "./server/shutdown.js";
import { createBoss } from "./jobs/boss.js";
import { registerRetentionSweep, sweepExpiredSessionTrash } from "./jobs/retention-sweep-job.js";
import { registerFactsExtract, enqueueFactsExtract } from "./jobs/facts-extract-job.js";
import { registerCardsExtract, enqueueCardsExtract } from "./jobs/cards-extract-job.js";
import { registerRecapGenerate, enqueueRecapGenerate } from "./jobs/recap-generate-job.js";
import { registerVisualCharacter, enqueueVisualCharacter } from "./jobs/visual-character-job.js";
import { registerChunkProcess, enqueueChunkProcess, shouldRegisterChunkProcessHandler, canEnqueueChunkProcess } from "./jobs/chunk-process-job.js";
import { handleLateChunkUpload } from "./session/late-chunk-upload.js";
import { registerSessionWatchdog, runSessionWatchdog } from "./jobs/session-watchdog-job.js";
import { EventBus } from "./events/event-bus.js";
import { type EventMessage, dispatchEventMessage } from "./events/notify.js";
import type { PgBoss } from "pg-boss";
import { runStage } from "./pipelines/core/runner.js";
import { graphAskStage } from "./pipelines/campaign/graph-ask.stage.js";

async function main() {
  validateStartupConfig(config);
  await mkdir(config.campaignsDir, { recursive: true });

  // ADR 0001 §5: identifies this process's own writes on the NOTIFY wire so
  // its EventBus handler can ignore them (it already applied the write
  // locally via emitState()/emit()) — a fresh id per boot is sufficient,
  // this never needs to be stable across restarts.
  const podId = randomUUID();

  // Connects to Postgres and applies any pending migrations idempotently on
  // every boot; campaigns, characters, memberships, and game_sessions/chunks
  // are all Postgres-backed.
  const pool = createPool();
  const applied = await runMigrations(pool, config.migrationsDir);
  if (applied.length > 0) console.log(`[db] applied migrations: ${applied.join(", ")}`);
  else console.log("[db] schema up to date, no migrations applied");

  // Config (DND_HELPER_PLATFORM_ADMIN_EMAILS) is the single source of truth for
  // platform_admin in hosted mode — reconcile on every boot so removing an email
  // from the list actually revokes the role. Self-host never runs this.
  if (config.deploymentMode === "hosted") {
    await reconcilePlatformAdmins(pool, config.platformAdminEmails);
  }

  // Default the editable settings field to whichever provider is active per
  // LLM_PROVIDER/TRANSCRIPTION_PROVIDER — the admin page just shows/edits
  // the model string for the active provider, it doesn't switch providers.
  // Test-mode fields have no env default (task 4: the operator configures their own
  // cheap models from a blank slate); testMode itself defaults off so a
  // fresh install never silently starts in test mode.
  const settings = await SettingsStore.load(pool, config.dataDir, {
    analystModel: config.llmProvider === "groq" ? config.groqLlmModel : config.openrouterModel,
    promptWriterModel: config.llmProvider === "groq" ? config.groqLlmModel : config.promptWriterModel,
    openrouterModel: config.llmProvider === "groq" ? config.groqLlmModel : config.openrouterModel,
    transcriptionModel: config.transcriptionProvider === "groq" ? config.groqTranscriptionModel : config.transcriptionModel,
    imageModel: config.imageModel,
    storyModel: config.storyModel,
    visualCardModel: config.visualCardModel,
    testMode: false,
    imageMotionEnabled: true,
    audioChunkDurationSeconds: config.audioChunkDurationSeconds,
    maxMinutesWithoutImage: config.maxMinutesWithoutImage,
    minChunkSeconds: config.minChunkSeconds,
    previousTranscriptTailEnabled: config.previousTranscriptTailEnabled,
    previousTranscriptTailChars: config.previousTranscriptTailChars,
    rollcallMinCoverage: 0.50,
    rollcallMaxExtraSpeakers: 1,
    rollcallConsecutiveFailuresBanner: 3,
    focalCapEnabled: false,
    exportIncludeImages: false,
    focalCapMax: 2,
    knowledgeGraphEnabled: false,
    journeyEnabled: false,
    journeyDisabled20261009: true,
    knowledgeCardsEnabled: true,
    graphDisabledAdr0003: true,
  }, podId);

  // data/settings.json persists the model id across restarts, so switching
  // TRANSCRIPTION_PROVIDER in .env would otherwise keep sending the old
  // provider's model id (e.g. "whisper-large-v3" to OpenRouter). Groq ids
  // have no vendor prefix, OpenRouter ids always do — use that to detect a
  // stale value and fall back to the env default for the active provider.
  {
    const stored = settings.get().transcriptionModel;
    const looksOpenRouter = stored.includes("/");
    const wantOpenRouter = config.transcriptionProvider !== "groq";
    if (looksOpenRouter !== wantOpenRouter) {
      const fallback = wantOpenRouter ? config.transcriptionModel : config.groqTranscriptionModel;
      console.warn(`[settings] transcriptionModel "${stored}" does not match TRANSCRIPTION_PROVIDER=${config.transcriptionProvider}; using "${fallback}"`);
      await settings.update({ transcriptionModel: fallback });
    }
  }

  const objectStore = createObjectStore(config);
  const rollcall = new RollcallManager(pool, objectStore);
  const sessions = new SessionRegistry(pool, config.campaignsDir, settings.get().audioChunkDurationSeconds, podId, objectStore);
  // ADR 0001 card 6: chunk.process only needs to stay pinned to the pod that
  // received the upload (ROLE=all) when audio/artifacts are DiskObjectStore
  // (S15 local-disk reasoning). Once STORAGE_DRIVER=s3, any ROLE=worker/all
  // pod can read the audio through the object store, so the job can run
  // wherever pg-boss dispatches it.
  const chunkProcessPortable = !(objectStore instanceof DiskObjectStore);
  const billing = new BillingLedger(pool);
  const edition = createEdition(config.deploymentMode, billing);

  // Every per-category getModel below reads live settings on each call, so a
  // testMode flip (or an override edit) applies to the next call with no
  // process restart — see src/settings/model-resolver.ts for the single
  // resolution point every model call site in this list routes through.
  const transcription: TranscriptionProvider =
    config.transcriptionProvider === "groq"
      ? new GroqTranscriptionProvider(config.groqApiKey, () => resolveModel(settings.get(), "stt") ?? settings.get().transcriptionModel)
      : config.transcriptionProvider === "openrouter"
        ? new OpenRouterTranscriptionProvider(config.openrouterApiKey, () => resolveModel(settings.get(), "stt") ?? settings.get().transcriptionModel)
        : new OpenRouterDiarizedTranscriptionProvider(config.openrouterApiKey, () => resolveModel(settings.get(), "stt") ?? settings.get().transcriptionModel, {
            log: (m) => console.log(`[transcription] ${m}`),
          });
  // The provider's own model is the analyst's; the prompt-writer call passes
  // its model per request (see getModels below).
  const llm: LLMProvider =
    config.llmProvider === "groq"
      ? new GroqProvider(config.groqApiKey, () => resolveModel(settings.get(), "analyst") ?? settings.get().analystModel)
      : new OpenRouterProvider(config.openrouterApiKey, () => resolveModel(settings.get(), "analyst") ?? settings.get().analystModel);
  // Image generation always goes through OpenRouter — Groq has no image API.
  // getOpenRouterKey resolves each account's own BYOK key when connected
  // (hosted mode only — self-host's "local" ownerId never has one), else
  // the operator's platform key; resolved fresh per call, never cached.
  const getOpenRouterKey = makeOpenRouterKeyResolver(pool, config.openrouterApiKey);
  const image = new OpenRouterImageProvider(getOpenRouterKey, () => resolveModel(settings.get(), "image") ?? settings.get().imageModel);
  const campaign = new CampaignManager(pool, config.campaignsDir, podId, objectStore);
  const graph = new CampaignGraphManager(pool);
  const cards = new EntityCardManager(pool);

  // ADR 0001 card 3: pg-boss must exist before visuals/recap below so their
  // constructors can capture the enqueue closures; ROLE=worker|all runs the
  // job handlers in this process (ADR §6), ROLE=web only enqueues.
  let boss: PgBoss | undefined;
  if (config.jobsBackend === "pgboss") {
    boss = createBoss();
    await boss.start();
  }

  /** Shared by the inline VisualWorkflow loop and the visual.character job handler (registerVisualCharacter) so both produce identical visual-card output regardless of JOBS_BACKEND. */
  const generateVisual = async (campaignData: Awaited<ReturnType<typeof campaign.getCampaign>>, character: Awaited<ReturnType<typeof campaign.getCampaign>>["characters"][number]) => {
    const cards = await generateVisualCards(createOpenRouterVisionCompletion(config.openrouterApiKey), {
      roster: [{ id: character.id, name: character.name, description: character.description }],
      model: resolveModel(settings.get(), "visualCard") ?? config.visualCardModel,
      openRouterUser: openRouterUserId(campaignData.ownerId),
      onUsage: (info) => {
        // Returned (not fire-and-forget): generateVisualCards awaits this
        // before resolving, so VisualWorkflow's background queue never moves
        // on to the next character before this write actually lands.
        return recordGenerationCost(pool, { campaignId: campaignData.id, callType: "visual_card", model: info.model, costUsd: info.costUsd, succeeded: true }).then(() => undefined);
      },
    });
    return { visual: cards[0]?.visual ?? "", anchor: cards[0]?.anchor };
  };
  const visuals = new VisualWorkflow(
    campaign,
    generateVisual,
    undefined,
    boss ? (campaignId) => enqueueVisualCharacter(boss!, campaignId) : undefined,
  );
  // Recover legacy cards and jobs interrupted by a process restart.
  for (const item of await listAllCampaignsForBootRecovery(pool)) visuals.queue(item.id);

  // Recap: storyteller narration + Ken Burns slideshow (see the recap
  // decision doc). TTS reuses the same OpenRouter key; both configured
  // models (Grok primary, MAI-Voice-2 fallback) were observed returning
  // transient 502s during that doc's research, hence FallbackTtsProvider.
  const recap = config.recapEnabled
    ? new RecapStore(
        pool,
        config.campaignsDir,
        {
          objectStore,
          tts: new FallbackTtsProvider(
            new OpenRouterTtsProvider(config.openrouterApiKey, config.ttsModel),
            new OpenRouterTtsProvider(config.openrouterApiKey, config.ttsFallbackModel),
            config.ttsFallbackVoice,
          ),
          scriptSource: new LlmNarrationScriptSource(llm, config.recapNarrationModel),
          ttsVoice: config.ttsVoice,
          ttsInstructions: config.ttsInstructions,
          ttsResponseFormat: config.ttsResponseFormat,
          maxScriptChars: config.recapMaxScriptChars,
          languageDefault: config.recapLanguageDefault,
          secondsPerImage: config.recapSecondsPerImage,
        },
        { minImages: config.recapMinImages, captionCoverageMin: config.recapCaptionCoverageMin },
        boss ? (campaignId, sessionId) => enqueueRecapGenerate(boss!, { campaignId, sessionId }) : undefined,
        edition.spendGate,
      )
    : undefined;
  if (recap) {
    const recovered = await recap.recoverInterrupted();
    if (recovered) console.warn(`[recap] marked ${recovered} interrupted generation(s) as retryable`);
  }

  // ADR 0001 card 3: chunk-processing/facts/recap/visual-workflow pipelines
  // run as pg-boss jobs (singleton queue policy — only one pod's job
  // actually executes, matching the "N pods sweep N times" line item in ADR
  // §2 S13) once JOBS_BACKEND=pgboss; JOBS_BACKEND=inline (default) keeps
  // today's per-process setInterval/fire-and-forget behaviour unchanged,
  // until the flag flips (ADR §7 step 3). chunk.process migrated in card 3
  // step 3, restricted to ROLE=all only until card 6 (the project decision,
  // 2026-09-25 card comment thread) — see chunk-process-job.ts's doc comment
  // for why: with STORAGE_DRIVER=disk it reads audio/writes artifacts from
  // local disk (ADR §2 S15), so it must stay on the one process that also
  // received the upload. Card 6 lifted the restriction for
  // STORAGE_DRIVER=s3 (chunkProcessPortable below) — any ROLE=worker/all pod
  // can then read the audio through the object store.
  /** Shared by stopSession() and the inline session-watchdog sweep below so a DM-initiated stop and a watchdog-driven ENDED transition enqueue facts extraction identically (boss vs in-process extractSessionFacts). */
  function enqueueFactsForEndedSession(campaignId: string, sessionId: string) {
    if (!knowledgeGraphShouldRun(settings.get())) return;
    campaign.getCampaign(campaignId).then((c) => {
      const roster = c.characters.map((ch) => ch.name);
      const models = { extractor: resolveModel(settings.get(), "factExtraction"), reducer: resolveModel(settings.get(), "factExtraction") };
      if (boss) {
        return enqueueFactsExtract(boss, {
          campaignId, sessionId, roster, language: c.language,
          extractorModel: models.extractor, reducerModel: models.reducer,
        });
      }
      return extractSessionFacts(pool, config.campaignsDir, llm, graph, campaignId, sessionId, models, roster, c.language, edition.spendGate);
    }).catch((err) => console.error(`Fact extraction failed for session ${sessionId}:`, err));
  }

  /** Mirrors enqueueFactsForEndedSession but for the independent entity-cards pipeline — its own flag, its own queue, no shared state with the graph's enqueue. */
  function enqueueCardsForEndedSession(campaignId: string, sessionId: string) {
    if (!knowledgeCardsShouldRun(settings.get())) return;
    campaign.getCampaign(campaignId).then((c) => {
      const model = resolveModel(settings.get(), "factExtraction");
      if (boss) {
        return enqueueCardsExtract(boss, { campaignId, sessionId, language: c.language, model });
      }
      return extractSessionCardsForSession(pool, llm, cards, campaignId, sessionId, model, c.language, edition.spendGate);
    }).catch((err) => console.error(`Card extraction failed for session ${sessionId}:`, err));
  }

  /** Triggers Knowledge v2 layer 1 (session notes, ADR 0003, K2) after a session ends. */
  function enqueueNotesForEndedSession(campaignId: string, sessionId: string) {
    void enqueueNotesForEndedSessionHook(
      {
        getSettings: () => settings.get(),
        pool,
        campaignsDir: config.campaignsDir,
        llm,
        spendGate: edition.spendGate,
      },
      campaignId,
      sessionId,
    );
  }

  if (config.jobsBackend === "inline") {
    // JOBS_BACKEND=inline never calls registerSessionWatchdog() (that's the
    // pgboss cron path) — without this, SESSION_LIFECYCLE_ENABLED's DB-driven
    // DISCONNECTED/PAUSED/ceiling transitions never run at all on the
    // self-host default, leaving a session ACTIVE forever once its process
    // stops updating it (repro: session stayed ACTIVE a day after
    // Stop should have ended it — root cause, not the DM-driven endSession()
    // path, which already worked).
    if (config.sessionLifecycleEnabled) {
      const runWatchdog = () =>
        runSessionWatchdog({
          pool,
          enqueueFacts: async ({ campaignId, sessionId }) => {
            enqueueFactsForEndedSession(campaignId, sessionId);
            enqueueCardsForEndedSession(campaignId, sessionId);
            enqueueNotesForEndedSession(campaignId, sessionId);
          },
        })
          .catch((err) => console.error("[session-watchdog] sweep failed:", err));
      await runWatchdog();
      setInterval(runWatchdog, 60 * 1000).unref();
    }

    if (config.recapAudioRetentionDays > 0) {
      const runSweep = () =>
        sweepExpiredRecapAudio(pool, objectStore, config.recapAudioRetentionDays)
          .then((n) => { if (n > 0) console.log(`[recap-retention] deleted ${n} expired recap audio file(s)`); })
          .catch((err) => console.error("[recap-retention] sweep failed:", err));
      await runSweep();
      setInterval(runSweep, 24 * 60 * 60 * 1000).unref();
    }

    if (config.transcriptRetentionDays > 0) {
      const runTranscriptSweep = () =>
        sweepExpiredTranscripts(pool, objectStore, config.transcriptRetentionDays)
          .then((n) => { if (n > 0) console.log(`[transcript-retention] deleted ${n} expired transcript(s)`); })
          .catch((err) => console.error("[transcript-retention] sweep failed:", err));
      await runTranscriptSweep();
      setInterval(runTranscriptSweep, 24 * 60 * 60 * 1000).unref();
    }

    const runSessionTrashSweep = () =>
      sweepExpiredSessionTrash({ pool, campaignsDir: config.campaignsDir, graph, objectStore, cards })
        .then((n) => { if (n > 0) console.log(`[session-trash-sweep] permanently purged ${n} session(s) past the 30-day trash window`); })
        .catch((err) => console.error("[session-trash-sweep] sweep failed:", err));
    await runSessionTrashSweep();
    setInterval(runSessionTrashSweep, 24 * 60 * 60 * 1000).unref();
  }

  if (boss) {
    if (config.role !== "web") {
      // Card 6: pinned to ROLE=all only when audio/artifacts are stuck on
      // local disk (S15) — an S3-backed store makes the job pod-portable, so
      // ROLE=worker can register it too (chunkProcessPortable above).
      if (shouldRegisterChunkProcessHandler(config.role, chunkProcessPortable)) {
        await registerChunkProcess(boss, {
          pool,
          campaignsDir: config.campaignsDir,
          podId,
          getProcessorDeps: () => ({
            transcription,
            llm,
            image,
            campaign,
            objectStore,
            campaignsDir: config.campaignsDir,
            deleteAudioAfterProcessing: config.deleteAudioAfterProcessing,
            getModels: () => ({ analyst: resolveModel(settings.get(), "analyst"), promptWriter: resolveModel(settings.get(), "promptWriter"), story: resolveModel(settings.get(), "story") ?? config.storyModel }),
            getMaxMinutesWithoutImage: () => settings.get().maxMinutesWithoutImage,
            getMinChunkSeconds: () => settings.get().minChunkSeconds,
            getChunkContextSettings: () => ({ enabled: settings.get().previousTranscriptTailEnabled ?? false, tailChars: settings.get().previousTranscriptTailChars ?? 1500 }),
            getSessionLifecycleEnabled: () => config.sessionLifecycleEnabled,
            getFocalCapSettings: () => ({
              enabled: settings.get().focalCapEnabled ?? false,
              max: settings.get().focalCapMax ?? 2,
            }),
            getImageModelId: () => resolveModel(settings.get(), "image") ?? "",
            pool,
            spendGate: edition.spendGate,
            getGenerationReserveUsd: () => config.generationReserveUsd,
          }),
        });
      }
      await registerRetentionSweep(boss, {
        pool,
        objectStore,
        graph,
        cards,
        campaignsDir: config.campaignsDir,
        recapAudioRetentionDays: config.recapAudioRetentionDays,
        transcriptRetentionDays: config.transcriptRetentionDays,
        billing,
      });
      await registerFactsExtract(boss, { pool, campaignsDir: config.campaignsDir, llm, graph, spendGate: edition.spendGate });
      await registerCardsExtract(boss, { pool, llm, cardManager: cards, spendGate: edition.spendGate });
      if (config.sessionLifecycleEnabled) {
        await registerSessionWatchdog(boss, {
          pool,
          enqueueFacts: async ({ campaignId, sessionId }) => {
            const campaignData = await campaign.getCampaign(campaignId);
            if (knowledgeGraphShouldRun(settings.get())) {
              await enqueueFactsExtract(boss!, {
                campaignId,
                sessionId,
                roster: campaignData.characters.map((character) => character.name),
                language: campaignData.language,
                extractorModel: resolveModel(settings.get(), "factExtraction"),
                reducerModel: resolveModel(settings.get(), "factExtraction"),
              });
            }
            if (knowledgeCardsShouldRun(settings.get())) {
              await enqueueCardsExtract(boss!, {
                campaignId,
                sessionId,
                language: campaignData.language,
                model: resolveModel(settings.get(), "factExtraction"),
              });
            }
          },
        });
      }
      if (recap) await registerRecapGenerate(boss, recap);
      await registerVisualCharacter(boss, campaign, generateVisual);
    }
  }

  // ADR 0001 §5: one dedicated LISTEN connection per process (never role=worker —
  // it has no SSE clients to fan out to, only /health). Dispatches by message
  // type: session.state re-reads and re-emits via SessionRegistry (which also
  // filters to campaigns this pod actually has loaded and the matching
  // sessionId); campaign.visual-state just needs local re-emit, since its own
  // payload has nothing more for a receiving pod to read.
  let eventBus: EventBus | undefined;
  if (config.role !== "worker") {
    eventBus = new EventBus(() => new pg.Client({ connectionString: config.databaseUrl }));
    eventBus.on((message: EventMessage) => {
      dispatchEventMessage(message, podId, {
        onSessionState: (campaignId, sessionId) => sessions.handleRemoteSessionState(campaignId, sessionId),
        onCampaignVisualState: (campaignId) => campaign.emit("visual-state", campaignId),
        onSettingsChanged: () => {
          void settings.refresh().catch((err) => console.error("[settings] refresh after NOTIFY failed:", err));
        },
      });
    });
    await eventBus.start();
  }
  // Belt-and-braces poll (ADR §4.4) alongside the NOTIFY above, in case a
  // settings.changed message is ever missed (e.g. this pod's LISTEN
  // connection was mid-reconnect when it fired).
  setInterval(() => {
    void settings.refresh().catch((err) => console.error("[settings] periodic refresh failed:", err));
  }, 60_000).unref();

  // Recording is driven entirely by the browser's MediaRecorder (see
  // public/control/index.html) POSTing chunks and heartbeats over HTTP —
  // there is no server-side capture process anymore. RecordingController
  // owns the single-active-recording invariant and the sequential
  // transcribe/analyze/image processing queue, scoped to one campaign (see
  // SessionRegistry) — each campaign gets its own controller alongside its
  // own SessionManager, created lazily on first access.
  // Shared between every campaign's controller and the late-chunk path below
  // (a chunk landing against an already-ENDED session doesn't have a
  // controller of its own) so both build an identical ChunkProcessorStaticDeps
  // shape from the same live settings/edition state.
  function buildProcessorDeps(): ChunkProcessorStaticDeps {
    return {
      transcription,
      llm,
      image,
      campaign,
      objectStore,
      campaignsDir: config.campaignsDir,
      deleteAudioAfterProcessing: config.deleteAudioAfterProcessing,
      getModels: () => ({ analyst: resolveModel(settings.get(), "analyst"), promptWriter: resolveModel(settings.get(), "promptWriter"), story: resolveModel(settings.get(), "story") ?? config.storyModel }),
      getMaxMinutesWithoutImage: () => settings.get().maxMinutesWithoutImage,
      getMinChunkSeconds: () => settings.get().minChunkSeconds,
      getChunkContextSettings: () => ({ enabled: settings.get().previousTranscriptTailEnabled ?? false, tailChars: settings.get().previousTranscriptTailChars ?? 1500 }),
      getSessionLifecycleEnabled: () => config.sessionLifecycleEnabled,
      pool,
      spendGate: edition.spendGate,
      getGenerationReserveUsd: () => config.generationReserveUsd,
      rollcall,
      getRollcallQualityThresholds: () => ({
        minCoverage: settings.get().rollcallMinCoverage ?? 0.50,
        maxExtraSpeakers: settings.get().rollcallMaxExtraSpeakers ?? 1,
      }),
      getFocalCapSettings: () => ({
        enabled: settings.get().focalCapEnabled ?? false,
        max: settings.get().focalCapMax ?? 2,
      }),
      getImageModelId: () => resolveModel(settings.get(), "image") ?? "",
    };
  }

  const controllers = new Map<string, RecordingController>();
  function getController(campaignId: string): RecordingController {
    let controller = controllers.get(campaignId);
    if (!controller) {
      controller = new RecordingController({
        getSession: () => sessions.get(campaignId),
        objectStore,
        campaignsDir: config.campaignsDir,
        lifecycleWatchdogOwnsDisconnect: config.sessionLifecycleEnabled,
        // Boss must exist and a handler must exist SOMEWHERE for this to be
        // safe to enqueue: ROLE=all always registers it in this same
        // process; ROLE=web/worker deployments need chunkProcessPortable
        // (S3-backed) so a separate ROLE=worker/all pod can pick the job up
        // — a ROLE=web process on a non-portable (disk) store must keep
        // processing inline, since no other pod could read the audio (see
        // ADR §2 S15 reasoning).
        enqueueChunkProcess: boss && canEnqueueChunkProcess(config.role, chunkProcessPortable)
          ? async (chunkIndex: number) => {
              const dbSessionId = sessions.get(campaignId).dbSessionId;
              if (dbSessionId === undefined) return; // defensive: activeDirs already gated this call on a loaded session
              await enqueueChunkProcess(boss!, { campaignId, sessionDbId: dbSessionId, chunkIndex });
            }
          : undefined,
        getProcessorDeps: buildProcessorDeps,
        onQueueDrained: (session) => {
          const sessionId = session.sessionId;
          if (sessionId && session.lifecycleState === "ENDED") {
            enqueueFactsForEndedSession(campaignId, sessionId);
            enqueueCardsForEndedSession(campaignId, sessionId);
            enqueueNotesForEndedSession(campaignId, sessionId);
            sessions.evictIfIdle(campaignId);
          }
        },
      });
      controllers.set(campaignId, controller);
    }
    return controller;
  }
  /** True if any campaign has an active recording/processing — used by the global testMode lock, which is a server-wide setting. */
  function anyControllerBusy(): boolean {
    for (const controller of controllers.values()) if (controller.busy) return true;
    return false;
  }

  // UX review §B4: a session entity (this function) is allowed to
  // exist before character appearances are ready — a new GM must not be
  // dead-ended here with no visible recovery path. The actual gate is on
  // recording/start below, where a paid image-generation pipeline would
  // otherwise run against characters with no visual card yet.
  async function startSession(campaignId: string, opts: { name?: string; initialDescription?: string; carryoverContext?: string; stylePresetId?: string; styleCustomText?: string }) {
    const controller = getController(campaignId);
    if (controller.busy) throw new Error("Stop recording and wait for processing first");
    await sessions.get(campaignId).startNew(campaignId, settings.get().audioChunkDurationSeconds, { ...opts, testMode: settings.get().testMode, language: config.recapLanguageDefault });
  }

  async function continueSession(campaignId: string, sessionId: string) {
    const controller = getController(campaignId);
    if (controller.busy) throw new Error("Stop recording and wait for processing first");
    await sessions.get(campaignId).continueExisting(campaignId, sessionId);
  }

  /**
   * ADR 0001 §4.1 (S1): a fresh process (post-restart, or a second replica
   * that never handled this campaign) has no in-memory SessionManager state
   * for it yet — every mutating recording endpoint calls this first so the
   * ACTIVE row in Postgres (if any) is loaded before the request touches
   * SessionManager/RecordingController state, instead of that state
   * silently defaulting to "no session" and turning a live heartbeat/chunk
   * upload into a false 409.
   */
  async function ensureSessionLoaded(campaignId: string): Promise<void> {
    const session = sessions.get(campaignId);
    if (session.sessionId !== undefined) {
      // The DB watchdog job (session-watchdog-job.ts) can flip a
      // DISCONNECTED/PAUSED session straight to ENDED without going through
      // this process's own endSession() call — re-check on every mutating
      // request so an already-loaded session's in-memory state (recording,
      // status) doesn't keep believing it's still live after that flip.
      if (config.sessionLifecycleEnabled) await session.syncLifecycleFromDb(() => controllers.get(campaignId)?.stopRecording());
      return;
    }
    const active = await findActiveSession(pool, campaignId);
    if (!active) return;
    // F2 (code review): this is lazy rehydration (a restart, or
    // this pod's first request for a campaign another pod is already
    // recording), not a user-initiated Continue. On JOBS_BACKEND=pgboss a
    // worker elsewhere may be mid-chunk right now — reconciling here would
    // mark it FAILED out from under that worker (F2's race), so this path
    // only reconciles on the inline backend, where whatever was processing
    // this session died with this same process.
    await session.rehydrate(campaignId, active.slug, { reconcile: config.jobsBackend !== "pgboss" });
  }

  async function beginRecording(campaignId: string, sessionId: string) {
    await ensureSessionLoaded(campaignId);
    getController(campaignId).beginRecording(campaignId, sessionId);
  }

  async function pauseRecording(campaignId: string) {
    await ensureSessionLoaded(campaignId);
    getController(campaignId).pauseRecording();
  }

  async function resumeRecording(campaignId: string) {
    await ensureSessionLoaded(campaignId);
    getController(campaignId).resumeRecording();
  }

  async function stopSession(campaignId: string) {
    await ensureSessionLoaded(campaignId);
    const session = sessions.get(campaignId);
    // Capture the session id before stopRecording() runs — a new session can
    // start immediately after this call returns, and by then session.sessionId
    // would point at the new one.
    const sessionId = session.sessionId;
    const controller = getController(campaignId);
    controller.stopRecording();
    // ADR 0001 §4.1: flip the row to ENDED now that recording has actually
    // stopped — must happen after stopRecording() (which persists recording
    // = false via setRecording) so this is the final, not overwritten, word.
    session.endSession("stopped by DM");
    // Fire-and-forget, same pattern as the chunk pipeline: don't block the
    // HTTP response on a multi-call LLM extraction pass (RFC section 5).
    // ADR 0001 card 3: on the pgboss backend this enqueues a `facts.extract`
    // job instead of calling extractSessionFacts in-process — the queue's
    // singleton policy is the cross-replica half of the double-extraction
    // guard; extractSessionFacts's own watermark (see its doc comment)
    // remains the guard against a second run re-processing the same chunks.
    // If controller is still processing in-flight chunks, defer until drainQueue()
    // completes (onQueueDrained) so final chunks are included (PIPE-02).
    if (!controller.busy) {
      if (sessionId) {
        enqueueFactsForEndedSession(campaignId, sessionId);
        enqueueCardsForEndedSession(campaignId, sessionId);
        enqueueNotesForEndedSession(campaignId, sessionId);
      }
      sessions.evictIfIdle(campaignId);
    }
  }

  async function recordingHeartbeat(campaignId: string) {
    await ensureSessionLoaded(campaignId);
    getController(campaignId).heartbeat();
  }

  async function uploadChunk(campaignId: string, sessionId: string, buffer: Buffer, contentType?: string, localId?: string): Promise<{ chunkId: string; sessionId?: string }> {
    await ensureSessionLoaded(campaignId);
    const session = sessions.get(campaignId);
    if (session.activeCampaignId === campaignId && session.sessionId === sessionId) {
      return getController(campaignId).uploadChunk(campaignId, sessionId, buffer, contentType, localId);
    }
    // A tab still holding a superseded session id (another tab/process
    // continued/started a different one) isn't automatically wrong — see
    // findLateChunkSession's doc comment for the accept-vs-410 window logic.
    return handleLateChunkUpload(
      { pool, campaignsDir: config.campaignsDir, podId, objectStore, boss, role: config.role, chunkProcessPortable, getProcessorDeps: buildProcessorDeps },
      campaignId, sessionId, config.lateChunkWindowMinutes, buffer, contentType, localId,
    );
  }

  async function retryChunk(campaignId: string, chunkId: string) {
    await ensureSessionLoaded(campaignId);
    return getController(campaignId).retryChunk(chunkId);
  }

  async function selectCampaign(campaignId: string, accountId?: number) {
    await campaign.setCurrentCampaignId(campaignId, accountId);
  }

  async function updateSessionMeta(campaignId: string, sessionId: string, patch: { name?: string; initialDescription?: string; stylePresetId?: string | null; styleCustomText?: string | null }) {
    const session = sessions.peek(campaignId);
    if (session?.sessionId === sessionId && session?.activeCampaignId === campaignId) {
      if (patch.name !== undefined) session.setName(patch.name);
      if (patch.initialDescription !== undefined) session.setInitialDescription(patch.initialDescription);
      if (patch.stylePresetId !== undefined || patch.styleCustomText !== undefined) session.setStyleSelection(patch);
      return;
    }
    await updatePersistedSessionMeta(pool, campaignId, sessionId, patch);
  }

  // ROLE=worker (ADR §6): no HTTP except /health — skips the full app
  // (routes, rate limits, auth) entirely rather than mounting them and
  // hoping nothing reaches them; ROLE=web/all keep the full server.
  const app = config.role === "worker" ? createHealthOnlyApp(podId) : createServer({
    sessions,
    campaign,
    pool,
    billing,
    campaignsDir: config.campaignsDir,
    objectStore,
    publicDir: config.publicDir,
    rollcall,
    transcription,
    podId,
    spendGate: edition.spendGate,
    identity: createIdentityProvider(config.deploymentMode, pool),
    auth: config.deploymentMode === "hosted" ? { pool, mailer: new ConsoleMagicLinkMailer(), platformAdminEmails: config.platformAdminEmails } : undefined,
    oauth: config.deploymentMode === "hosted" && (config.googleClientId || config.githubClientId)
      ? {
          pool,
          google: config.googleClientId && config.googleClientSecret ? { clientId: config.googleClientId, clientSecret: config.googleClientSecret } : undefined,
          github: config.githubClientId && config.githubClientSecret ? { clientId: config.githubClientId, clientSecret: config.githubClientSecret } : undefined,
          publicBaseUrl: config.publicBaseUrl,
          platformAdminEmails: config.platformAdminEmails,
        }
      : undefined,
    startSession,
    continueSession,
    deleteSession: async (campaignId, sessionId, deletedBy) => {
      const session = sessions.peek(campaignId);
      if (session?.sessionId === sessionId && controllers.get(campaignId)?.busy) {
        throw new SessionOperationError("Stop recording and wait for processing before deleting this session.", 409);
      }
      await sessions.get(campaignId).deleteSession(campaignId, sessionId, deletedBy);
      sessions.evictIfIdle(campaignId);
    },
    restoreSession: async (campaignId, sessionId) => {
      await sessions.get(campaignId).restoreSession(campaignId, sessionId);
      sessions.evictIfIdle(campaignId);
    },
    purgeSessionNow: (campaignId, sessionId) => purgeSessionPermanently(pool, config.campaignsDir, graph, objectStore, campaignId, sessionId),
    previewSessionRemoval: (campaignId, sessionId) => graph.previewSessionRemoval(campaignId, sessionId),
    graph,
    stopSession,
    beginRecording,
    pauseRecording,
    resumeRecording,
    recordingHeartbeat,
    uploadChunk,
    retryChunk,
    updateSessionMeta,
    selectCampaign,
    getSettings: () => ({ ...settings.get(), llmProvider: config.llmProvider, transcriptionProvider: config.transcriptionProvider, paidCallsEnabled: config.paidCallsEnabled, deploymentMode: config.deploymentMode, analyticsAvailable: config.isHosted() && !!config.posthogKey, posthogKey: config.isHosted() ? config.posthogKey : "", posthogHost: config.posthogHost }),
    updateSettings: (patch) => settings.update(patch, anyControllerBusy),
    uploadCampaignPhoto: (campaignId, buffer, contentType) => campaign.setCampaignPhoto(campaignId, buffer, contentType),
    clearCampaignPhoto: (campaignId) => campaign.clearCampaignPhoto(campaignId),
    queueVisualGeneration: visuals.queue,
    retryVisualGeneration: (id) => visuals.retry(id),
    generateCharacterSheet: (campaignId, characterId, usePhoto, ownerId) =>
      generateCharacterSheet({ pool, campaign, image }, { campaignId, characterId, usePhoto, openRouterUser: openRouterUserId(ownerId), ownerId }),
    getCampaignGraph: (campaignId) => graph.load(campaignId),
    getCampaignJourney: (campaignId) => buildJourney(pool, campaignId),
    askCampaignGraph: async (campaignId, question) => {
      const [graphData, campaignData] = await Promise.all([graph.load(campaignId), campaign.getCampaign(campaignId).catch(() => undefined)]);
      const { output: result, costUsd } = await runStage(
        graphAskStage,
        { graph: graphData, question, language: campaignData?.language },
        { campaignId },
        { llm, resolveModel: () => resolveModel(settings.get(), "graphQa"), logger: () => {}, now: () => new Date() },
        // forceRerun: identical questions must always re-ask the graph, never
        // replay a stale answer. forceRecordCost: the pre-Stage behaviour
        // always wrote a graph_qa row even when askGraph's onUsage never
        // fired (model === ""); runStage's default condition doesn't
        // reproduce that, so it's opted back in explicitly (ADR 0002 §3).
        { pool, costCallType: "graph_qa", forceRerun: true, forceRecordCost: true },
      );
      return { answer: result.answer, costUsd: costUsd ?? null };
    },
    createGraphNode: (campaignId, input) => graph.createNode(campaignId, input as { name: string; type: FactNodeType; description: string }),
    updateGraphNode: (campaignId, nodeId, patch, expectedVersion) => graph.updateNode(campaignId, nodeId, patch as { name?: string; description?: string; type?: FactNodeType }, expectedVersion),
    deleteGraphNode: (campaignId, nodeId, cascade) => graph.deleteNode(campaignId, nodeId, { cascade }),
    createGraphEdge: (campaignId, input) => graph.createEdge(campaignId, input),
    updateGraphEdge: (campaignId, edgeId, patch, expectedVersion) => graph.updateEdge(campaignId, edgeId, patch, expectedVersion),
    deleteGraphEdge: (campaignId, edgeId) => graph.deleteEdge(campaignId, edgeId),
    getCampaignCards: (campaignId) => cards.load(campaignId),
    reviewCard: (campaignId, cardId, decision) => cards.review(campaignId, cardId, decision),
    createCard: (campaignId, input) => cards.createCard(campaignId, input as { name: string; type: FactNodeType; description: string }),
    updateCard: (campaignId, cardId, patch) => cards.updateCard(campaignId, cardId, patch as { name?: string; description?: string; type?: FactNodeType }),
    deleteCard: (campaignId, cardId) => cards.deleteCard(campaignId, cardId),
    recap,
    recapThresholds: { minImages: config.recapMinImages, captionCoverageMin: config.recapCaptionCoverageMin },
    askKnowledge: async (campaignId, question, sessionId) => {
      return askKnowledge(pool, llm, campaignId, question, {
        sessionId,
        spendGate: edition.spendGate,
      });
    },
    llm,
  });

  const server = app.listen(config.port, () => {
    console.log(`Scenekiln listening on http://localhost:${config.port}`);
    console.log(`Deployment mode: ${config.deploymentMode}`);
    console.log(
      config.paidCallsEnabled
        ? "Paid provider calls: ENABLED (OpenRouter/Groq requests will spend real money)"
        : "Paid provider calls: DISABLED (PAID_CALLS_ENABLED is not true — generations will fail with no spend; set it once you want real calls)",
    );
    console.log(`Atmosphere: http://localhost:${config.port}/atmosphere`);
  });
  const stopBackground = (boss || eventBus)
    ? async () => {
        if (boss) await boss.stop();
        if (eventBus) await eventBus.stop();
      }
    : undefined;
  installShutdownHandlers(server, pool, stopBackground);

}

main().catch((err) => {
  if (err instanceof StartupConfigError) {
    console.error(`Fatal: ${err.message}`);
  } else {
    console.error("Fatal error starting application:", err);
  }
  process.exit(1);
});
