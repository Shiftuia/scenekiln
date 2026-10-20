/**
 * Canonical server-side type definitions. The frontend keeps its own copy of
 * the shapes it consumes in public-src/src/lib/types.ts; that duplication is
 * mechanically enforced by type-contract/contract.ts (compiled by
 * `npm run typecheck` via tsconfig.type-contract.json), so a change to a
 * shared wire contract that misses the frontend copy fails the build instead of
 * waiting to be noticed by hand. Add a new shared name to that file in the
 * same commit.
 */
import type { StoryLog } from "./pipelines/chunk/story.stage.js";

export interface CampaignCharacter {
  playerName?: string;
  id: string;
  name: string;
  /** Personality/role text in any language — seen only by the scene-analysis LLM, never by the image model. */
  description: string;
  /**
   * Canonical English "visual card" (species, sex, build, hair, face, gear,
   * costume colours) sent verbatim to the image model on every generated
   * scene so appearance stays fixed between images. Optional for
   * back-compat; characters without one are named but not described.
   */
  visual?: string;
  /** Auto-visual lifecycle. A session may start only when every roster entry is ready. */
  visualStatus?: "stale" | "generating" | "ready" | "failed";
  /** Latest generation failure, for the session-start recovery panel. */
  visualError?: string;
  /** Monotonically advanced whenever a visual-affecting input changes. */
  visualRevision?: number;
  visualReadyRevision?: number;
  visualErrorAt?: string;
  visualRetryAt?: string;
  /**
   * Short free-text hint identifying where this character is in the
   * campaign reference photo, e.g. "second from left, red cloak" or
   * "in the centre" — ties the NAME to a FACE at any party size (an enum
   * of left/center/right cannot). Purely identifying/locational: no
   * actions, props, furniture, setting, lighting or mood (see the
   * composer's disclaimer, which forbids those from leaking into a
   * generated scene). Empty/absent = not in the photo, or no photo exists.
   */
  photoLocation?: string;
  /**
   * Short generic noun phrase identifying this character without using
   * their (often Cyrillic, always meaningless-to-the-image-model) roster
   * name — e.g. "the stocky dwarf man", "the tall half-elf woman with a
   * longbow". Used by compose-prompt.ts instead of the full visual card
   * once a personal reference image is attached, so the identity binding
   * reads "the dwarf from image 1" rather than repeating the whole card.
   * Optional for back-compat; generated alongside `visual` going forward
   * (see llm/visual-cards.ts) — absent falls back to the full visual card text.
   */
  anchor?: string;
  /**
   * This character's own reference image (a user-uploaded crop/portrait),
   * sent as an extra `input_references` entry ahead of the group photo.
   * Optional.
   */
  referenceCropPath?: string;
  referenceCropUrl?: string;
  /** Immutable images.id selected for scene generation. Legacy rows fall back to referenceCropPath until migration 0037 runs. */
  activeReferenceImageId?: string;
  /** Always "manual" now — every reference image is a user upload. Kept (rather than dropped) so existing campaign.json files with this field still parse. */
  referenceCropSource?: "manual";
  /**
   * Computed at read time only, never persisted (see src/image/reference-style-status.ts):
   * whether this character's ACTIVE reference matches the campaign's currently
   * resolved style. Absent when the caller didn't ask for style enrichment
   * (e.g. internal reads that don't need it) or there's no active reference.
   */
  referenceStyleStatus?: ReferenceStyleStatusKind;
  /** Set only when referenceStyleStatus === "out_of_style" — the style preset id the active reference was actually generated in. */
  referenceStyleGeneratedPresetId?: string;
}

export type ReferenceStyleStatusKind = "no_reference" | "own_photo" | "in_style" | "out_of_style";

export type CharacterReferenceSource = "uploaded" | "crop" | "generated" | "stylized";

export interface CharacterReferenceImage {
  id: string;
  url: string;
  source: CharacterReferenceSource;
  model?: string;
  stylePresetId?: string;
  styleFragmentHash?: string;
  createdAt: string;
  active: boolean;
}

