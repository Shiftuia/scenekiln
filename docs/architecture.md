# Architecture & developer notes

For "how do I run this and play a session", see [README.md](../README.md).
This file is for anyone changing the code: layout, the generation pipeline,
data model, config reference, and dev/test workflows.

## Layout

```text
src/
  server/            single Express app
  campaign/          campaign-manager, sessions, chunks (atmosphere)
  llm/ transcription/ image/ openrouter/   model calls
  billing/           append-only credit ledger (self-host: unused; hosted: metered)
  identity/          self-host vs. hosted owner resolution (see "Deployment modes")
  storage/           ObjectStore abstraction (disk | s3)
  pipeline/           chunk orchestrator + pre-flight guards (see below)
  pipelines/          stage framework: core/ + chunk/ campaign/ session/
  settings/ config.ts types.ts
public-src/          Vite+React+TS+Tailwind source for the /app UI
public/
  app/               built output of public-src/ (Vite build), served at /app
  control/           legacy static page, redirected from /atmosphere
  tv/                TV display, served at /campaign/:campaignId/session/:sessionId/tv
data/
  campaigns/          campaign/session data: audio, transcripts, images (Postgres holds the metadata)
  postgres/           Postgres data directory (bind-mounted, docker-compose only)
migrations/          numbered SQL migrations, applied idempotently on every boot (src/db/migrate.ts)
```

`/` is a minimal landing page linking to `/app`. `/atmosphere` and `/graph`
are legacy bare routes that 302 into the corresponding `/app`
tab so old bookmarks keep working; their static assets stay mounted too.

## Data model

Campaigns, characters, memberships, game sessions, chunks, and the fact
graph all live in Postgres (`migrations/`); only binary blobs (campaign
photo, per-character reference crops, chunk audio/transcript/image bytes)
go through the `ObjectStore` abstraction (`src/storage/`, `STORAGE_DRIVER=disk|s3`,
default `disk` — self-host needs no S3/MinIO). `data/campaigns/<id>/` on
disk is the disk driver's storage root; `docker compose down -v` or deleting
that directory loses campaign media, not the campaigns/sessions themselves
(those are in the `postgres` volume).

```text
data/campaigns/<campaign-id>/
├── campaign-photo.png             # uploaded party reference photo
├── campaign-photo.reference.jpg   # ≤1024 px JPEG derivative sent to the image model
├── refs/<characterId>.jpg         # optional per-character reference images
└── sessions/<session-id>/
    ├── audio/                     chunk-001.webm, chunk-002.webm, ...  (deleted after transcription by default)
    ├── transcripts/                chunk-001.txt, chunk-001.segments.json, ...
    └── images/                     chunk-001.png, ...
```

### Active-recording state survives a restart (ADR 0001)

`game_sessions.lifecycle` (`ACTIVE`/`ENDED`), `recording`, `paused_at`,
`last_heartbeat_at`, `ended_at`/`end_reason` (migration `0027`) are the
source of truth for "is a session currently being recorded", not the
`SessionManager`/`RecordingController` process memory that used to be the
only place this lived. `startNew`/`continueExisting` both flip the row to
`ACTIVE`; every mutating recording endpoint (`beginRecording`,
`pauseRecording`, `resumeRecording`, the heartbeat, chunk upload, stop)
first calls `ensureSessionLoaded` (`src/index.ts`), which rehydrates a fresh
process's `SessionManager` from whatever row is `ACTIVE` for the campaign
before touching in-memory state — so a container restart or a second
replica that never handled this campaign picks the recording back up
instead of silently treating it as never started. A partial unique index,
`game_sessions_one_live_per_campaign`, enforces "one active recording per
campaign" in Postgres (`23505` -> 409), not only via the in-process
`RecordingController.busy` check.

## Deployment modes

`DEPLOYMENT_MODE` (`self-host` default | `hosted`) selects an `Edition`
(`src/identity/edition.ts`, `SelfHostEdition` | `HostedEdition`) once at
startup — the single seam every self-host-vs-hosted behavioural difference
routes through. Code that checks deployment mode uses `config.isHosted()` or takes the
relevant `Edition` port instead of raw environment inspection. Rule of thumb for a new port: only when
the code paths actually diverge in *behaviour* (not just a config default),
per Edition's own doc comment — a one-off `if (isHosted())`
check for something that's really just a startup-time default belongs in
`config.ts`, not a new port.

Two ports exist today:

- **`IdentityProvider`** (`createIdentityProvider`) resolves every
  request's owner. Self-host has no accounts, no login, one implicit owner
  (`SELF_HOST_OWNER_ID = "local"`). Hosted mode resolves authenticated account
  sessions and tokens (`HostedIdentityProvider` via session cookies or bearer tokens).
- **`SpendGate`** (`Edition.spendGate`, `src/identity/edition.ts`) gates one
  paid-provider-call attempt in `src/pipeline/chunk-processor.ts`
  (`openSpendGate`). Self-host has no dollar balance — it runs on the
  owner's own OpenRouter key — so `SelfHostSpendGate` always allows the
  call and settle is a no-op; per-call cost is still recorded via
  `generation_costs` regardless (`src/costs/cost-recorder.ts`).
  `HostedSpendGate` delegates to the billing ledger's reserve/settle
  (promo balance, per-account debit/credit, audit trail), unchanged from
  before this seam existed. Fixes a live-site bug (2026-09-25): self-host
  at `account_balance = $0` with `PAID_CALLS_ENABLED=true` was reserving
  against the hosted ledger unconditionally and silently skipping every
  stt/analysis/image call forever.

The billing ledger (`src/billing/ledger.ts`) itself still exists
independent of Edition — it backs `HostedSpendGate`, the `/api/billing/*`
routes, and the admin console's promo/adjustment tools, none of which are
reachable in self-host (`adminToolsEnabled` defaults off; `/api/billing/*`
returns 404 without `deps.billing` configured, which self-host still
constructs today but never gates on).

Other self-host-vs-hosted differences (per-account spend cap enforcement in
`spendGuard`/`src/costs/spend-guard.ts`, `maxCampaignsPerAccount`/
`maxActiveSessionsPerAccount`, `secureCookieAttribute`'s cookie flag,
OAuth/password routes only mounting in hosted mode, the admin balance UI)
stay as direct `config.deploymentMode` checks in `src/index.ts`/
`src/server/server.ts`/`src/identity/session.ts` — each is a single
conditional, not a divergent code path, so a port would just be
indirection around one `if`.

