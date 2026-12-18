import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, "..");

export type TranscriptionProviderName = "groq" | "openrouter" | "openrouter-diarized";
export type DeploymentMode = "self-host" | "hosted";
export type StorageDriver = "disk" | "s3";
export type JobsBackend = "inline" | "pgboss";
export type ProcessRole = "all" | "web" | "worker";

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  return raw.trim().toLowerCase() === "true";
}

function boundedInt(name: string, fallback: number, min: number): number {
  const n = int(name, fallback);
  return n >= min ? n : fallback;
}

function fraction(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw ? Number.parseFloat(raw) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : fallback;
}

function positiveFloat(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw ? Number.parseFloat(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseTrustProxy(raw: string | undefined): boolean | number | string {
  if (raw === undefined || raw === "") return 1;
  if (raw === "true") return true;
  if (raw === "false") return false;
  const num = Number(raw);
  if (Number.isInteger(num) && num >= 0) return num;
  return raw;
}

function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} must be set`);
  return value;
}

export const config = {
  // DND_HELPER_OPENROUTER_API_KEY: dedicated OpenRouter key for this app
  // only (not the global/shared OpenRouter key — do not reuse elsewhere).
  openrouterApiKey: process.env.DND_HELPER_OPENROUTER_API_KEY ?? "",
  groqApiKey: process.env.DND_HELPER_GROQ_API_KEY ?? "",

  // Public URL of this deployment, sent to OpenRouter as the `HTTP-Referer`
  // header so the provider can attribute the app (it is an identification
  // header, not a secret). Override it when you serve Scenekiln from your
  // own domain; the default is the project's own site.
  publicAppUrl: process.env.PUBLIC_APP_URL || "https://scenekiln.com",

  // Global kill switch for every real (billed) provider call — OpenRouter
  // and Groq alike. Default false: a key left configured with nobody
  // actively running a session must not be able to spend anything (see the
  // 2026-09 incident: $6.45 burned over a week with generation_costs empty,
  // no visibility to have caught it). the operator flips this on deliberately per
  // environment; see src/costs/paid-calls-guard.ts for the enforcement point.
  paidCallsEnabled: bool("PAID_CALLS_ENABLED", false),

  // Explicit, defaults to self-host so cloning the repo with zero config
  // (no accounts, no DB, no login) is always the out-of-the-box behaviour.
  // Hosted mode's own auth config (magic-link secrets etc.) is a later card.
  deploymentMode: (process.env.DEPLOYMENT_MODE ?? "self-host") as DeploymentMode,
  /** Always read this, never `config.deploymentMode === "hosted"` inline (task requirement: one checkpoint on the server, mirrored by public-src's own isHosted()). */
  isHosted(): boolean {
    return this.deploymentMode === "hosted";
  },

  // Product analytics (PostHog, EU region), hosted edition only.
  // Empty key = analytics is fully off: the consent question
  // is never shown and posthog-js is never loaded, regardless of any
  // stored per-account opt-in from a prior deployment that had a key.
  posthogKey: process.env.POSTHOG_KEY ?? "",
  posthogHost: process.env.POSTHOG_HOST || "https://eu.i.posthog.com",

  // Hosted-only: comma-separated emails that own the platform_admin role.
  // Config is the single source of truth — see src/identity/platform-admin.ts.
  // Self-host never reads this; its reserved id-1 admin row is unaffected.
  platformAdminEmails: (process.env.DND_HELPER_PLATFORM_ADMIN_EMAILS ?? "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean),

  // Which provider backs each capability. Env-var driven, not a runtime
  // admin setting — this is a personal single-user app, keep it simple.
  // Image generation has no Groq equivalent and always uses OpenRouter,
  // regardless of these two settings.
  llmProvider: (process.env.LLM_PROVIDER ?? "openrouter") as "groq" | "openrouter",
  // "openrouter-diarized" = microsoft/mai-transcribe-2 with speaker labels
  // (the default since 2026-09); "openrouter" = generic pass-through for
  // other OpenRouter STT models; "groq" = whisper, kept for rollback.
  transcriptionProvider: (process.env.TRANSCRIPTION_PROVIDER ?? "openrouter-diarized") as TranscriptionProviderName,

  // OPENROUTER_MODEL is the legacy name for the analyst model (kept as a
  // fallback); ANALYST_MODEL / PROMPT_WRITER_MODEL are the per-call ids.
  openrouterModel: process.env.ANALYST_MODEL ?? process.env.OPENROUTER_MODEL ?? "google/gemini-3.1-flash-lite",
  // The spec asked for google/gemini-3.1-flash, which OpenRouter does not serve
  // (only the -lite variant exists); 3.5-flash is the nearest served model,
  // the same choice VISUAL_CARD_MODEL made.
  promptWriterModel: process.env.PROMPT_WRITER_MODEL ?? "google/gemini-3.5-flash",
  transcriptionModel: process.env.TRANSCRIPTION_MODEL ?? "microsoft/mai-transcribe-2",
  // seedream-5-0-lite (the operator's decision, post-game review, reverting
  // the same day's klein-4b switch): klein drew visibly worse than seedream at
  // the table — "seedream is still the better model, it draws normally; flux
  // is expensive and draws badly" — cost delta ($0.035/image vs klein's
  // $0.021 with 3 references) accepted for the quality gain. klein and
  // flux.2-pro stay in model-capabilities.ts as selectable alternatives.
  imageModel: process.env.IMAGE_MODEL ?? "bytedance-seed/seedream-5-0-lite",
  // Vision-capable model for one-off "visual card" generation from the
  // campaign photo (admin button). Always OpenRouter; not an admin setting.
  visualCardModel: process.env.VISUAL_CARD_MODEL ?? "google/gemini-3.5-flash",

  storyModel: process.env.STORY_MODEL ?? "google/gemini-3.1-flash-lite",
  groqLlmModel: process.env.GROQ_LLM_MODEL ?? "groq/compound",
  groqTranscriptionModel: process.env.GROQ_TRANSCRIPTION_MODEL ?? "whisper-large-v3-turbo",

  port: int("PORT", 9004),

  // DATABASE_URL is deliberately required: a default credential can turn a
  // missing deployment secret into a reachable database.
  databaseUrl: requiredEnvironment("DATABASE_URL"),
  migrationsDir: path.join(ROOT_DIR, "migrations"),

  // Full LLM request/response payloads (system+user prompts, model output —
  // includes transcript text and real player names) are only logged verbatim
  // when this is explicitly enabled; otherwise logging.ts truncates each
  // field to a short preview. Default off: these logs land in docker logs
  // in plaintext and a live session's chunks contain family conversation
  // content, not just debug noise.
  debugLlmLogging: bool("DEBUG_LLM_LOGGING", false),

  // --- Recap (storyteller narration + Ken Burns slideshow) ---
  // TTS goes through the same DND_HELPER_OPENROUTER_API_KEY — no new secret.
  recapEnabled: bool("RECAP_ENABLED", true),
  // Primary: google/gemini-3.8-flash-tts (30 ready voices, natural-language
  // style steering — see src/tts/openrouter.ts). Fallback: the previously
  // primary x-ai/grok-voice-tts-1.0, which already proved reliable enough
  // for this slot. MAI-Voice-2 dropped from the chain — FallbackTtsProvider
  // is two-level (primary + one fallback) and Gemini+Grok cover it; MAI's
  // de-DE voice was never a good fit for Russian text anyway.
  ttsModel: process.env.TTS_MODEL ?? "google/gemini-3.8-flash-tts",
  ttsFallbackModel: process.env.TTS_FALLBACK_MODEL ?? "x-ai/grok-voice-tts-1.0",
  // Gacrux (mellow) is the default storyteller voice; Charon (informative)
  // and Algenib (raspy) are the other Gemini candidates the operator may switch to
  // live via TTS_VOICE — no sampling done here (no paid calls this task).
  ttsVoice: process.env.TTS_VOICE ?? "Gacrux",
  ttsFallbackVoice: process.env.TTS_FALLBACK_VOICE ?? "rex",
  // Storyteller framing: passed as provider.options.xai.instructions for
  // x-ai/ models, or prepended into the TTS input for google/ models (see
  // OpenRouterTtsProvider) — ignored by everything else.
  ttsInstructions: process.env.TTS_INSTRUCTIONS
    ?? "You are a storyteller by the campfire. Speak unhurriedly and warmly, with pauses, as if recalling a story that really happened. Narrate in the language of the session.",
  ttsResponseFormat: process.env.TTS_RESPONSE_FORMAT ?? "mp3",
  recapNarrationModel: process.env.RECAP_NARRATION_MODEL ?? "google/gemini-3.5-flash",
  // Hard cost ceiling (see decision doc §0): caps worst-case TTS spend per recap.
  recapMaxScriptChars: boundedInt("RECAP_MAX_SCRIPT_CHARS", 4000, 100),
  // Card 1: target seconds each image stays on screen (5–10s range per the
  // card; 7s is the midpoint). Bounds each narration segment's text via
  // timing.ts's measured chars/second so the picture doesn't change
  // mid-sentence.
  recapSecondsPerImage: boundedInt("RECAP_SECONDS_PER_IMAGE", 7, 1),
  recapLanguageDefault: process.env.RECAP_LANGUAGE_DEFAULT ?? "ru",
  recapMinImages: boundedInt("RECAP_MIN_IMAGES", 1, 1),
  recapCaptionCoverageMin: fraction("RECAP_CAPTION_COVERAGE_MIN", 0.5),
  // 0 = keep forever (decision doc default). >0 enforced by the daily sweep
  // in index.ts (src/recap/retention.ts) — deletes only the recap audio
  // blob, not the script/transcript/images.
  recapAudioRetentionDays: int("RECAP_AUDIO_RETENTION_DAYS", 0),
  // Israeli Privacy Protection Law minimum (see the operator's privacy notes (not in this repository)/
  // scenekiln-israel-privacy-minimum.md): raw transcripts are the one thing
  // Wendy's review flagged as kept indefinitely with no stated reason. 365
  // days (12 months after the chunk finished transcribing) is the default
  // she recommended; 0 = keep forever, for self-hosters who want that.
  // Enforced by the daily sweep in index.ts (src/session/transcript-retention.ts)
  // — deletes only the transcript text blob, not the scene image or the
  // fact graph already extracted from it.
  transcriptRetentionDays: int("TRANSCRIPT_RETENTION_DAYS", 365),

  audioChunkDurationSeconds: int("AUDIO_CHUNK_DURATION_SECONDS", 600),
  // A chunk uploaded by a tab that's still holding an old (now-superseded)
  // session id — e.g. reconnecting after the operator switched to a new session in
  // another tab — is accepted into that OLD session instead of 409ing,
  // as long as it ended within this many minutes. Older than this (or the
  // session was deleted) gets a 410 instead, which the client treats as
  // terminal (no retry).
  lateChunkWindowMinutes: int("LATE_CHUNK_WINDOW_MINUTES", 15),
  // Dry-spell threshold for the analyst's generate_image decision (seed
  // default for data/settings.json; editable in the admin panel).
  maxMinutesWithoutImage: int("MAX_MINUTES_WITHOUT_IMAGE", 25),
  // Silent/short-chunk guard: chunks shorter than this are not transcribed
  // (seed default for data/settings.json; editable in the admin panel).
  minChunkSeconds: int("MIN_CHUNK_SECONDS", 8),
  // ChunkContext (ADR 0002, src/pipelines/chunk/context.ts): whether stages
  // get the same-session predecessor chunk's raw transcript tail as extra
  // context (seed defaults for data/settings.json; editable in the admin
  // panel). Off by default — $0 by audio, but every analyst/story call
  // grows by roughly this many extra input tokens once enabled.
  previousTranscriptTailEnabled: bool("PREVIOUS_TRANSCRIPT_TAIL_ENABLED", false),
  previousTranscriptTailChars: int("PREVIOUS_TRANSCRIPT_TAIL_CHARS", 1500),
  // Default true: session audio is people's recorded voices (personal data,
  // GDPR-flavoured exposure) and the transcript+analysis+image already carry
  // everything the pipeline needs downstream — see .env.example for how to
  // opt back into keeping the .webm/.mp3 files for debugging.
  deleteAudioAfterProcessing: bool("DELETE_AUDIO_AFTER_PROCESSING", true),


  dataDir: path.join(ROOT_DIR, "data"),
  campaignsDir: path.join(ROOT_DIR, "data", "campaigns"),
  publicDir: path.join(ROOT_DIR, "public"),

  // ObjectStore (see src/storage/). Default "disk": self-host boots with
  // zero external dependencies (no S3/MinIO required) per the data-layer
  // design §4. "s3" serves both Cloudflare R2 (hosted) and a self-host
  // user's own MinIO — same client, see S3ObjectStore's doc comment.
  storageDriver: (process.env.STORAGE_DRIVER ?? "disk") as StorageDriver,
  s3Bucket: process.env.S3_BUCKET ?? "",
  s3Endpoint: process.env.S3_ENDPOINT || undefined,
  s3Region: process.env.S3_REGION || undefined,
  s3AccessKeyId: process.env.S3_ACCESS_KEY_ID ?? "",
  s3SecretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? "",
  s3ForcePathStyle: bool("S3_FORCE_PATH_STYLE", false),
  // ADR 0001 §6: hosted + disk only ever works for a single replica (a
  // second pod can't see the first pod's local files). There is no reliable
  // way to detect "several replicas" from inside a pod, so this flag is the
  // contract — a hosted single-replica trial sets it deliberately.
  allowDiskInHosted: bool("ALLOW_DISK_IN_HOSTED", false),

  // --- Billing ---------------------------------------------------------------
  // Conservative flat reserve taken before a provider call is attempted (audit
  // 3/3 §4 — billing.debit() must gate spend, not just record it after the
  // fact). Deliberately a single flat USD number, by design: not a
  // per-call-type table until recalibrated after real generations show what the
  // per-call-type numbers should be, not hardcoded here ahead of that data.
  generationReserveUsd: positiveFloat("GENERATION_RESERVE_USD", 0.1),
  // MR-05 per-operation reserves (defaults for the operator to confirm), billed to the
  // campaign owner and settled down to the real generation_costs sum. Graph
  // Q&A and character reference are one provider call each and reuse
  // generationReserveUsd. Recap: one narration LLM call (~$0.002 at list
  // price) plus ~7s TTS per image ($0.0016 list, up to 3 attempts + fallback).
  // Fact/card extraction: map call per chunk (~$0.0014 list, up to 4
  // attempts) plus reduce; `chunks + 1` units are reserved.
  recapReserveBaseUsd: positiveFloat("RECAP_RESERVE_BASE_USD", 0.01),
  recapReservePerImageUsd: positiveFloat("RECAP_RESERVE_PER_IMAGE_USD", 0.005),
  extractionReservePerChunkUsd: positiveFloat("EXTRACTION_RESERVE_PER_CHUNK_USD", 0.01),
  knowledgeNotesReserveUsd: positiveFloat("KNOWLEDGE_NOTES_RESERVE_USD", 0.15),
  knowledgeNotesModel: process.env.KNOWLEDGE_NOTES_MODEL || "openai/gpt-6-luna",
  knowledgeNotesFallbackModel: process.env.KNOWLEDGE_NOTES_FALLBACK_MODEL || "anthropic/claude-haiku-5.5",
  knowledgeCoreReserveUsd: positiveFloat("KNOWLEDGE_CORE_RESERVE_USD", 0.05),
  knowledgeCoreModel: process.env.KNOWLEDGE_CORE_MODEL || process.env.KNOWLEDGE_NOTES_MODEL || "openai/gpt-6-luna",
  knowledgeCoreMaxTokens: int("KNOWLEDGE_CORE_MAX_TOKENS", 5000),
  knowledgeEmbedModel: process.env.KNOWLEDGE_EMBED_MODEL || "qwen/qwen3-embedding-8b",
  knowledgeEmbedReserveUsd: positiveFloat("KNOWLEDGE_EMBED_RESERVE_USD", 0.01),
  knowledgeAnswerModel: process.env.KNOWLEDGE_ANSWER_MODEL || "google/gemini-3.1-flash-lite",
  knowledgeAnswerReserveUsd: positiveFloat("KNOWLEDGE_ANSWER_RESERVE_USD", 0.02),

  // --- Rate limits, upload/session caps, spend caps (open-signup hardening) ---
  // All fixed-window, in-memory (single-process app, see server/rate-limit.ts).
  // Express trust proxy setting: trusts 1 hop by default behind reverse proxy (Traefik).
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),

  rateLimitWindowMs: int("RATE_LIMIT_WINDOW_MS", 60_000),
  // Every request, by IP — cheap floor against basic scripted hammering
  // before any per-route/per-account limit applies.
  rateLimitPerIp: int("RATE_LIMIT_PER_IP", 300),
  // Requests to a spend-triggering route (session start/continue, chunk
  // upload/retry, visuals retry, graph ask, character create/edit/reference
  // — see server/spend-routes.ts), per account and per IP. IP-keyed matters
  // even once accounts exist: registration/magic-link and any not-yet-owned
  // request still resolve to *an* owner (self-host's implicit one today),
  // so IP is the only signal that catches one attacker cycling accounts.
  rateLimitSpendPerAccount: int("RATE_LIMIT_SPEND_PER_ACCOUNT", 20),
  rateLimitSpendPerIp: int("RATE_LIMIT_SPEND_PER_IP", 30),
  // Campaign creation: separate, tighter limit (campaigns are cheap to spam
  // and each one seeds a new SessionManager/RecordingController in memory).
  rateLimitCampaignCreatePerAccount: int("RATE_LIMIT_CAMPAIGN_CREATE_PER_ACCOUNT", 5),
  rateLimitCampaignCreatePerIp: int("RATE_LIMIT_CAMPAIGN_CREATE_PER_IP", 10),

  // Password auth (register/login/password-reset): tighter than the floor
  // IP limit above — these are unauthenticated, argon2-hashing, sometimes
  // outbound-HIBP-calling routes, a cheaper target for scripted abuse than
  // the floor limit alone accounts for.
  rateLimitPasswordAuthPerIp: int("RATE_LIMIT_PASSWORD_AUTH_PER_IP", 20),
  rateLimitMagicLinkPerIp: int("RATE_LIMIT_MAGIC_LINK_PER_IP", 10),

  // Max size of one uploaded audio chunk. A real 10-minute browser-recorded
  // chunk runs ~10MB (see platform-architecture doc's measured session:
  // 87MB audio / 15 chunks); 30MB gives real headroom for a longer chunk
  // duration setting or a noisier codec without leaving the old 100MB
  // effectively uncapped.
  maxChunkUploadBytes: int("MAX_CHUNK_UPLOAD_BYTES", 30 * 1024 * 1024),

  // Max size of an uploaded campaign archive (.scenekiln.json.gz).
  // Real campaigns with multiple sessions and generated scene images easily reach
  // ~90-100MB (UX review B3); 512MB gives ample headroom for
  // complete multi-session campaigns while bounding upload size.
  maxCampaignArchiveBytes: int("MAX_CAMPAIGN_ARCHIVE_BYTES", 512 * 1024 * 1024),

  // Campaigns are the unit that spins up a SessionManager/RecordingController
  // in memory (unbounded today — see 2026-09-22 security audit finding #6);
  // capping creations per account bounds that memory growth too.
  maxCampaignsPerAccount: int("MAX_CAMPAIGNS_PER_ACCOUNT", 20),

  // Active (non-IDLE, i.e. started and not yet stopped) sessions an account
  // may have open at once, across all its campaigns — each one holds a live
  // transcription/LLM/image pipeline. Same self-host exemption as
  // maxCampaignsPerAccount (one permanent account, a lifetime-style cap
  // would only ever get in its own way there).
  maxActiveSessionsPerAccount: int("MAX_ACTIVE_SESSIONS_PER_ACCOUNT", 3),

  // Per-account real spend cap, in USD, over a rolling window — computed
  // from generation_costs.provider_cost_micros (the provider's own billed
  // amount), never a guessed credit price. Deliberately not tied to the
  // billing ledger's promo balance, which has no agreed USD-per-generation
  // price yet (see the platform architecture note §5 — markup/pricing
  // is still an open decision, by design: pricing calibration needs real
  // generation data first, not something to invent here).
  spendCapAccountUsd: Number(process.env.SPEND_CAP_ACCOUNT_USD ?? "5"),
  spendCapAccountWindowHours: int("SPEND_CAP_ACCOUNT_WINDOW_HOURS", 24),

  // Global emergency circuit breaker: total real spend across every
  // account, same window mechanism. Trips independent of (and in addition
  // to) any per-account cap, e.g. when an account's cap is itself
  // misconfigured too high, or many accounts each stay under their own cap
  // but the sum is still runaway.
  spendCapGlobalUsd: Number(process.env.SPEND_CAP_GLOBAL_USD ?? "20"),
  spendCapGlobalWindowHours: int("SPEND_CAP_GLOBAL_WINDOW_HOURS", 24),

  // MR-04: in-flight reservation held against both caps for the duration of
  // one spendGuard-gated request (spend-reservation.ts). A single flat
  // estimate, same reasoning as generationReserveUsd above — this gates a
  // whole request (which may make several provider calls, e.g. a chunk's
  // stt+analyst+image), so it defaults to a small multiple of the
  // per-call reserve rather than reusing that number directly.
  spendGuardReserveUsd: positiveFloat("SPEND_GUARD_RESERVE_USD", 0.3),
  // TTL fallback if a process crashes mid-request and never reaches
  // spendGuard's res.on("finish"/"close") release — the sweep in
  // retention-sweep-job.ts also deletes expired rows, this just stops them
  // counting toward the cap immediately rather than waiting for that sweep
  // to run. Generous relative to a normal request so it's never the common
  // release path, only the crash fallback.
  spendGuardReservationTtlSeconds: int("SPEND_GUARD_RESERVATION_TTL_SECONDS", 300),

  // Discord webhook for the global breaker alert (see
  // dev/services/_maintenance/lib/alert.sh for the sibling bash mechanism —
  // this app has no bash dependency, so it posts directly). Unset = no
  // alert sent, only logged to stdout.
  discordAlertWebhookUrl: process.env.DISCORD_ALERT_WEBHOOK_URL ?? "",

  // Hosted-only: OAuth client credentials for Google/GitHub sign-in (see
  // src/identity/oauth-routes.ts). Unset -> that provider's routes are
  // simply not mounted (mirrors ADMIN_TOOLS_ENABLED's "unreachable, not
  // just refusing" posture) so self-host and a hosted deployment that
  // hasn't registered an app yet see no dead sign-in button either.
  googleClientId: process.env.GOOGLE_CLIENT_ID ?? "",
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET ?? "",
  githubClientId: process.env.GITHUB_CLIENT_ID ?? "",
  githubClientSecret: process.env.GITHUB_CLIENT_SECRET ?? "",
  // Base URL this instance is reachable at, used to build the OAuth
  // redirect_uri (must exactly match what's registered with each provider —
  // see the OAuth card's "no open redirects" rule). Falls back to PORT on
  // localhost for local dev; a real hosted deployment must set this.
  publicBaseUrl: process.env.PUBLIC_BASE_URL || `http://localhost:${int("PORT", 9004)}`,

  // --- Admin console (impersonation + destructive fix-it tools) --------------
  // Default OFF (card requirement): self-host never gets the admin console
  // unless the owner explicitly opts in, even though account id 1 is
  // already platform_admin (migrations/0005) and could otherwise reach it
  // immediately. Set to false to not register a single /api/admin/* route
  // at all — a disabled console must be unreachable, not just 403 (see
  // src/server/admin-routes.ts's doc comment).
  adminToolsEnabled: bool("ADMIN_TOOLS_ENABLED", false),

  // --- ADR 0001 card 3: background job queue ---------------------------------
  // "inline" (default) = today's behaviour, each job's own in-process
  // fire-and-forget call/timer. "pgboss" = the same work runs as a pg-boss
  // job (retries, survives a restart, singleton-keyed against double
  // billing across replicas). Flip only after both backends have passed
  // the two-process duplicate-spend test (ADR §7 step 3).
  jobsBackend: (process.env.JOBS_BACKEND ?? "inline") as JobsBackend,
  // ADR 0001 card 5: "memory" (default) = today's per-process WindowCounter/
  // LoginBackoff Maps (limit is N× softer across N replicas). "db" = shared
  // Postgres-backed windows (rate_limit_windows/login_backoff, migration
  // 0032) so the limit/backoff is enforced across every pod. Flip only after
  // the two-process test passes (ADR §7 step 5).
  rateLimitBackend: (process.env.RATE_LIMIT_BACKEND ?? "memory") as "memory" | "db",
  sessionLifecycleEnabled: bool("SESSION_LIFECYCLE_ENABLED", true),
  // ROLE=all (default): HTTP + pg-boss worker in one process — self-host and
  // dev. "web": HTTP + enqueues jobs, never calls boss.work(). "worker":
  // boss.work() + cron, no HTTP except /health (ADR §6).
  role: (process.env.ROLE ?? "all") as ProcessRole,
};