/** Which reference images a generated scene gets: the group photo only (pre-2026-09 behaviour), per-character crops plus the group photo (default), or crops only. */
export type ReferenceMode = "group" | "crops+group" | "crops";

/** Journey map's determined-theme choice (docs/architecture.md Journey section) — deliberately no D&D-specific vocabulary in the type or the UI. */
export const JOURNEY_THEMES = ["neutral", "fantasy", "cyberpunk"] as const;
export type JourneyTheme = (typeof JOURNEY_THEMES)[number];

export const DEFAULT_CAMPAIGN_LANGUAGE = "ru";

export interface Campaign {
  /** Owner of this campaign (and, transitively, its characters/generated images). Self-host: always SELF_HOST_OWNER_ID ("local"). Hosted: the account id. See src/identity/identity.ts. */
  ownerId: string;
  gameMasterName?: string;
  id: string;
  name: string;
  /** BCP-47 hint sent to speech-to-text; it biases recognition but does not prohibit code-switching. */
  language: string;
  createdAt: string;
  updatedAt: string;
  characters: CampaignCharacter[];
  /** Manually uploaded campaign photo passed as a reference to every generated session scene. */
  campaignPhotoPath?: string;
  campaignPhotoUrl?: string;
  /** Downscaled (longest side 1024 px, JPEG) derivative of the campaign photo; this is what is actually sent as the image model's reference input. Optional: absent for photos uploaded before it existed, in which case the original is sent. */
  campaignPhotoReferencePath?: string;
  /** Legacy hand-authored style direction — superseded by stylePresetId/styleCustomText below. Kept only so old campaign.json rows still parse; migrated to the preset fields at read time (see migrateLegacyStylePrompt in image/style-presets.ts) and never written by new code. */
  stylePrompt?: string;
  /** Campaign-level default style preset id (src/image/style-presets.ts). A session's own stylePresetId overrides this. Absent = falls back to the global `cinematic` default. */
  stylePresetId?: string;
  /** Free text for the `custom` preset, campaign level. Ignored unless stylePresetId === "custom". */
  styleCustomText?: string;
  /** Allows non-graphic blood and wounds in generated scene prompts. Optional for back-compat; absent = true. */
  allowBlood?: boolean;
  /** Which references scene images get (see ReferenceMode). Optional: absent = "crops+group". */
  referenceMode?: ReferenceMode;
  /** Journey map visual theme (src/journey/journey.ts UI). Absent = "neutral" — deliberately campaign-setting-driven, not genre-inferred. */
  journeyTheme?: JourneyTheme;
  /**
   * Computed at read time only (see src/image/reference-style-status.ts),
   * never persisted: count of roster characters whose active reference is
   * "out_of_style" against this campaign's currently resolved style. Backs
   * the settings-page "N references not in campaign style" nudge and the
   * pre-recording banner. Absent when the caller didn't
   * ask for style enrichment.
   */
  referencesOutOfStyle?: number;
}