Orthogonal to `DEPLOYMENT_MODE` is `ROLE` (how many processes, what each one
does — `all`/`web`/`worker`) and the storage/jobs/rate-limit backend flags
that make running more than one pod safe. See
[`docs/deployment-modes.md`](./deployment-modes.md) for that axis and the
multipod chaos e2e that verifies it (ADR 0001 §6-8).

## How generation works

What actually runs (defaults in `.env.example` and `data/settings.example.json`
agree with this; `data/settings.json` on the host overrides the model ids):

```text
browser MediaRecorder  ──chunk (default 10 min)──▶  POST /api/campaigns/:id/sessions/:id/chunks
        │
        ▼
ffmpeg → mono 16 kHz mp3
        │
        ▼
STT  microsoft/mai-transcribe-2 via OpenRouter (TRANSCRIPTION_PROVIDER=openrouter-diarized)
        │   one line per turn: "[mm:ss] Speaker N: ..."  →  transcripts/chunk-NNN.txt (+ .segments.json)
        ▼
Call A  ANALYST   prompts/analyst.md      analystModel      (google/gemini-3.1-flash-lite, temp 0.2)
        │   in : roster, previous scene state, previous image description, IMAGE PACING, transcript
        │   out: summary, current_scene, generate_image, reason, image_class
        │
        ├── generate_image=false ──▶ chunk DONE, TV unchanged (reason shown in the chunk list)
        ▼
Call B  PROMPT WRITER  prompts/prompt-writer.md  promptWriterModel  (google/gemini-3.5-flash, temp 0.5)
        │   in : current_scene + present characters + style hint   (never the transcript)
        │   out: shot, environment, lighting_mood, characters[{action,pose,form}], focal_element
        ▼
COMPOSER  src/image/compose-prompt.ts   (code, no model)
        │   stylePrompt + "Scene: …" + one visual card per present character + reference-photo instruction
        ▼
PREVENTIVE SANITIZE  src/image/prompt-sanitizer.ts   (regex; replaced terms logged as a warning)
        ▼
IMAGE  bytedance-seed/seedream-5-0-lite via OpenRouter Images API  (imageModel; 16:9; campaign photo as input_reference)
        │   HTTP 400 "flagged/blocked" → stricter sanitize tier → ONE retry → otherwise chunk FAILED
        ▼
images/chunk-NNN.jpg  →  TV page
```

### `src/pipeline/` vs `src/pipelines/` — which one is it?

Two directories differ by one letter and mean different things. Nothing was
renamed; this section exists so you don't have to infer it from the import
graph.

| | `src/pipeline/` (singular) | `src/pipelines/` (plural) |
|---|---|---|
| What it is | The per-chunk orchestrator | The stage framework every LLM-backed step plugs into |
| Files today | `chunk-processor.ts`, `chunk-guard.ts` (+ their tests) | `core/` (stage contract, context, `runStage`, results), `chunk/`, `campaign/`, `session/` |
| Responsibility | Decides *what happens and in what order*: reads the uploaded chunk, opens/settles the spend gate, calls the stages, records image + generation costs, resumes after a failure | Defines *how a step is shaped and invoked*: typed `Stage<I, O>`, `id`+`version`, replay cache, cost/logging written by the runner alone |
| Depends on | `../pipelines/…` stages, providers, storage, spend gate | Providers + context only; never calls back into `src/pipeline/` |
| Documented in | "Recording (browser-based)" below, "SpendGate" above | "Pipeline stage framework" below + [ADR 0002](./adr/0002-pipeline-stage-framework.md) |

`src/pipeline/chunk-processor.ts:33-42` imports its stages from `../pipelines/…` —
that direction is the whole answer to "which is the framework".

**Where new code goes.** A new LLM-backed step, or a change to an existing
one, is a new/changed `Stage` under `src/pipelines/<chunk|session|campaign>/`,
invoked through `runStage()` — never a direct provider call from the
orchestrator. Sequencing, spend gating, persistence of chunk-level results,
resume-after-failure, and the pre-transcode silence/duration checks belong in
`src/pipeline/` (`chunk-processor.ts` / `chunk-guard.ts`). If you find yourself
adding a `fetch` to the image provider from outside a stage, the step belongs
in `src/pipelines/` instead.

### Pipeline stage framework (`src/pipelines/`)

See `docs/adr/0002-pipeline-stage-framework.md` for the full rationale and what's wired
vs. typed-but-not-yet-wired. Short version: every LLM-backed step across the three
pipelines below is (or will be) a `Stage<I, O>` — typed input/output, an `id`+`version`
pair that doubles as a cache/replay key, and no side effects of its own. One function,
`runStage()` (`src/pipelines/core/runner.ts`), is the only place that calls a stage,
writes `stage_results` (raw input/output for replay/inspection) and `generation_costs`
(cost — unchanged table), and replays a saved result for the exact same
`(campaign/session/chunk scope, pipeline, stage, stage_version, input_hash)` instead of
re-calling a model, unless told to force a rerun.

```mermaid
flowchart LR
  subgraph chunk pipeline (audio → image)
    transcribe[transcribe.stage.ts] --> scene[scene.stage.ts] --> prompt[prompt.stage.ts] --> image[image.stage.ts]
    scene --> story[story.stage.ts — transcript + roster; not on image path]
  end
  subgraph session pipeline (facts extraction)
    factsextract[src/facts/extraction.ts — map / reduce / merge]
  end
  subgraph campaign pipeline
    graphask[graph-ask.stage.ts]
  end
  runner[[runStage — src/pipelines/core/runner.ts]]
  transcribe -.-> runner
  scene -.-> runner
  prompt -.-> runner
  image -.-> runner
  story -.-> runner
  graphask -.-> runner
  runner --> stage_results[(stage_results — input/output replay)]
  runner --> generation_costs[(generation_costs — cost, unchanged)]
```

The chunk runner is wired for transcribe/scene/prompt/image; story runs as a separate
LLM stage after scene, concurrently with image generation, and its failure does not
change image status. It persists under `chunks.analysis.story` with high/medium/low
confidence, feeds session facts extraction, carryover, and recap when available. Older chunks fall
back to analyst summaries. `npm run facts:eval -- --campaign <id> [--golden <path>]`
compares the graph to a reviewed golden JSON offline (no provider calls).

### ChunkContext — same-session predecessor context (`src/pipelines/chunk/context.ts`)

One source of truth for "what did the previous chunk say/decide", built once per
chunk (`buildChunkContext(session, chunk.index, settings)`) and read by the
scene/story stages instead of each stage re-deriving it from the session or DB:

