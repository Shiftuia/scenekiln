/**
 * Frontend copy of the API response shapes this app consumes. Mirrors
 * src/types.ts (the server's canonical definitions) — kept as a separate
 * file because public-src has its own tsconfig/build and does not import
 * server-side TS.
 *
 * Synchronization is no longer a by-hand convention: type-contract/contract.ts
 * asserts every name below against src/types.ts (as an identical contract or a
 * declared projection, each with its intentional omissions documented there)
 * and is compiled by `npm run typecheck` via tsconfig.type-contract.json. A
 * backend field rename, type change or optional/nullability flip that misses
 * this copy fails typecheck. Keep in sync by editing both sides in the same
 * commit, and register new shared names in contract.ts.
 */

export interface CampaignCharacter {
  id: string;
  name: string;
  description: string;
  playerName?: string;
  visual?: string;
  anchor?: string;
  visualStatus?: "stale" | "generating" | "ready" | "failed";
  visualError?: string;
  visualErrorAt?: string;
  visualRetryAt?: string;
  referenceCropPath?: string;
  referenceCropUrl?: string;
  activeReferenceImageId?: string;
  /** Read-time only (see server's reference-style-status.ts) — whether the active reference matches the campaign's currently resolved style. Absent when there's no active reference or the campaign wasn't fetched with enrichment. */
  referenceStyleStatus?: "no_reference" | "own_photo" | "in_style" | "out_of_style";
  /** Set only when referenceStyleStatus === "out_of_style" — the style preset id it was actually generated in. */
  referenceStyleGeneratedPresetId?: string;
}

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

export type ReferenceMode = "group" | "crops+group" | "crops";

export const JOURNEY_THEMES = ["neutral", "fantasy", "cyberpunk"] as const;
export type JourneyTheme = (typeof JOURNEY_THEMES)[number];

export interface Campaign {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  gameMasterName?: string;
  language: string;
  characters: CampaignCharacter[];
  campaignPhotoPath?: string;
  campaignPhotoUrl?: string;
  stylePresetId?: string;
  styleCustomText?: string;
  allowBlood?: boolean;
  referenceMode?: ReferenceMode;
  /** Journey map visual theme. Absent = "neutral". */
  journeyTheme?: JourneyTheme;
  /** Read-time only — count of roster characters whose active reference is out of the campaign's current style (see reference-style-status.ts). */
  referencesOutOfStyle?: number;
}