/** App-wide settings editable from the admin panel, persisted to data/settings.json and applied without a server restart. */
export interface GlobalSettings {
  /** Model for the "analyst" call (transcript -> scene state + generate_image decision). Model id for the env-selected LLM provider. */
  analystModel: string;
  /** Model for the "prompt writer" call (scene state -> structured visual fields). Model id for the env-selected LLM provider. */
  promptWriterModel: string;
  /** Deprecated alias of analystModel, kept so older API clients / settings.json keep working. Always mirrors analystModel. */
  openrouterModel: string;
  transcriptionModel: string;
  imageModel: string;
  /** Model for the fact-extraction map/reduce calls (src/facts/extraction.ts). Optional for back-compat with older settings.json; falls back to analystModel. */
  factExtractionModel?: string;
  storyModel?: string;
  testStoryModel?: string;
  /** Model for the whole-graph-context Q&A call (src/facts/ask.ts). Optional for back-compat; falls back to analystModel. */
  graphQaModel?: string;
  /** Vision model for the roster "visual card" generation call (src/llm/visual-cards.ts). Optional for back-compat; falls back to the VISUAL_CARD_MODEL env default. */
  visualCardModel?: string;
  /**
   * Test mode: when true, every model call (see src/settings/model-resolver.ts)
   * uses the corresponding test* field below instead of its production model,
   * so iterating on the app is cheap. Persists across restarts; toggling is
   * rejected server-side while a session is recording/paused (see
   * SessionOperationError in the /api/settings PATCH handler).
   */
  testMode: boolean;
  /** Ken Burns pan/zoom on scene images (docs/ken-burns.md). Default true; OS prefers-reduced-motion always wins toward off regardless of this value — the client enforces that, not the server. */
  imageMotionEnabled?: boolean;
  /** Cheap-model overrides used only while testMode is true. Empty/absent falls back to the production model for that category. */
  testSttModel?: string;
  testAnalystModel?: string;
  testPromptWriterModel?: string;
  testFactExtractionModel?: string;
  testGraphQaModel?: string;
  testImageModel?: string;
  testVisualCardModel?: string;
  /** Length of each recorded audio chunk, in seconds — also the effective pacing between chunk analyses (and thus possible image generations). Only affects sessions started after the change. */
  audioChunkDurationSeconds: number;
  /**
   * Dry-spell threshold for the analyst's generate_image decision: once this
   * many minutes have passed without a new image, a "same location, new
   * moment" picture is warranted if anything visually distinct happened.
   * Optional for back-compat with older settings.json (default 25).
   */
  maxMinutesWithoutImage?: number;
  /**
   * Silent/short-chunk guard: recorded chunks shorter than this many seconds
   * are marked DONE ("skipped: silent/too short") without being transcribed.
   * Optional for back-compat with older settings.json (default 8).
   */
  minChunkSeconds?: number;
  /** F11: read-only, informational — which provider (env-configured, not editable here) backs the scene-analysis/transcription model fields above, so a pasted model id can be sanity-checked against the right provider. Not persisted by SettingsStore; merged in by the caller when returning /api/settings. */
  llmProvider?: string;
  transcriptionProvider?: string;
  /**
   * ChunkContext (ADR 0002, src/pipelines/chunk/context.ts): whether stages
   * get the same-session predecessor chunk's raw transcript tail as extra
   * context. Off by default — see previousTranscriptTailChars's doc comment
   * for the cost/behaviour tradeoff. Optional for back-compat with older
   * settings.json (default false).
   */
  previousTranscriptTailEnabled?: boolean;
  /**
   * Max characters of the predecessor chunk's transcript kept in
   * ChunkContext.previousTranscriptTail when previousTranscriptTailEnabled
   * is true — trimmed to a line/sentence boundary, never mid-word. Optional
   * for back-compat with older settings.json (default 1500).
   */
  previousTranscriptTailChars?: number;
  /** Rollcall quality coverage threshold (0.05 to 1.0, default 0.50). */
  rollcallMinCoverage?: number;
  /** Rollcall quality maximum extra speakers expected in chunk body (0 to 10, default 1). */
  rollcallMaxExtraSpeakers?: number;
  /** Number of consecutive failed rollcall chunks before showing warning banner (1 to 20, default 3). */
  rollcallConsecutiveFailuresBanner?: number;
  /**
   * "At most N faces in frame" cap for generated scene images.
   * Default **false**: every present party member gets their
   * own focal slot and reference image, background only for someone
   * genuinely not in the shot. When true, at most focalCapMax present
   * characters get a face per frame — chosen by the chunk's key action
   * (scene.characters_present[].current_action) and by rotation priority
   * (src/llm/scene-analysis.ts applyFocalRotation), not by roster order.
   */
  focalCapEnabled?: boolean;
  exportIncludeImages?: boolean;
  /** Only applies when focalCapEnabled is true. 2-4, default 2. */
  focalCapMax?: number;
  /**
   * Fact-graph pipeline feature flag (ADR 0003): when false, the
   * graph's extraction run never fires (no provider calls) and the Facts graph panel is hidden
   * with an explanation. Default false (disabled by default since 2026-10-08, see ADR 0003). Independent of knowledgeCardsEnabled — each pipeline has
   * its own run and its own flag, neither depends on the other.
   */
  knowledgeGraphEnabled?: boolean;
  /** Journey route map is disabled by default; it remains available when explicitly enabled. */
  journeyEnabled?: boolean;
  /** One-time Journey disable migration marker; not editable via the settings API. */
  journeyDisabled20261009?: boolean;
  /** Entity-cards pipeline feature flag — same contract as knowledgeGraphEnabled, for the cards run/panel instead. Default true. */
  knowledgeCardsEnabled?: boolean;
  /** Knowledge v2 layer 1: session notes pipeline flag (ADR 0003, K2). Default false. */
  knowledgeNotesEnabled?: boolean;
  /** One-time settings migration marker for ADR 0003: indicates knowledgeGraphEnabled was defaulted to false. */
  graphDisabledAdr0003?: boolean;
}