- `previousTranscriptTail` — the last `previousTranscriptTailChars` characters
  (default 1500) of the predecessor chunk's transcript, backed off to the nearest
  line/sentence boundary so it never starts mid-word. Off by default
  (`previousTranscriptTailEnabled`, admin panel **Models & recording**) — $0 by
  audio, but every analyst/story call grows by roughly this many extra input
  tokens once enabled. Rendered into the analyst/story user prompts as a labelled
  `PREVIOUS CHUNK TAIL (context only — do not extract facts or describe the scene
  from it)` block (`renderPreviousChunkTailBlock`, `src/llm/scene-analysis.ts`) —
  the prompt-writer, image, and fact-extraction stages never see it.
- `previousStory` — the predecessor chunk's own `StoryLog`, sourced from here
  rather than the story stage's caller re-reading `session.getChunk()` itself.

Empty (both fields undefined) for the first chunk of a session, an unknown chunk
id, or a predecessor that hasn't finished transcribing/analysing yet — the running
chunk always proceeds with whatever is actually on record, never blocks waiting
for one.

### `chunk/speaker-attribution` — mapping "Speaker N" to a roster member (ADR 0002)

**Why:** the transcription provider (`microsoft/mai-transcribe-2`) diarizes each
chunk independently — "Speaker 0/1/2" indices restart at 0 on every call and
never correspond to the same real person across chunks. Left alone this makes
every downstream consumer (story, the fact graph, recaps, the session
inspector) either guess from context or show a meaningless "Speaker N" label.
`chunk/speaker-attribution` is the one place that resolves a chunk's diarized
labels to roster characters; every consumer reads its output off
`chunk.speakerAttribution` (or `stage_results`) instead of re-deriving a
mapping itself.

**Two strategies behind one `Stage<SpeakerAttributionInput, SpeakerAttributionOutput>`**
(`src/pipelines/chunk/speaker-attribution.stage.ts`), chosen per chunk by
whether a complete voice check-in ("rollcall") is on record for the session —
adding a future strategy (e.g. a provider with its own enrolled-voice
matching) means adding another branch here, never touching a consumer:

- **`rollcall-prefix`** (a rollcall was recorded and every roster character
  has a sample): before the transcription call, `mixRollcallPrefix()`
  (`src/rollcall/audio-mix.ts`) ffmpeg-concatenates every character's own
  short self-introduction sample onto the front of the chunk's real audio,
  with a brief silence gap between clips, and transcodes the result to the
  same mono 16 kHz format `transcode.ts` already targets. The ASR model then
  diarizes the whole thing as one file and assigns each self-intro its own
  stable "Speaker N". After transcription, `trimPrefixSegments()`
  (`src/rollcall/trim-segments.ts`) cuts the prefix's own segments back out
  by timecode (shifting every real segment's start/end back by the prefix
  duration so the persisted transcript reads as if the rollcall never
  happened — a segment straddling the boundary is kept, clamped to 0, so no
  real spoken word at the handoff moment is ever lost) and derives the
  `Speaker N → character` map from the prefix segments' own self-intro text
  (a plain substring match against each character's name/player name — no
  model call, so this path costs nothing beyond the STT time added by the
  longer audio). `chunk/speaker-attribution` then just passes that map
  through as its output.
- **`llm-context`** (no rollcall, or an incomplete one): an LLM reads the
  chunk's transcript against the campaign roster and matches "Speaker N" to a
  character by meaning (who addresses whom, who refers to themselves) —
  explicitly instructed "not sure → null" rather than ever inventing a match.

```mermaid
flowchart LR
  rollcall{rollcall complete\nfor this session?}
  rollcall -- yes --> mix[mixRollcallPrefix — ffmpeg concat] --> stt1[transcribe.stage.ts]
  rollcall -- no --> stt2[transcribe.stage.ts]
  stt1 --> trim[trimPrefixSegments — cut prefix out by timecode] --> attribution
  stt2 --> attribution[chunk/speaker-attribution.stage.ts]
  trim -.rollcallSpeakerMap.-> attribution
  attribution -->|rollcall-prefix: pass-through, no model call| out[(chunk.speakerAttribution)]
  attribution -->|llm-context: one LLM call| out
  out --> story[story stage] & graph[fact graph] & recap[recap] & inspector[session inspector]
```