export interface CampaignSummary {
  id: string;
  name: string;
  characterCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface GlobalSettings {
  analystModel: string;
  promptWriterModel: string;
  openrouterModel: string;
  transcriptionModel: string;
  imageModel: string;
  factExtractionModel?: string;
  storyModel?: string;
  testStoryModel?: string;
  graphQaModel?: string;
  visualCardModel?: string;
  testMode: boolean;
  imageMotionEnabled?: boolean;
  testSttModel?: string;
  testAnalystModel?: string;
  testPromptWriterModel?: string;
  testFactExtractionModel?: string;
  testGraphQaModel?: string;
  testImageModel?: string;
  testVisualCardModel?: string;
  audioChunkDurationSeconds: number;
  maxMinutesWithoutImage?: number;
  minChunkSeconds?: number;
  previousTranscriptTailEnabled?: boolean;
  previousTranscriptTailChars?: number;
  llmProvider?: string;
  transcriptionProvider?: string;
  /** Global paid-calls kill switch (config.PAID_CALLS_ENABLED) — server-reported, not editable from Settings. */
  paidCallsEnabled?: boolean;
  deploymentMode?: "self-host" | "hosted";
  /** Hosted-only: true when POSTHOG_KEY is configured server-side — gates whether the analytics consent question/toggle appears at all. Server-reported, not editable from Settings. */
  analyticsAvailable?: boolean;
  /** PostHog project API key (public by design, not a secret — same as any client-side analytics key). Empty unless analyticsAvailable is true. Server-reported, not editable from Settings. */
  posthogKey?: string;
  /** PostHog ingestion host (config.POSTHOG_HOST, default EU). Server-reported, not editable from Settings. */
  posthogHost?: string;
  rollcallMinCoverage?: number;
  rollcallMaxExtraSpeakers?: number;
  /** Consecutive failed-rollcall chunks before RollcallBlock shows its warning banner (settings-store.ts validates 1-20); undefined falls back to RollcallBlock's own default of 3. */
  rollcallConsecutiveFailuresBanner?: number;
  /** "At most N faces in frame" cap for generated scene images. Default false. */
  focalCapEnabled?: boolean;
  exportIncludeImages?: boolean;
  /** Only applies when focalCapEnabled is true. 2-4, default 2. */
  focalCapMax?: number;
  /** Fact-graph pipeline feature flag (ADR 0003) — when false, the graph run never fires and the Facts panel is hidden. Default false (disabled by default since 2026-10-08, see ADR 0003). */
  knowledgeGraphEnabled?: boolean;
  journeyEnabled?: boolean;
  /** Entity-cards pipeline feature flag — independent of knowledgeGraphEnabled. Default true. */
  knowledgeCardsEnabled?: boolean;
  /** Knowledge v2 layer 1: session notes pipeline flag (ADR 0003, K2). Default false. */
  knowledgeNotesEnabled?: boolean;
  /** One-time settings migration marker for ADR 0003: indicates knowledgeGraphEnabled was defaulted to false. */
  graphDisabledAdr0003?: boolean;
}

/**
 * GET /api/edition response — the only edition/analytics flags a hosted
 * account can read client-side without an operator session. Exists
 * because GET /api/settings is operator-only and 403s for any hosted
 * account (security-route-registry.ts), so App.tsx/SettingsTab cannot
 * learn deploymentMode/analyticsAvailable/posthogKey from useSettings()
 * there — see useEdition.ts.
 */
export interface EditionInfo {
  deploymentMode: "self-host" | "hosted";
  analyticsAvailable: boolean;
  posthogKey: string;
  posthogHost: string;
}

export type SessionStatus = "IDLE" | "RECORDING" | "PAUSED" | "TRANSCRIBING" | "ANALYZING" | "GENERATING_IMAGE" | "READY" | "ERROR";
export type ImageGenStatus = "IDLE" | "GENERATING" | "COMPLETE" | "FAILED";

export interface ScenePresence {
  name: string;
  present: boolean;
  form?: string;
  condition?: string;
  current_action?: string;
}

export interface SceneState {
  location: string;
  description: string;
  characters_present: ScenePresence[];
  important_visual_elements: string[];
}

export interface SceneAnalysis {
  summary: string;
  current_scene: SceneState;
  generate_image: boolean;
  reason: string;
  image_class?: "establishing" | "new_moment" | "dramatic_event";
  image_prompt: string;
  promptVersion?: string;
}

export interface ChunkRecord {
  id: string;
  index: number;
  status: "PENDING" | "TRANSCRIBING" | "ANALYZING" | "GENERATING_IMAGE" | "DONE" | "FAILED";
  error?: string;
  skipReason?: string;
  transcript?: string;
  analysis?: SceneAnalysis;
  composedImagePrompt?: string;
  imagePath?: string;
  startedAt: string;
  completedAt?: string;
}

export interface LogEntry {
  time: string;
  message: string;
  level: "info" | "warn" | "error";
}

export type RecapStatus = "PENDING" | "GENERATING_SCRIPT" | "GENERATING_AUDIO" | "READY" | "FAILED";

export interface RecapSlide {
  imageUrl: string;
  caption: string;
  startMs: number;
  durationMs: number;
  /** This slide's own audio clip (per-segment recaps) or undefined for a legacy shared-audio recap (see RecapManifest.audioUrl) or a permanently-failed segment (shown silently). */
  audioUrl?: string;
}

export interface RecapManifest {
  status: RecapStatus;
  /** Legacy only: a shared whole-recap audio file — set for recaps generated before per-segment audio; the player uses one <audio> element synced to slide.startMs instead of per-slide clips. */
  audioUrl?: string;
  durationMs?: number;
  slides?: RecapSlide[];
  error?: string;
  imageCount?: number;
  estimatedCostUsd?: number;
  paidCallsEnabled?: boolean;
}


export interface SessionSummary {
  id: string;
  campaignId: string;
  name?: string;
  createdAt: string;
  updatedAt: string;
  /** Ordinal position among this campaign's sessions by creation order (1-based, oldest=1) — computed server-side at read time, never a stable id; deleting a session doesn't renumber the survivors. */
  sequenceNumber: number;
  /** When recording actually started — undefined for a session that never began recording. Falls back to createdAt in the UI. */
  recordingStartedAt?: string;
  /** Total recorded seconds, excluding pauses — used for the session list's duration label. */
  recordedSeconds: number;
  chunkCount: number;
  doneCount: number;
  failedCount: number;
  hasImage: boolean;
  imageUrl?: string;
  testMode?: boolean;
  /** Session-level style override (session.style_preset_id) — undefined means "as in campaign". Used for the SessionList override badge. */
  stylePresetId?: string;
  /** Deterministic "previously on…" recap this session left behind when it ended — see src/session/carryover.ts. */
  carryover?: string;
  recapEligible?: boolean;
  recapIneligibleReason?: string;
  recapStatus?: RecapStatus;
}

/** A soft-deleted session within its 30-day trash window — see GET /sessions/trash. */
export interface TrashedSession {
  id: string;
  name?: string;
  deletedAt: string;
  deletedBy?: string;
}

/** Pre-delete confirmation counts (GET /sessions/:id/delete-preview) — see the deletion card's step 4. */
export interface SessionDeletePreview {
  nodesRemoved: number;
  edgesRemoved: number;
  nodesRetained: number;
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
  currentScene?: SceneState;
  lastSummary?: string;
  imageGenStatus: ImageGenStatus;
  currentImageUrl?: string;
  errors: string[];
  logs: LogEntry[];
  stageStartedAt?: string;
  queueDepth?: number;
  pausedAt?: string;
  testMode?: boolean;
  /** game_sessions.lifecycle when it is something other than the ACTIVE/ENDED pair the UI otherwise infers — see src/types.ts's SessionStateSnapshot.lifecycle. Absent = nothing unusual (also true when SESSION_LIFECYCLE_ENABLED=false server-side). */
  lifecycle?: "ACTIVE" | "DISCONNECTED" | "PAUSED" | "ENDED";
  chunks: (Pick<ChunkRecord, "id" | "index" | "status" | "error"> & {
    reason?: string;
    speakerAttribution?: {
      strategy: "rollcall-prefix" | "llm-context";
      quality?: "ok" | "degraded" | "failed";
      reasons?: string[];
    };
  })[];
}

export interface VisualReadinessCharacter {
  name: string;
  status: "stale" | "generating" | "ready" | "failed";
  error?: string;
  errorAt?: string;
  retryAt?: string;
}

export interface VisualReadiness {
  ready: boolean;
  readyCount: number;
  total: number;
  code?: string;
  reasons: { code: string }[];
  characters: VisualReadinessCharacter[];
  failedNames: string[];
  /** Caller's campaign role (membership.ts) — "owner" | "player" | "viewer". Drives the per-character Retry button, mirroring the owner-only /visuals/retry route. */
  myRole?: "owner" | "player" | "viewer";
}

/** Mirrors src/facts/types.ts — the campaign fact graph (task 5). */
export const FACT_NODE_TYPES = ["character", "item", "place", "monster", "event", "faction", "quest"] as const;
export type FactNodeType = (typeof FACT_NODE_TYPES)[number];

export type FactOrigin = "model" | "human_added" | "human_edited";
export type FactConfidence = "high" | "medium" | "low";
export type FactReviewStatus = "unreviewed" | "confirmed" | "rejected";

export interface FactChange {
  action: "baseline" | "created" | "updated" | "deleted" | "restored";
  actor: "model" | "human" | "unknown";
  sessionId?: string;
  occurredAt: string;
}

export type FactCharacterRole = "pc" | "npc";

export interface FactNode {
  id: string;
  type: FactNodeType;
  name: string;
  aliases: string[];
  description: string;
  /** pc|npc for type is "character", set deterministically by the extraction pipeline. Undefined for non-character types. */
  role?: FactCharacterRole;
  /** True for a museum-item/orphaned-event node the extraction pipeline created with zero relations — hidden from the canvas by default. */
  incidental?: boolean;
  firstSeenSessionId: string;
  confidence?: FactConfidence;
  reviewStatus?: FactReviewStatus;
  updatedAt: string;
  origin?: FactOrigin;
  lastChange?: FactChange;
}

export interface FactEdge {
  id: string;
  type: string;
  fromId: string;
  toId: string;
  description: string;
  sessionId: string;
  chunkId?: string;
  /** Whether this is happening now or a recounted past event. Undefined on pre-existing edges (treated as "now"). */
  when?: "now" | "past";
  /** "stated" vs "suspected" (a character's guess). Undefined on pre-existing edges (treated as "stated"). */
  certainty?: "high" | "medium" | "low" | "stated" | "suspected";
  reviewStatus?: FactReviewStatus;
  createdAt: string;
  supersedes?: string;
  origin?: FactOrigin;
  lastChange?: FactChange;
}

export interface CampaignGraph {
  nodes: FactNode[];
  edges: FactEdge[];
}

export interface CardLink {
  cardId: string;
  name: string;
  label: string;
}

export interface EntityCardQuote {
  text: string;
  sessionId: string;
  chunkId?: string;
  timecode?: string | null;
}

/** Mirrors src/cards/types.ts — the entity-cards pipeline. */
export interface EntityCard {
  id: string;
  campaignId: string;
  type: FactNodeType;
  name: string;
  aliases: string[];
  description: string;
  links: CardLink[];
  quotes: EntityCardQuote[];
  firstSeenSessionId: string;
  lastSeenSessionId: string;
  confidence: FactConfidence;
  reviewStatus: FactReviewStatus;
  createdAt: string;
  updatedAt: string;
}

export interface RollcallVerificationProblem {
  kind: "unrecognized" | "extra_voice" | "voices_merged" | "wrong_name" | "unknown_name";
  slotId?: string;
  slotIds?: string[];
  slotName?: string;
  message: string;
  isHint?: boolean;
}

/** Mirrors the GET .../rollcall response shape in src/server/server.ts (ADR 0002). */
export interface RollcallCharacterStatus {
  id: string;
  name: string;
  recorded: boolean;
  isHost?: boolean;
  playerName?: string;
  /** Templated check-in phrase for this slot (src/rollcall/phrase.ts) — server-computed so client and validator always agree on the expected text. */
  phrase: string;
  /** Recorded sample metadata for the manage-samples list (§1) — undefined when nothing's recorded for this slot yet. url is a playable link to the sample (DiskObjectStore: stable /media path; S3: presigned, refetch the status if it expires). */
  sample?: { durationSeconds: number; createdAt: string; deviceLabel?: string | null; url?: string };
}

export interface RollcallStatusResponse {
  status: { recordedCount: number; totalCount: number; complete: boolean };
  characters: RollcallCharacterStatus[];
  /** DB session id (not the slug used elsewhere in the API) — pass verbatim as fromSessionId to .../rollcall/reuse. Null when no other session in the campaign has one recorded yet. */
  previousSessionId: number | null;
  previousSessionDeviceId?: string | null;
  previousSessionDeviceLabel?: string | null;
  deviceId?: string | null;
  deviceLabel?: string | null;
  verified?: "ok" | "partial" | "unverified" | "failed";
  verificationProblems?: RollcallVerificationProblem[];
}

/** Mirrors src/journey/journey.ts. */
export const JOURNEY_EVENT_KINDS = ["fight", "danger", "meeting", "discovery", "other"] as const;
export type JourneyEventKind = (typeof JOURNEY_EVENT_KINDS)[number];

export interface JourneyStop {
  id: string;
  name: string;
  imageUrl?: string;
  summary?: string;
  firstVisitAt: string;
  lastVisitAt: string;
  visitCount: number;
}

export interface JourneyLeg {
  id: string;
  fromStopId: string;
  toStopId: string;
  eventKind: JourneyEventKind;
  summary?: string;
  chunkCount: number;
  occurredAt: string;
}

export interface JourneySessionMark {
  sessionId: string;
  name?: string;
  occurredAt: string;
}

export interface Journey {
  stops: JourneyStop[];
  legs: JourneyLeg[];
  sessionMarks: JourneySessionMark[];
  current?: string;
}

// --- Knowledge Layer v2 (ADR 0003, K5) ---------------------------------------

export interface KnowledgeQaCitation {
  kind: "record" | "passage";
  id: string;
  sessionId: number;
  chunkIndex: number | null;
}

export interface KnowledgeQaResult {
  answer: string;
  citations: KnowledgeQaCitation[];
  confidence: "high" | "medium" | "low";
  costUsd?: number | null;
}

export interface KnowledgeEntitySource {
  id: string;
  sessionId: number;
  text: string;
  quotes?: Array<{ chunk?: number; text?: string }>;
}

export interface KnowledgeCoreEntity {
  id: string;
  campaign_id: string;
  kind: string;
  role?: "pc" | "npc" | string | null;
  canonical_name: string;
  aliases: string[];
  summary: string;
  current_status: string;
  first_session_id: number | null;
  last_session_id: number | null;
  sessions_count: number;
  mention_count: number;
  pinned: boolean;
  locked_fields: string[];
  sources?: KnowledgeEntitySource[];
}

export interface KnowledgeCoreThread {
  id: string;
  campaign_id: string;
  kind: string;
  title: string;
  summary: string;
  status: "open" | "progressed" | "closed" | string;
  opened_session_id: number | null;
  last_session_id: number | null;
  closed_session_id: number | null;
  pinned: boolean;
  locked_fields: string[];
}

export interface KnowledgeSessionNote {
  sessionId: number;
  sessionSlug: string;
  sessionName: string;
  notesId: string | null;
  status: "pending" | "running" | "done" | "failed" | "skipped_insufficient_balance" | string;
  costMicros: number;
  costUsd: number;
  metrics: {
    quotes_total?: number;
    quotes_verified?: number;
    quotes_dropped?: number;
    tokens?: number;
    durationMs?: number;
    [key: string]: unknown;
  };
  error?: string | null;
  model: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface KnowledgeCitationFragment {
  id: string;
  kind: "record" | "passage";
  sessionId: number;
  chunkIndex: number | null;
  text: string;
}