/** GET /api/edition response — see public-src/src/lib/types.ts's EditionInfo for why this exists as a separate, unauthenticated endpoint from GlobalSettings. */
export interface EditionInfo {
  deploymentMode: "self-host" | "hosted";
  analyticsAvailable: boolean;
  posthogKey: string;
  posthogHost: string;
}

export interface CampaignSummary {
  id: string;
  name: string;
  ownerId: string;
  characterCount: number;
  createdAt: string;
  updatedAt: string;
}

export type SessionStatus =
  | "IDLE"
  | "RECORDING"
  | "PAUSED"
  | "TRANSCRIBING"
  | "ANALYZING"
  | "GENERATING_IMAGE"
  | "READY"
  | "ERROR";

export type ImageGenStatus = "IDLE" | "GENERATING" | "COMPLETE" | "FAILED";

/** One party member's status in the current scene (rich shape since the analyst/prompt-writer split). */
export interface ScenePresence {
  name: string;
  present: boolean;
  /** Current physical form when not the usual body, e.g. "tiger"; "humanoid"/undefined otherwise. */
  form?: string;
  /** e.g. "wounded", "unconscious", "exhausted". */
  condition?: string;
  current_action?: string;
}

export interface SceneState {
  location: string;
  description: string;
  /**
   * Rich per-character presence. Older sessions persisted a plain string[]
   * of names — see normalizeSceneState() in src/llm/scene-state.ts, which
   * every reader of persisted data goes through.
   */
  characters_present: ScenePresence[];
  important_visual_elements: string[];
}

/** Structured output of the prompt-writer call — consumed by src/image/compose-prompt.ts, never sent to the image model verbatim. */
export interface VisualDirection {
  /** Camera/framing: "wide shot, low angle", "close-up over the shoulder"... */
  shot: string;
  environment: string;
  lighting_mood: string;
  characters: {
    name: string;
    action: string;
    /** Pose/expression, one short phrase. */
    pose?: string;
    form?: string;
    /** Frame position: at most two characters per frame get "left"/"right"/"center" (the focal faces, eligible for a reference photo); everyone else is "background". */
    position?: CharacterFramePosition;
  }[];
  focal_element?: string;
}

/** See VisualDirection.characters[].position / CharacterAction.position. */
export type CharacterFramePosition = "left" | "right" | "center" | "background";

/** Why the analyst asked for a picture. `establishing` = new location/setting; `new_moment` = same place, a visually fresh beat (typically after a dry spell); `dramatic_event` = combat start, reveal, transformation. */
export type ImageClass = "establishing" | "new_moment" | "dramatic_event";