**Output shape** (`speakers: [{ label, character, confidence }]`, plus which
`strategy` produced it), persisted through the normal `runStage()`/
`stage_results` machinery like every other stage (own `id`/`version` for the
cache/replay key) — but also written to its own `chunks.speaker_attribution`
JSONB column (migration 0044) rather than folded into `chunks.analysis`,
because it runs one step earlier than the analyst call that populates
`analysis` and a resumed/retried chunk must not lose an already-computed map
(in particular the rollcall-prefix strategy's map, which can only be
recomputed from the rollcall's own prefix audio — already discarded by trim
time). Runs for every chunk with diarized segments regardless of strategy,
and never blocks the rest of the pipeline on failure (logged as a warning,
matching the card's "works without a rollcall" requirement).

**Per-chunk rollcall quality check** (`src/rollcall/chunk-quality.ts`, §1): before `trimPrefixSegments()` hands the speaker map to
`chunk/speaker-attribution`, `checkChunkRollcallQuality()` validates it
code-only (no model call, synchronous). Checks: (1) distinctness — two roster
characters may not share the same speaker label (voices merged in diarization);
(2) self-introduction by text — entries without a recognizable character name in
the prefix are marked unresolved; (3) coverage — the fraction of chunk body
speech assigned to rollcall-known labels must be ≥ `rollcallMinCoverage`
(Settings, default 0.50); (4) extra speakers — speaker labels in the body not in
the rollcall map must not exceed `rollcallMaxExtraSpeakers` (Settings, default 1).
Verdict: `"ok"` passes the map through unchanged; `"degraded"` keeps only
text-verified entries (partial map); `"failed"` clears the map and forces
`llm-context`. Quality and reasons strings are carried on
`SpeakerAttributionOutput` and stored in `chunks.speaker_attribution` for admin
inspection. Stage version bumped from `"1"` to `"2"` so old cached results are
not replayed as if they carry quality data.

**Display rule:** a character name is shown only when `confidence === "high"`
— both chunk-detail API routes (`/api/campaigns/:campaignId/chunks/:id` and
the persisted-session variant) redact anything else to `null` server-side (not
left to a client to enforce), and the control UI falls back to the neutral
"Player ?" label for a `null`/non-high entry.

**Voice check-in storage** (`src/rollcall/rollcall-manager.ts`, migration
0043 `rollcall_samples`): one sample per `(session, character)`, audio bytes
in the same `ObjectStore` chunk audio uses (`putObject`/`getObjectStream`,
key `<campaignId>/sessions/<sessionId>/rollcall/<characterId>.<ext>`).
`computeRollcallStatus()` reports `recordedCount`/`totalCount`/`complete`
against the campaign roster — `complete` is the sole condition
chunk-processor checks to pick `rollcall-prefix` over `llm-context`; a
partial rollcall still falls back to `llm-context` rather than mixing in a
partial prefix. `findLatestSessionRollcallInfo()`/`reuseFromSession()` back
the "use a previous session's check-in" button (never silent/automatic) for
later sessions in the same campaign. Recording never blocks on rollcall
completeness — a session with none, some, or all samples recorded processes
chunks exactly the same way, only the strategy choice differs.

**Microphone device tracking** (migration 0046, §4):
the rollcall sample upload route now accepts `deviceId` and `deviceLabel`
query params (values from `MediaStreamTrack.getSettings().deviceId` and
`track.label` in the browser). The first non-null values seen for a session
are written to `game_sessions.rollcall_device_id` / `rollcall_device_label`.
The GET rollcall status route returns these alongside the usual status so the
UI can show a warning if a different mic is active (detected client-side by
comparing the current `deviceId` against the stored one). Post-rollcall
verification state (`rollcall_verified` / `rollcall_verification_problems`)
is also stored on the session row (§5a stub — populated externally or via a
future `/verify` route).

**API** (`src/server/server.ts`, all under
`/api/campaigns/:campaignId/sessions/:id/rollcall*`, all owner-only writes):
`GET .../rollcall` (status + per-character recorded flags + a previous
session id to offer for reuse), `POST .../rollcall/:characterId` (uploads one
character's sample, same raw `audio/webm`|`audio/ogg` + container-signature
guard as chunk upload), `POST .../rollcall/reuse` (copies every sample from
another session in the campaign into this one).

**UI** (`public-src/src/components/session/RollcallBlock.tsx` +
`RollcallDialog.tsx`, on the React `/app` session screen): a "Voice
check-in" block with a start button, a step-by-step dialog (one person at a
time, an example phrase, a 15-second-per-person timer with an early "Next",
overall limit = person count × 15s, after which the browser recorder stops
that step automatically) and a results screen ("recorded"/"skipped" per
person, "Redo all" or redo just one). A yellow-triangle warning appears on
the session screen whenever the rollcall is absent or incomplete ("recorded 3
of 5") — informational only, recording is never blocked by it. All UI copy is
deliberately neutral (no "character"/"player"/"session" wording) per the
card's requirement that this feature reads naturally outside a D&D context.
Moved out of the legacy `public/control/index.html` page
(that page is redirected away from and no longer shown to users).

Two more indicators layer onto that block, both read-only / informational
(§4, §3, §4a):
- **Different-microphone warning**: `RecordingEngine` now tracks
  `currentDeviceId` (set from `MediaStreamTrack.getSettings().deviceId` when
  `getUserMedia` succeeds, cleared on stop), passed down through
  `SessionTab` → `RollcallBlock`. Compared client-side against the rollcall
  status response's `previousSessionDeviceId`/`previousSessionDeviceLabel`; a
  mismatch shows a banner naming the stored device's label, never blocking
  recording.
- **Per-chunk quality triangle**: each row in the chunk list that carries a
  `speakerAttribution.quality` of `"degraded"` or `"failed"` gets a small
  icon (tooltip = the `reasons` string from `checkChunkRollcallQuality()`).
  A **consecutive-failures banner** appears once that many `"failed"` chunks
  in a row accumulate at the tail of the list — threshold configurable via
  the `rollcallConsecutiveFailuresBanner` setting (1–20, validated in
  `settings-store.ts`; undefined falls back to the component's own default
  of 3), alongside the pre-existing `rollcallMinCoverage`/
  `rollcallMaxExtraSpeakers` settings used by the quality check itself.

### Feature registry

A short chronological log of user-facing features, by kanban card id, for
anyone trying to find where a feature lives without grepping card ids
through git log. Add one line per shipped feature card; keep entries terse —
this is an index, not a changelog (see each feature's own docs section/ADR
for detail).

| Area | Feature | Where |
| --- | --- | --- |
| Voice check-in | "Who's talking" voice check-in + `chunk/speaker-attribution` stage (rollcall-prefix / llm-context strategies) | this file's speaker-attribution section above; `src/rollcall/`, `src/pipelines/chunk/speaker-attribution.stage.ts` |
| Rollcall polish | live-mic-vs-stored-mic warning, per-chunk quality triangle + consecutive-failures banner, confidence capped to `"medium"` on a `"degraded"` rollcall map, unresolved story-event speakers left out of `who` rather than guessed | this file's speaker-attribution + microphone-tracking + UI sections above; `public-src/src/components/session/RollcallBlock.tsx`, `src/pipelines/chunk/speaker-attribution.stage.ts`, `src/pipelines/chunk/story.stage.ts` |
| Journey | a themeable route map of the campaign (stops = places, legs = time between them), computed on demand from the same chunks Facts reads, no new table | `src/journey/journey.ts` (compute + `GET /api/campaigns/:campaignId/journey`), `public-src/src/tabs/JourneyTab.tsx`, `public-src/src/components/journey/` |

### Journey (route map)

Sibling tab to Facts in the `/app` React UI (`public-src/src/tabs/JourneyTab.tsx`)
— never the legacy `public/control`/`public/tv` pages, which `/atmosphere`
redirects away from. `src/journey/journey.ts#buildJourneyFromChunks` is a pure,
deterministic function over a campaign's chunks (grouped by `foldLabel`-folded
location, same folding as Facts' entity dedup): a run of chunks at one location
becomes a stop once it has at least one full (non-skipped, non-off-topic)
chunk or a story event; anything else (a passing mention, a skipped chunk)
folds into the surrounding leg instead of becoming its own stop. Each leg
carries the highest-priority `StoryLog` event kind seen along it (fight >
danger > meeting > discovery > other) for its route icon. Nothing is
persisted — `GET /api/campaigns/:campaignId/journey` recomputes from Postgres
on every call and is only ETag-cached at the HTTP layer.

`Campaign.journeyTheme` (`neutral` | `fantasy` | `cyberpunk`, default
`neutral`) is a plain settings field, edited via the existing `PUT
/api/campaigns/:campaignId`, same pattern as `stylePresetId`. All per-theme
visual choices (route color/dash, medallion shape, icon set, background,
font) live in `public-src/src/components/journey/journey-theme.ts` — never
inferred from genre and never hardcoded in `JourneyCanvas.tsx`. The map
itself is one `<svg>` per `JourneyCanvas.tsx` (no chart library): a
deterministic boustrophedon (snake) layout in `journey-layout.ts` lays stops
out left-to-right, wrapping rows, so the same data always renders the same
picture.

### Session-start preflight (readiness gate)

Starting or continuing a session is refused with HTTP 409 unless
`CampaignManager.getVisualReadiness()` reports ready:
- a campaign photo must be uploaded (`POST /api/campaigns/:id/photo`,
  Settings tab → "Campaign photo"), and
- every roster character's per-character visual card must be `ready`, not
  `failed`/`generating`/`stale`.

A brand-new character starts `stale`; visual-card generation is queued
automatically (`queueVisualGeneration`) after a photo upload or a
name/description edit, and needs a working `DND_HELPER_OPENROUTER_API_KEY`
to succeed (`VISUAL_CARD_MODEL`, a vision call over the campaign photo). The
UI's Session tab shows a live readiness banner (`VisualReadinessBanner`,
driven by `/api/campaigns/:id/readiness` + the `/events` SSE `visual-state`
event) with a "Retry now" button on failure — this is the wall a fresh
install with no key hits immediately after adding its first character; the
README's quick start assumes a real key is set before this step.

### The two LLM calls

Both live in `src/llm/scene-analysis.ts`; system prompts are versioned text
files under `prompts/` (`version: N` header, stamped onto every analysis).

1. **Analyst** (`prompts/analyst.md`, `analystModel`, temperature 0.2) —
   input: roster (names, descriptions, player names for disambiguation),
   previous scene state, previous image description, the IMAGE PACING block
   (below), the speaker-labelled transcript. Output: `summary`,
   `current_scene`, `generate_image`, `reason`, `image_class`. It never
   writes image prose.
2. **Prompt writer** (`prompts/prompt-writer.md`, `promptWriterModel`,
   temperature 0.5) — runs only when `generate_image` is true. Input: the
   analyst's `current_scene` plus the present characters (form / condition /
   current action) and the campaign style hint. It **never sees the
   transcript**, so words like "covered in blood" cannot be copied into the
   image prompt; its short system prompt is mostly content-safety rules.
   Output (`analysis.visual`): `shot`, `environment`, `lighting_mood`,
   `characters[{name, action, pose, form}]`, optional `focal_element`.
   Code flattens that into `image_prompt` / `character_actions` for the
   composer (see "Image prompt composition").

**Scene state.** `current_scene.characters_present` is an array of
`{ name, present, form?, condition?, current_action? }` — one entry per
roster character (never the GM). Transformations ("tiger") are carried from
chunk to chunk until the transcript says they ended. Old sessions that
stored a plain `string[]` of names load unchanged (`normalizeSceneState`).

**Dry spells (`maxMinutesWithoutImage`, default 25).** The analyst's user
prompt carries an IMAGE PACING block: minutes since the last generated
image, how many consecutive segments ended with no new image, and the last
3 reasons it gave. Past the limit the block says `DRY SPELL` and the analyst
prompt lowers the bar: a "same location, new moment" image is warranted if
anything visually distinct happened (new NPC, change of light/time, new
activity, emotional beat) — a TV showing one frame for 40 minutes is dull.
The numbers are derived from the chunk's own position in the session
(`SessionManager.getDrySpellContext`), so a historical retry sees the gap
that existed at its moment, not the live tail. Analysed chunks whose image
generation failed count as "no image" too. `image_class`
(`establishing | new_moment | dramatic_event`) is logging-only and shown in
the chunk inspector as `class=…`; unknown labels are dropped, never fatal.

**Structured outputs.** Both calls request
`response_format: { type: "json_schema", strict: true }` with a JSON schema
derived from the Zod schemas (`src/llm/json-schema.ts`, pinned by a test).
If the provider/model rejects it (HTTP 4xx mentioning `response_format`),
the call is retried once as `json_object` with the schema pasted into the
system prompt; unescaped quotes / stray text / truncation are repaired as a
last resort before Zod validation.

**Attribution.** Every analysis is stamped with `promptVersion` (e.g.
`analyst@5,writer@1`) and `models: { analyst, promptWriter }`, shown in the
chunk inspectors.

### Content safety (three lines, one retry)

1. The prompt writer never sees the transcript and is told to keep gore out.
2. **Preventive sanitize**: the composed prompt goes through
   `sanitizeImagePrompt` before the first Flux call. Gore/explicit vocabulary
   (`blood`, `wound(ed)`, `bleeding`, `carnage`, `skulls`, `severed`,
   `corpses`, …) is swapped for milder-but-atmospheric phrases; the exact
   terms replaced are logged as a warning (`Preventive sanitize changed the
   image prompt for chunk-NNN; replaced: …`) — a term that shows up
   repeatedly means `prompts/prompt-writer.md` needs tuning.
3. If Flux still answers a moderation 400, a stricter tier (violence verbs:
   `kill`, `stab`, `dead`, …) is applied and the request retried **exactly
   once**. An identical prompt is never resent and there is no multi-round
   softening loop; a second rejection marks the chunk FAILED.

The prompt actually sent is persisted as `composedImagePrompt` on the chunk.

### Where things live / how to tune

| What | Where |
|---|---|
| Analyst rules, dry-spell rule, `image_class` | `prompts/analyst.md` (bump `version:`) |
| Prompt-writer rules, safety wording | `prompts/prompt-writer.md` |
| Fixed prompt skeleton, character lines, reference instruction | `src/image/compose-prompt.ts` |
| Look / lighting per campaign | admin page **Style prompt** (`campaign.stylePrompt`) |
| Character appearance | admin page appearance cards (`CampaignCharacter.visual`, `photoLocation`) |
| Models, chunk length, `maxMinutesWithoutImage`, `minChunkSeconds` | admin page **Models & recording settings** → `data/settings.json` (seeded from `.env`) |
| Gore vocabulary / retry tier | `src/image/prompt-sanitizer.ts` |
| Provider selection (`LLM_PROVIDER`, `TRANSCRIPTION_PROVIDER`) | `.env`, restart required |