export interface SceneAnalysis {
  story?: StoryLog;
  summary: string;
  current_scene: SceneState;
  generate_image: boolean;
  reason: string;
  /** Analyst's classification of the requested image (logging/tuning only): a new location/setting, a fresh moment in the same place after a dry spell, or a dramatic beat. Absent for no-image decisions and pre-v5 analyses. */
  image_class?: ImageClass;
  /**
   * Scene direction rendered from `visual` (shot + environment + lighting +
   * focal element) — this is what the composer's `scene` slot receives and
   * what is carried forward as "previous image description". Empty when no
   * image was requested. Older sessions carry the single-call analyst's
   * free-text prompt here.
   */
  image_prompt: string;
  /** Per-character current action/form for the composer (derived from `visual.characters` when present). Optional (older sessions / repaired responses have none). */
  character_actions?: CharacterAction[];
  /** Raw structured prompt-writer output; absent when generate_image is false or for pre-split sessions. */
  visual?: VisualDirection;
  /**
   * Short (1-2 sentence) storyteller-register caption of what happened in
   * this chunk, in the session's language — rides the same analyst call as
   * a field (see recap-session-recap-decisions.md §1), not a separate LLM
   * request. Only meaningful alongside generate_image=true; the caption is
   * copied onto ChunkRecord.recapCaption by the pipeline once persisted.
   */
  recapCaption?: string;
  /** e.g. "analyst@3,writer@1" — which prompt files produced this analysis (see prompts/). */
  promptVersion?: string;
  /** Model ids actually used (per call), for attributing old outputs. */
  models?: { analyst: string; promptWriter?: string };
  /**
   * Card 4 (session lifecycle) step 5: analyst's judgement on whether this
   * segment was meaningfully about the game. false marks the owning chunk
   * off_topic (excluded from fact extraction and recap, still visible in the
   * session inspector with an "off-topic" label) and forces generate_image
   * false regardless of what the model said. Absent/undefined for pre-v7
   * analyses (treated as true — see AnalystOutputSchema's .default(true)).
   */
  in_game?: boolean;
}

/** What a character is doing/looks like right now — the only per-character input the LLM contributes to an image prompt. */
export interface CharacterAction {
  name: string;
  action?: string;
  /** Current physical form when it is not the character's usual one (e.g. "tiger" for a wild-shaped druid). */
  form?: string;
  /** See VisualDirection.characters[].position. Absent = treated as background (no slot, no reference eligibility). */
  position?: CharacterFramePosition;
}

export interface ChunkRecord {
  id: string;
  index: number;
  audioPath: string;
  transcriptPath?: string;
  status: "PENDING" | "TRANSCRIBING" | "ANALYZING" | "GENERATING_IMAGE" | "DONE" | "FAILED";
  error?: string;
  /** Set (with status DONE) when the silent/short-chunk guard skipped the chunk before analysis — "skipped: silent/too short". Shown where an analysed chunk would show its `reason`. */
  skipReason?: string;
  /** True when the chunk's image step was skipped for lack of account balance (see billing/ledger.ts) — transcript/analysis still ran normally (core app stays free; only images are metered). Distinct from skipReason, which means the whole chunk was skipped pre-transcription. */
  outOfCredits?: boolean;
  /** In-memory transcript text (re-hydrated from transcriptPath when a session is loaded). */
  transcript?: string;
  analysis?: SceneAnalysis;
  /** The exact prompt sent to the image model (style + scene + visual cards + reference instruction), for the session inspector. */
  composedImagePrompt?: string;
  imagePath?: string;
  startedAt: string;
  completedAt?: string;
  /**
   * Short (1-2 sentence) storyteller-register caption of what happened in
   * this chunk, in the session's language — see recap-session-recap-decisions.md
   * §1. Set alongside `analysis` (rides the same analyst call as a
   * `recapCaption` field, not a separate LLM request); absent for chunks
   * with no image, chunks analysed before this feature shipped, or a failed
   * analyst call. `recapCaptionLanguage` records what language it's actually
   * in (mirrors PersistedSession.language at the time it was written, so a
   * caption survives a later language-default change unambiguous).
   */
  recapCaption?: string;
  recapCaptionLanguage?: string;
  recapCaptionGeneratedAt?: string;
  /**
   * Card 4 (session lifecycle) step 5: true when the analyst judged this
   * chunk's segment in_game=false (pure table talk/off-topic). Marks, never
   * deletes — audio and transcript are unaffected; only fact extraction and
   * recap chunk-selection skip it. Shown in the session inspector as a
   * "off-topic" badge.
   */
  offTopic?: boolean;
  /**
   * chunk/speaker-attribution stage output (ADR 0002):
   * which roster character (if any) said each diarized "Speaker N" turn in
   * this chunk. Persisted independently of `analysis` (its own DB column,
   * migration 0044) because the stage runs right after transcription, one
   * step ahead of the analyst call that populates `analysis` — a
   * resumed/retried chunk must not lose an already-computed map. Absent for
   * chunks with no diarized segments (plain transcription providers), a
   * chunk analysed before this feature shipped, or a stage failure (never
   * blocks the rest of the pipeline). Consumers (story/graph/recap, the
   * session inspector) read this instead of re-deriving a speaker map
   * themselves — see docs/architecture.md's speaker-attribution section.
   * Display rule (card §5): a character name is only shown for a `high`-
   * confidence entry; anything else renders as "Player ?".
   */
  speakerAttribution?: {
    speakers: { label: string; character: string | null; confidence: "high" | "medium" | "low" }[];
    strategy: "rollcall-prefix" | "llm-context";
    quality?: "ok" | "degraded" | "failed";
    reasons?: string[];
  };
}