**Models.** `analystModel` / `promptWriterModel` are admin settings
(`data/settings.json`, seeded from `ANALYST_MODEL` / `PROMPT_WRITER_MODEL`;
defaults `google/gemini-3.1-flash-lite` and `google/gemini-3.5-flash`). The
legacy `openrouterModel` key is still accepted and mirrors `analystModel`.
Both calls send OpenRouter `reasoning: { effort: "minimal" }` — thinking
models (3.5-flash) otherwise spend ~400 hidden reasoning tokens from
`max_tokens` per call and can truncate the JSON mid-string; Groq ignores it.
`DEBUG_LLM_LOGGING` applies to both calls.

**Verifying against a recorded session:** `npm run verify:analyst -- 3`
(any chunk numbers; `npx tsx scripts/verify-analyst-split.ts` underneath)
diarizes the chunks live (cached under `/tmp/dnd-verify/`), runs both calls
with the scene state carried forward, and checks the writer output against
the sanitizer's gore vocabulary. `FORCE_WRITER=1` runs the writer even when
the analyst skipped the image; `DRY_SPELL_MINUTES=30` feeds a simulated
dry spell to every chunk (`MAX_MINUTES_WITHOUT_IMAGE` overrides the limit).
No images are generated.

## Image prompt composition (character identity)

The image model never receives the scene-analysis LLM's text verbatim. The
final prompt is assembled in code (`src/image/compose-prompt.ts`) so that
every character looks the same from one picture to the next:

1. `campaign.stylePrompt` — the look (editable in the admin page's **Style
   prompt** card; new campaigns get a positive-only photoreal default).
2. `Scene: …` — the prompt writer's shot + environment + lighting/mood +
   focal element, rendered as one paragraph (`image_prompt`). The writer's
   prompt forbids it from describing hair/face/clothing.
3. One line per *present* character (`current_scene.characters_present`,
   loosely matched against the roster): the character's fixed `visual` card,
   plus its current `form` (e.g. a wild-shaped druid) and `action` from the
   analysis's `character_actions[]`.
4. A closing instruction that explains the attached group photo, listing
   each character's free-text photo-location hint (e.g. `Mira Thornfield — in the
   centre; Tobin Ash — second from left, red cloak`), plus a disclaimer that the
   hints describe the reference photo only and must not be reproduced in the
   new scene: `keep these identities, do not add or remove party members`.
   Characters with no hint get no location claim. When separate
   per-character reference art has been manually uploaded, those images are
   sent before the group photo and the instruction names the exact numbered
   attachment order.

**Per-character reference images.** The campaign editor exposes an
**Upload reference** control on each character. It accepts a separate JPEG,
PNG or WebP portrait/artwork (up to 5 MB), downscales it to a 1024px JPEG,
and stores it under `refs/<characterId>.jpg`; it then becomes an additional
Flux `input_references` item for scenes containing that character. Every
reference image is a manual upload — there is no automatic cropping of the
group photo.

**What gets sent as reference images** is controlled per campaign by
`Campaign.referenceMode` (`"group" | "crops+group" | "crops"`, default
`"crops+group"`), settable from the admin page's **Reference images sent to
the image model** card (persisted via `PUT /api/campaigns/:id`) or the API
directly:
- `group` — only the campaign photo.
- `crops+group` (default) — each present character's own uploaded reference
  image first, then the campaign photo.
- `crops` — only the uploaded per-character reference images; falls back to
  the campaign photo if no character in the scene has one.

The admin card also shows an inline note when the selected mode expects
per-character references but none have been uploaded yet, so it is obvious
only the campaign photo is actually being sent. See
`src/image/reference-set.ts` (`buildReferenceSet`) for the assembly logic.

The exact prompt sent is persisted on the chunk as `composedImagePrompt` and
shown by both chunk inspectors.

**Roster fields** (`CampaignCharacter`): `description` (any language;
personality/role, seen only by the analyst) and the optional `visual`
(English, 2–4 lines, purely visual: species, sex, build, hair, face, gear,
costume colours) + `photoLocation` — a short free-text hint (under ~12
words) identifying where the character is in the campaign photo, e.g.
"second from left, red cloak" (empty/absent = not in the photo, or no
photo). Purely identifying/locational text; no actions, props, furniture,
setting, lighting or mood — the composer appends an explicit disclaimer
telling the image model these hints describe the reference photo only.

**Generating appearance cards:** the admin page's **Generate appearance
cards for all characters from the photo** button calls `POST
/api/campaigns/:id/characters/visual-cards/generate`, which sends the
full-size campaign photo plus the roster to a vision model
(`VISUAL_CARD_MODEL`, default `google/gemini-3.5-flash`) and returns a text
appearance description plus a photo-location hint per character — no image
is generated. Nothing is saved until **Save all appearance cards**
(`PUT /api/campaigns/:id/characters/visual-cards`) — or a row's own Save,
which also carries `visual`/`photoLocation`.

**Reference payload:** on upload, `setCampaignPhoto` also writes
`campaign-photo.reference.jpg` (longest side 1024 px, JPEG q≈85) and that
derivative is what goes into `input_references`; the original is kept for
the UI and for card generation. Resizing uses `sharp` when it is installed
(optional dependency, resolved at runtime), otherwise `ffmpeg` on PATH — the
Dockerfile installs `ffmpeg` for this. If neither is available the original
upload is sent unchanged and a warning is logged.

## Recording (browser-based)

Audio is captured entirely in the browser via the `MediaRecorder` API — the
server has no audio capture process of its own (no ffmpeg, no host audio
device config), so recording works from any device that can open the app,
not just the machine running the container. Recording needs a secure
context (`https://` or `localhost`) — over plain HTTP on a LAN domain the
browser silently withholds `getUserMedia`, so the Record button appears to do
nothing even though the server is healthy. Fix it in the reverse proxy (TLS) or
by using `localhost`; there is no server-side fallback.

- Clicking **Record** creates/loads the session on the server *and* starts
  the browser tab's `MediaRecorder` against the mic
  (`getUserMedia({ audio: true })`). Once capture actually starts, the tab
  calls `POST /api/campaigns/:campaignId/sessions/:id/recording/start` to
  tell the server it's live. Creating or continuing a session never
  auto-starts recording — the two actions are always separate buttons.