/** Lifecycle of one session's recap generation — see PersistedSession.recap. */
export type RecapStatus = "PENDING" | "GENERATING_SCRIPT" | "GENERATING_AUDIO" | "READY" | "FAILED";

/** One narration beat mapped to the image it narrates — the unit the slideshow times itself against. */
export interface RecapSegment {
  chunkId: string;
  /** Narration text for this segment, in `PersistedSession.language`. */
  text: string;
  /** Set when the chunk that owns this segment has no image (e.g. a merged/bridging segment) — see the >24-image and missing-caption edge cases in the decision doc. */
  imagePath?: string;
  /** This segment's own synthesized audio (object-store key), one TTS call per image. Absent when the text was empty or every retry failed — the player shows this slide silently for `durationMs` instead of failing the whole recap. Absent on legacy recaps generated before the per-segment architecture. */
  audioKey?: string;
  /** Legacy only: offset into the recap's single shared audio file (pre per-segment-audio recaps). Undefined for per-segment recaps — each segment's own clip starts at 0. */
  startMs?: number;
  /** This segment's audio duration: ffprobe-measured for its own clip (per-segment recaps), the silent-fallback length when synthesis failed, or a proportional share of the shared file (legacy recaps). */
  durationMs?: number;
}

/**
 * Per-session recap: narration script + synthesized audio + timing, built
 * from the session's chunks' `recapCaption`s. One recap per session is
 * cached here — regenerating overwrites this record and the audio file it
 * points at (see decisions doc §4: re-requesting a recap must serve the
 * cached one, not re-synthesize). Absent = no recap has been requested for
 * this session yet.
 */
export interface RecapRecord {
  status: RecapStatus;
  /** Full narration script text, in `PersistedSession.language`. Set once GENERATING_SCRIPT completes. */
  script?: string;
  /** Ordered narration beats, one per image (adjacent captions may be merged under the char cap — see decision doc §1). */
  segments?: RecapSegment[];
  /** Legacy only: path under the session's `recap/` dir for the single shared audio file. Absent on per-segment recaps (see RecapSegment.audioKey) — kept so recaps generated before that architecture still play back. */
  audioPath?: string;
  audioMimeType?: string;
  /** Total audio duration once known; sum of segments[].durationMs. */
  durationMs?: number;
  /** Which TTS provider/model/voice actually produced the cached audio (not necessarily the current config default — a fallback may have been used). */
  ttsProvider?: string;
  ttsModel?: string;
  ttsVoice?: string;
  /** Measured cost in USD for this recap's script + speech generation (decision doc §4 tracks this per-session for the free-tier cost promise). */
  costUsd?: number;
  error?: string;
  requestedAt?: string;
  generatedAt?: string;
}

export interface LogEntry {
  time: string;
  message: string;
  level: "info" | "warn" | "error";
}



export interface SessionSummary {
  id: string;
  campaignId: string;
  name?: string;
  createdAt: string;
  updatedAt: string;
  /** Ordinal position among this campaign's sessions by creation order (1-based, oldest=1) — computed at read time (row_number() over created_at), never persisted. A deleted session doesn't renumber the survivors; it's a list position, not a stable id. See SessionList's "Session N" label. */
  sequenceNumber: number;
  /** When recording actually started (game_sessions.recording_started_at) — undefined for a session that never began recording. Falls back to createdAt in the UI. */
  recordingStartedAt?: string;
  /** Total recorded seconds, excluding pauses (game_sessions.recorded_seconds) — feeds the 12h watchdog ceiling and the session list's duration label. */
  recordedSeconds: number;
  chunkCount: number;
  doneCount: number;
  failedCount: number;
  hasImage: boolean;
  imageUrl?: string;
  testMode?: boolean;
  /** Session-level style override (session.style_preset_id) — undefined means "as in campaign". Used for the SessionList override badge. */
  stylePresetId?: string;
  /** Deterministic "previously on…" recap this session left behind when it ended (see session/carryover.ts) — undefined for ACTIVE sessions or ones that ended before any chunk was analysed. Used by the New Session dialog to pre-fill "Where we left off" from the campaign's most recent ended session. */
  carryover?: string;
  /** Whether the session has enough captioned images to offer a Recap button (RECAP_MIN_IMAGES / RECAP_CAPTION_COVERAGE_MIN) — computed at read time, not persisted. */
  recapEligible?: boolean;
  /** Human-facing reason recapEligible is false — undefined when eligible. See eligibility.ts computeRecapEligibility. */
  recapIneligibleReason?: string;
  recapStatus?: RecapStatus;
}

export interface SessionStateSnapshot {
  sessionId?: string;
  campaignId?: string;
  name?: string;
  initialDescription?: string;
  /** Session-level style override (session.style_preset_id) — undefined means "as in campaign" (see resolveStyle() precedence). */
  stylePresetId?: string;
  styleCustomText?: string;
  status: SessionStatus;
  recording: boolean;
  currentChunkElapsedSeconds: number;
  chunkDurationSeconds: number;
  lastProcessedChunkId?: string;
  currentScene?: SceneAnalysis["current_scene"];
  lastSummary?: string;
  imageGenStatus: ImageGenStatus;
  currentImageUrl?: string;
  errors: string[];
  logs: LogEntry[];
  /** F13: ISO timestamp the *current* processing stage (TRANSCRIBING/ANALYZING/GENERATING_IMAGE) started, so the UI can show how long a provider call has been running instead of leaving a stall silent. Undefined while not mid-stage. */
  stageStartedAt?: string;
  /** F13: number of chunks queued behind whatever is currently processing — surfaces backlog instead of leaving a stalled call's downstream impact invisible. */
  queueDepth?: number;
  /** ISO timestamp recording was paused at (status === "PAUSED"); undefined otherwise. Lets the UI show how long the DM has been paused. */
  pausedAt?: string;
  /** True when the active session was created while test mode was on (session.json's own testMode stamp) — lets the UI mark it distinctly even mid-session. */
  testMode?: boolean;
  /**
   * game_sessions.lifecycle when it is something other than the default
   * ACTIVE/ENDED pair the UI otherwise infers from `recording`/`status` —
   * 'DISCONNECTED' (browser heartbeat lost, within the watchdog's grace
   * window) or 'PAUSED' (auto-paused by the watchdog's forgotten-recording
   * rule, distinct from the DM's own manual pause which is reported via
   * `status === "PAUSED"`). Undefined in the common case (ACTIVE/ENDED, or
   * SESSION_LIFECYCLE_ENABLED=false) — existing UI must treat its absence
   * as "nothing unusual", not as an error.
   */
  lifecycle?: "ACTIVE" | "DISCONNECTED" | "PAUSED" | "ENDED";
  chunks: (Pick<ChunkRecord, "id" | "index" | "status" | "error"> & {
    /** Model's stated reason for its generate_image decision on this chunk, when analysis has completed — lets the UI explain a DONE chunk with no new image instead of leaving it visually identical to any other DONE chunk. */
    reason?: string;
    speakerAttribution?: {
      strategy: "rollcall-prefix" | "llm-context";
      quality?: "ok" | "degraded" | "failed";
      reasons?: string[];
    };
  })[];
}