- Recording runs continuously: every `chunkDurationSeconds` (or on a manual
  **Cut chunk** click), the tab stops the current `MediaRecorder` segment,
  uploads its blob, and immediately starts a new segment on the *same* live
  mic stream — so there's no real capture gap, only the encoder restarting.
  Each finished blob is POSTed to
  `POST /api/campaigns/:campaignId/sessions/:id/chunks`, which moves it into
  `data/campaigns/<id>/sessions/<id>/audio/chunk-NNN.<ext>` and feeds it
  into the transcribe → analyze → (maybe) generate-image pipeline.
- While recording, the tab sends a lightweight heartbeat every few seconds
  (`POST /api/campaigns/:campaignId/session/recording/heartbeat`). If
  heartbeats stop arriving — the tab was closed, refreshed, crashed, or lost
  its network connection — a server-side watchdog clears the recording flag
  on its own after a short timeout, so a session can never get stuck
  reporting "recording" forever. Clicking **Stop** (or a `pagehide` beacon
  on tab close) triggers the same cleanup immediately instead of waiting out
  the timeout.
- Only one session can record at a time; starting or deleting a session
  while another is recording or still processing chunks is refused.
- Chunks are named by extension based on what `MediaRecorder` actually
  produced (`webm` almost everywhere; `ogg`/`m4a` on browsers that pick a
  different codec) rather than assumed to be WAV. The default diarized
  provider transcodes anything that isn't wav/mp3/flac to a mono 16 kHz mp3
  with ffmpeg first, because `microsoft/mai-transcribe-2` rejects
  webm/ogg/m4a and 10-minute WAVs exceed its input-size limit.
- **Silent/short-chunk guard (`minChunkSeconds`, default 8).** Before any
  transcode or API call, `src/pipeline/chunk-guard.ts` probes the chunk with
  `ffprobe` and skips it when it is shorter than `minChunkSeconds` (an
  accidental early cut, a Stop right after Start) or when its byte rate says
  it is digital silence (browser opus of a muted/absent mic is ~0.5 kB/s;
  room audio with speech is ~16 kB/s — the cut-off is 2 kB/s). After
  transcription, a transcript with under 15 characters of speech (diarized
  output is judged on the segments' text, not the `[mm:ss] Speaker N:`
  labels) skips the analyst too — it would only invent a scene from nothing.
  Either way the chunk ends `DONE` with `skipReason: "skipped: silent/too
  short"`, shown in the chunk pill tooltip; the near-empty transcript is
  still saved. Retrying a skipped chunk re-runs the guard. There is
  deliberately no repetition-based "hallucination" filter — repeated lines
  are often real (someone singing at the table). `minChunkSeconds` is
  editable in the admin panel (0 turns the pre-transcription check off).

## Config reference

See `.env.example` for the full annotated list — every key there is read
directly by `src/config.ts`. A few worth calling out:

- **Audio retention.** `DELETE_AUDIO_AFTER_PROCESSING` (default `true`)
  deletes each chunk's raw audio file right after it is successfully
  transcribed — the transcript, scene analysis, and any generated image are
  kept, only the source recording of people's voices is removed. Deletion
  only happens after the transcript has been written to disk, so a chunk
  that fails transcription keeps its audio for a retry. Set to `false` to
  keep raw audio for debugging.
- **LLM / transcription provider:** `LLM_PROVIDER` (`groq` | `openrouter`)
  and `TRANSCRIPTION_PROVIDER` (`openrouter-diarized` | `openrouter` |
  `groq`), env-var driven and fixed at startup — not a runtime-switchable
  admin setting, since this is a personal single-user app. Defaults:
  `openrouter` for the LLM, `openrouter-diarized` for transcription.
  - **openrouter-diarized** (default STT): `microsoft/mai-transcribe-2` via
    OpenRouter's `/audio/transcriptions` with Azure speaker diarization.
    The transcript handed to the analyst is one line per turn,
    `[mm:ss] Speaker N: ...`; raw segments are also saved as
    `transcripts/chunk-NNN.segments.json`. Speaker indices restart at 0 for
    every chunk and are never mapped to people in code — the analyst infers
    who is the GM / which party member from what is said. Full findings,
    cost and design in `docs/stt-diarization.md`.
  - **openrouter**: generic pass-through for other OpenRouter STT models
    (`TRANSCRIPTION_MODEL`); best-effort speaker labels if the model
    returns them.
  - **Groq** (rollback): `DND_HELPER_GROQ_API_KEY`, chat completions via
    `groq/compound` (`GROQ_LLM_MODEL`), transcription via
    `whisper-large-v3-turbo` (`GROQ_TRANSCRIPTION_MODEL`). Whisper doesn't
    do diarization, so Groq transcripts are plain text (no speaker labels).
  - **OpenRouter LLM**: `DND_HELPER_OPENROUTER_API_KEY`, models via
    `ANALYST_MODEL` / `PROMPT_WRITER_MODEL` (legacy `OPENROUTER_MODEL` =
    analyst).
  - **Image generation always uses OpenRouter**
    (`IMAGE_MODEL`, `DND_HELPER_OPENROUTER_API_KEY`) regardless of the two
    settings above — Groq has no image generation API.
- `PATCH /api/settings` accepts `maxMinutesWithoutImage` (5–240) and
  `minChunkSeconds` (0–120, 0 = pre-transcription guard off) alongside the
  model ids and `audioChunkDurationSeconds`; an older `data/settings.json`
  without the keys loads with the defaults (25 / 8).

To switch provider: edit `.env`, restart the container
(`docker compose up -d --build` or `docker compose restart`). The admin
page's model fields show/edit the model string for whichever provider is
currently active; it does not switch providers itself. On startup, a stored
`transcriptionModel` that doesn't belong to the active provider (Groq ids
have no `vendor/` prefix, OpenRouter ids always do) is reset to the env
default with a warning, so flipping `TRANSCRIPTION_PROVIDER` never sends
the wrong model id.

If `DND_HELPER_GROQ_API_KEY`/`DND_HELPER_OPENROUTER_API_KEY` is missing
when its provider is selected and actually called, the request fails
loudly with a clear "... is not set" error rather than failing silently.

## Rate limits & spend caps (open-signup hardening)

See `.env.example`'s "Rate limits, upload/session caps, spend caps" section
for every variable and its default. Three independent layers, all
fail-closed:

- **Request-level rate limiting** (`src/server/rate-limit.ts`): a global
  per-IP floor on every request, plus a tighter per-account+per-IP limit on
  every spend-triggering route (session start/continue, chunk upload/retry,
  visuals retry, graph ask, character create/edit/reference, recap trigger)
  and a separate campaign-creation limit. A breach returns 429 with
  `Retry-After` and a stable JSON body.
- **Per-account spend cap** (`src/costs/spend-guard.ts`): real provider-billed
  USD (`generation_costs.provider_cost_usd`, never a guessed credit price)
  over a rolling window; a breach returns 402. `MAX_CAMPAIGNS_PER_ACCOUNT`
  and `MAX_ACTIVE_SESSIONS_PER_ACCOUNT` (concurrent open sessions across all
  of an account's campaigns, checked on session start/continue) are enforced
  only in hosted mode — self-host has exactly one permanent account (see
  "Deployment modes"), so a lifetime cap there would eventually brick a
  long-running instance that just accumulates campaigns over time.
- **Global emergency breaker**: same spend-guard module, total spend across
  every account; a breach returns 503 and posts once per 15-minute cooldown
  to `DISCORD_ALERT_WEBHOOK_URL` (logged only if unset).

`MAX_CHUNK_UPLOAD_BYTES` (default 30 MB) bounds one audio-chunk upload; the
campaign-photo/character-reference image limit stays a fixed 5 MB.

## Session recap

After enough chunks (or the whole session), a storyteller narration script
is generated (`RECAP_NARRATION_MODEL`), synthesized via `TTS_MODEL` (with
`TTS_FALLBACK_MODEL`/`TTS_FALLBACK_VOICE` on failure) and paired with a Ken
Burns slideshow of the session's generated images, playable in-app. Audio
lives in `ObjectStore`; only its key is persisted in Postgres
(`game_sessions.recap` JSONB, per-chunk captions on `chunks.recap_caption*`).
First recap per session is free; regenerating spends 1 credit through the
billing ledger, same accounting path as image generation. TTS spend is
recorded in `generation_costs` (`call_type: "tts"`), so it shows up in
`npm run cost:report`. `RECAP_ENABLED=false` disables the feature entirely.
`POST/GET /api/campaigns/:campaignId/sessions/:id/recap[/status]`.

## Postgres backups

The deployment host's nightly backup cron (a script kept outside this
repository, next to the other services it archives) runs at 04:00
Asia/Jerusalem. Its services archive contains a logical, gzipped
`pg_dump` at `services/scenekiln/pg_dump/dnd_helper.sql.gz`; it deliberately
excludes `data/postgres*`, because copying files from a running Postgres volume
is not a consistent restore point. The archive is uploaded to the operator's
own backup storage as `backups/<name>/services-YYYY-MM-DD.tar.gz`.

Remote retention is managed per archive family: every nightly archive for 7
days, every third archive until 30 days, one per week until 90 days, then one
per month. The host's `backup/check_backup_stall.sh` alerts when no fully
built, uploaded, size-verified, and restore-verified backup has completed in
30 hours. A missing, empty, or invalid scenekiln dump makes the nightly run
fail and sends the same backup alert.

The nightly restore verifier downloads the just-uploaded archive, restores the
scenekiln dump into a separate disposable database in `scenekiln-postgres`,
and prints row counts for `campaigns`, `game_sessions`, `chunks`, `fact_nodes`,
and `fact_edges`. To run that check against a staged archive manually:

```bash
/path/to/your/backup/scripts/verify_scenekiln_postgres_dump.sh \
  /path/to/your/backup/stage/services-YYYY-MM-DD.tar.gz
```

For a disaster restore, stop `scenekiln`, download and unpack the chosen
services archive, then restore its dump into an empty replacement database.
Do not run this against the live database until its replacement has been
explicitly approved:

```bash
mkdir -p /var/tmp/scenekiln-restore
rclone copy \
  <your-backup-remote>:backups/<name>/services-YYYY-MM-DD.tar.gz /var/tmp/scenekiln-restore/
tar -xzf /var/tmp/scenekiln-restore/services-YYYY-MM-DD.tar.gz \
  -C /var/tmp/scenekiln-restore

docker compose stop scenekiln
docker exec scenekiln-postgres sh -lc 'dropdb -U "$POSTGRES_USER" dnd_helper && createdb -U "$POSTGRES_USER" dnd_helper'
gzip -dc /var/tmp/scenekiln-restore/services/scenekiln/pg_dump/dnd_helper.sql.gz | \
  docker exec -i scenekiln-postgres sh -lc 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d dnd_helper'
docker compose up -d scenekiln
```

## Development

Operational facts — canonical repo/remote, which checks are free, which
commands cost money, and the constraints the code enforces — live in
[docs/development.md](./development.md). Test procedure is in
[docs/testing.md](./testing.md); coverage tooling in
[docs/coverage.md](./coverage.md). Keep it that way: operational knowledge
belongs in this repository, not in an external notes file or a personal agent
skill that can drift out of date without a failing test.

```bash
npm install
npm run build   # tsc type-check + compile to dist/
npm test        # runs the existing test suite (node:test via tsx), no real network calls
```

Run `npm run hooks:install` once per clone/worktree to enable the repo's git
hooks (`scripts/git-hooks/`): a `pre-push` check that blocks pushing to
`main` when `src/`, `public-src/` or `prompts/` changed without a matching
`CHANGELOG.md` entry (escape hatch: `[skip changelog]` in a commit message),
and a `pre-commit` hook that chains to the global gitleaks secret scan.

**Local dev without Docker:** `docker compose up -d postgres` (or point
`DATABASE_URL` at any Postgres+pgvector instance), then `npm run dev`. The
dev server runs `tsx src/index.ts` directly — no build step needed for the
server; `npm run ui:dev` runs the React UI's own Vite dev server separately
if you're iterating on `public-src/`.

**Live-key tests:** `npm run test:live` (`scripts/live-tests.ts`) makes
real calls to whichever provider has a key configured in `.env` — each
check independently self-skips (never fails) when its key is absent, so
it's always safe to run with no keys at all. Real image generation costs
real money per call and additionally requires
`ALLOW_LIVE_IMAGE_GEN=true` even when an OpenRouter key is present.

**Smoke test:** `./smoke_test.sh` — mandatory after every deploy/redeploy.
Confirms the container is running and `/health` returns 200 against the
real running container (no mocking). Its `HEALTH_PORT` is a second,
independent source of truth for the port alongside `.env`/`config.ts` — if
`PORT` ever changes, update this script too.

## Out of scope for the original merge of the two predecessor apps

- Traefik/Docker standardization — this service currently runs standalone.
- Linking characters to the campaign roster — intentionally kept separate.
