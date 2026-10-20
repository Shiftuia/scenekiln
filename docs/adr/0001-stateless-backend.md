# ADR 0001 — Stateless backend: survive restarts, run N replicas

Status: **Accepted contract for arch cards 2–9** (2026-09-25; based on the original plan
`the operator's architecture plan (not in this repository)` and code at `31d11ed`).
Full analysis with evidence: `the operator's stateless-backend analysis (not in this repository)`.

This document is the contract. If a later card must deviate, say so in that card's comment
thread with the reason — do not deviate silently.

## 1. Decision in one paragraph

Everything that must survive a process restart or be visible to another replica lives in
Postgres or in the `ObjectStore`. Process memory holds only caches, open connections and
per-request scratch. Background and paid work runs as **pg-boss** jobs with idempotency keys.
Cross-replica fan-out uses Postgres `LISTEN/NOTIFY`. The self-host deployment stays
`docker compose up` with two containers (`scenekiln` + `postgres`); no Redis, no broker, no
Kubernetes. Self-host (`ROLE=all`) is a special case of the multi-replica deployment, not a
separate code path.

Delivery rule (the operator, 2026-09-24): step by step, `main` fully working after every card. Any
transition that cannot be finished in one card ships behind a flag defaulting to the old
behaviour; migrations are expand-only until a final contract commit; the old path is removed
in the same card, after verification, as a separate commit.

## 2. State inventory (what moves where)

Numbers are `file:line` at commit `31d11ed`. "Restart" = single-container restart mid-game;
"2 pods" = two replicas behind a load balancer with no sticky sessions.

| # | Where | What | Restart | 2 pods | Target |
|---|---|---|---|---|---|
| S1 | `src/session/session-manager.ts:1134` `SessionRegistry.sessions` Map | campaignId → live `SessionManager` | all sessions forgotten; a session with chunks mid-stage is marked FAILED on next `continueExisting` (`:662-677`) | pod B has no entry → heartbeat/chunk/stop from B returns 409 | **DB** (`game_sessions` lifecycle columns, §4); registry becomes a per-pod cache keyed by DB row |
| S2 | `session-manager.ts:451-500` `SessionManager` fields: `status`, `recording`, `chunks` Map, `chunkOrder`, `currentScene`, `currentImageUrl`, `lastSceneChunkIndex`, `lastImageChunkIndex`, `imageGenStatus`, `stageStartedAt`, `queueDepth`, `pausedAt`, `lastWrite` promise chain | active-recording state; most of it IS persisted (`persist()` at `:1086`, chunk rows at `:1091`) but `recording`, `status`, `pausedAt`, `lastWrite` are memory-only | `recording` flag lost → recording silently ends | divergent snapshots on each pod | **DB** for `recording`/`status`/`paused_at`/`last_heartbeat_at`; the rest stays as a read-through cache of DB rows |
| S3 | `src/index.ts:199` `controllers` Map; `src/session/recording-controller.ts:43-56` `nextChunkIndex`, `queue`, `draining`, `pendingChunkIds`, `heartbeatTimer`, `tickTimer`, `chunkStartedAt`, `pauseStartedAt` | the "one recording per campaign" state machine and the sequential processing queue | queued chunks (audio already on disk, row PENDING) never processed until manual retry; watchdog timers gone | each pod runs its own queue → the same chunk processed twice = **paid twice** | **queue** (pg-boss job per chunk, singleton key) + **DB** timestamps; timers become a periodic `session-watchdog` job |
| S4 | `src/llm/visual-workflow.ts:7-10` `running`/`pending`/`attempts`/`timers` | character-portrait generation queue with retry | in-flight portrait lost; retried only on manual click | two pods generate the same portrait = **paid twice** | **queue** (job `visual.character`, singleton `campaign:character:revision`) |
| S5 | `src/recap/recap-store.ts:37` `inFlight` Map | dedup of recap generation | recap left `RUNNING` forever until the `:445` startup repair runs | two pods generate the same recap = **paid twice** (TTS + LLM) | **queue** (job `recap.generate`, singleton `campaign:session`) |
| S6 | `src/facts/session-facts.ts:52` `fact_extraction_status='running'` guard | dedup of fact extraction | status stuck `running` until manual reset | guard is DB-backed already → OK, but no retry and no crash recovery | **queue** (job `facts.extract`, singleton `session`); keep the column as the user-visible status |
| S7 | `src/campaign/campaign-manager.ts:109` `writes` Map + `exclusive()` | per-campaign write serialisation | nothing lost (in-flight promise chain aborted) | lost-update race between pods on `campaigns.data` | **DB**: `SELECT … FOR UPDATE` inside one transaction, or `pg_advisory_xact_lock(hashtext(campaignId))` |
| S8 | `session-manager.ts:451`, `campaign-manager.ts:103` `extends EventEmitter`; `src/server/server.ts:619-649` `/events` SSE | live updates to DM/TV screens | clients reconnect (EventSource auto-retries) and get a fresh snapshot — OK | a screen on pod B never sees state produced on pod A | **NOTIFY** (§5); EventEmitter stays as the per-pod fan-out from the LISTEN client to SSE sockets |
| S9 | `src/server/rate-limit.ts:12` `WindowCounter.counts` Map (5 limiters: `server.ts:181,188,189,696,697`, `password-routes.ts:32`) | fixed-window counters per IP/account | counters reset (acceptable) | limit is N× softer; password brute-force spreads across pods | **DB**, `UNLOGGED` table (§4.3); keep the in-memory implementation as the `RATE_LIMIT_BACKEND=memory` default until switched |
| S10 | `src/identity/login-backoff.ts:22` `entries` Map | per-identifier login backoff | reset (acceptable) | brute-force spreads across pods | **DB**, same table family as S9 |
| S11 | `src/settings/settings-store.ts:48` `settings` field + `data/settings.json` (`:63`,`:171`) | global model/tempo settings | fine (re-read from file) | admin edit visible on one pod only; file is on one pod's disk | **DB** `app_settings` single-row JSONB; file imported once, then read-only fallback removed |
| S12 | `src/costs/spend-guard.ts:63` `lastGlobalAlertAt` | Discord alert cooldown for the global breaker | alert may fire once more after restart | N pods alert N times per 15 min | **DB** — a row in `app_settings` or `pg_try_advisory_lock` around the alert; low priority, "cache-acceptable" if the operator prefers noise over a table |
| S13 | `src/index.ts:176,189` `setInterval` 24 h sweeps (recap audio retention, transcript retention) | scheduled cleanups | schedule restarts from boot time | N pods sweep N times (idempotent deletes, so cost is only DB load) | **queue** (pg-boss `schedule()` cron, singleton by construction) |
| S14 | `src/server/server.ts:198-206` `checkActiveSessionLimit` reads `sessions.activeCampaignIds()` (S1) | hosted per-account active-session cap | cap resets | cap is per-pod, not per-account | **DB** — count `game_sessions WHERE owner … AND lifecycle IN (…)` (falls out of S1) |
| S15 | Filesystem **reads** outside `ObjectStore`: `chunk-processor.ts:182,197,205` (audio path → ffmpeg/STT), `chunk-guard.ts:72` `stat`, `transcription/{groq,openrouter,openrouter-diarized}.ts` `readFile(audioPath)`, `image/openrouter.ts:66`, `llm/visual-cards.ts:98` (reference images), `session-manager.ts:356,671` and `facts/session-facts.ts:82` (transcripts by key), `server.ts:231-245` `/media` = `express.static(campaignsDir)` | every consumer of an artifact reads it from local disk by absolute path or `campaignsDir + key` | fine | **the S3 driver is write-only today**: `getObjectUrl`/`getObjectStream` have zero call sites outside `src/storage/`. A chunk uploaded on pod A is processed on pod B → `ENOENT` at STT | **ObjectStore** for all reads: worker fetches by key into a per-job temp file; `/media` redirects to a signed URL (S3) or streams via `getObjectStream` (disk) |
| S16 | Filesystem **writes** outside `ObjectStore`: `campaign-manager.ts:202,240,366-372,394,424-425,446,475,484` (campaign photo, reference crop, character refs, rm on delete), `campaign-transfer.ts:106-155` (import staging dir + `rename`), `recording-controller.ts:214` and `chunk-processor.ts:160` (fallback branch when no objectStore is wired), `settings-store.ts:171`, `index.ts:42` `mkdir` | binaries written next to `campaignsDir` and referenced by **absolute path** in `campaigns.data.campaignPhotoPath` (live row: `/app/data/campaigns/<campaign-id>/campaign-photo.png`) | fine | written on one pod, unreadable on the other | **ObjectStore**; DB stores keys, not absolute paths (data migration in card 6) |
| S17 | `src/campaign/campaign-transfer.ts:152` staging dir + `rename` into `campaignsDir` | atomic import via directory rename | half-imported dir left behind | import lands on one pod's disk | **ObjectStore** put per file + DB transaction; no rename semantics needed |
| F1 | `public-src/src/lib/recording-engine.ts:75` `pendingUploads` (memory) | recorded-but-unsent audio | tab reload = audio lost | n/a | **IndexedDB** (card 7); server-side dedup by `X-Chunk-Local-Id` already exists (`migrations/0024`) |

Not state (verified, no action): `db/migrate.ts` advisory lock is already multi-pod safe;
`identity/session.ts` and `impersonation` are DB-backed; `byok`, `billing`, `costs` have no
Maps; `oauth.ts:63` is a constant; frontend `localStorage` holds UI preferences only.

Corrections to the original plan (details in the analysis report): the plan's table has 9 rows and
covers S1–S5, S7–S11, S13, F1; it misses S6 (partially OK), S12, S14, S15 (the most
consequential miss: it says "direct `fs.writeFile`" but reads are the real multi-pod
blocker), S16's absolute-path storage in `campaigns.data`, and S17. It also states the
S3 driver is a drop-in for hosted — it is not until S15 is done.

## 3. Job queue: pg-boss

Chosen: **pg-boss 12.x** (MIT, TypeScript types shipped, single dependency on `pg` which we
already use, `cron-parser` for schedules). Rejected: graphile-worker 0.18 and a hand-rolled
`SKIP LOCKED` loop. Rationale and criteria table in the analysis report §3; the deciding
points:

- Dedup is a first-class primitive: `singletonKey` + queue policy `singleton`/`stately` means
  "at most one active job per key" is enforced by the queue, not by our code. graphile-worker
  has `jobKey` with replace/preserve semantics, workable but easier to get wrong; a custom
  loop would re-implement retries, backoff, cron and dead-lettering.
- Crashed-worker recovery: pg-boss re-queues a job whose `expireIn` elapsed (we set it per
  queue, e.g. 10 min for a chunk). graphile-worker's open-source edition re-attempts a locked
  job only after **4 hours** (docs: "Crashed worker recovery" is a Pro feature) — a SIGKILL
  mid-chunk would stall a live game for 4 h.
- Retry with exponential backoff, `startAfter`, cron `schedule()`, dead-letter queue, and
  `warning`/`error` events for observability are all built in.
- Runs inside the web process (`ROLE=all`) with `boss.work()`; no separate binary required.
  graphile-worker also can, but pulls in `graphile-config`, `cosmiconfig`, `yargs`.
- Schema: pg-boss owns schema `pgboss` and migrates itself on `start()`; we keep our
  `schema_migrations` untouched. It uses `LISTEN/NOTIFY` opportunistically and falls back to
  polling, so it works under PgBouncer transaction pooling too (relevant for hosted).

Prerequisite (**blocking, card 3 step 0**): pg-boss 12 requires Node ≥ 22.12; the image
(`Dockerfile:1 node:20-slim`) and CI (`ci.yml:31 node-version "20"`) are on Node 20.
graphile-worker 0.18 requires ≥ 22.18 — the bump is needed whichever library we pick. Bump to
`node:22-slim` + `@types/node@22`, run the full suite, deploy, then add pg-boss.

### 3.1 Job catalogue and idempotency keys

| Queue | Payload | `singletonKey` | Idempotency check inside the handler | Retry |
|---|---|---|---|---|
| `chunk.process` | `{sessionDbId, chunkIndex, attempt}` | `session:<id>:chunk:<index>` | `chunks.status`; each stage writes its artifact key + advances status in one UPDATE; a stage whose key already exists is skipped | 3, backoff 30 s → 2 min; `expireIn` 10 min |
| `facts.extract` | `{sessionDbId}` | `session:<id>` | `fact_extraction_status` transitions `queued→running→done/failed` via `UPDATE … WHERE status <> 'running'`; graph writes are already revisioned | 2, backoff 1 min |
| `recap.generate` | `{sessionDbId}` | `session:<id>` | `game_sessions.recap->>'status'`; per-chunk captions and TTS audio keyed by chunk, skip if key exists | 2 |
| `visual.character` | `{campaignId, characterId, revision}` | `campaign:<id>:char:<charId>` | `characters.data.visualRevision` must equal payload revision, else no-op (existing "captured revision" rule) | 3, backoff 5 s (current `retryDelayMs`) |
| `session.watchdog` | none (cron `* * * * *`) | queue policy `singleton` | pure function of DB timestamps (§4.1); safe to run on any pod | n/a |
| `retention.sweep` | none (cron `0 3 * * *`) | `singleton` | deletes are idempotent | n/a |

Money rule: **the billing reserve (`chunk-processor.ts:96-112`) is taken inside the job
handler, never at enqueue time**, and the reserve ref includes the pg-boss job id so a retried
job gets a fresh reserve and a duplicate delivery of the same job id is a no-op.

## 4. Data schema (expand-only migrations)

### 4.1 `game_sessions` — lifecycle columns (card 2)

```sql
ALTER TABLE game_sessions
  ADD COLUMN lifecycle            TEXT NOT NULL DEFAULT 'ENDED',   -- see state machine
  ADD COLUMN recording_started_at TIMESTAMPTZ NULL,
  ADD COLUMN last_heartbeat_at    TIMESTAMPTZ NULL,
  ADD COLUMN paused_at            TIMESTAMPTZ NULL,
  ADD COLUMN disconnected_at      TIMESTAMPTZ NULL,
  ADD COLUMN recorded_seconds     INTEGER NOT NULL DEFAULT 0,      -- excludes pauses; feeds the 12 h ceiling
  ADD COLUMN ended_at             TIMESTAMPTZ NULL,
  ADD COLUMN end_reason           TEXT NULL,                        -- 'stop'|'beacon'|'disconnect_timeout'|'pause_timeout'|'ceiling'|'auto'
  ADD COLUMN next_chunk_index     INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN owner_pod            TEXT NULL;                        -- informational only, never a lock
CREATE UNIQUE INDEX game_sessions_one_live_per_campaign
  ON game_sessions (campaign_id) WHERE lifecycle <> 'ENDED';
```

Existing rows get `lifecycle='ENDED'` by default — correct for the one live session (all 15
chunks DONE). The partial unique index is the "one recording per campaign" invariant the card
2 acceptance asks for; `startNew` must `INSERT` and treat `23505` as 409.

State machine (`lifecycle`), merging the reviewed rules already approved by
the project owner:

```
IDLE ──start──▶ RECORDING ──pause──▶ PAUSED ──resume──▶ RECORDING
RECORDING ──heartbeat gap > 20 s──▶ DISCONNECTED ──heartbeat/chunk within 10 min──▶ RECORDING
DISCONNECTED ──10 min without signal──▶ ENDED(end_reason=disconnect_timeout)
PAUSED ──5 min without heartbeat──▶ (stays PAUSED; recording flag off)        [current behaviour]
PAUSED ──2 h──▶ ENDED(pause_timeout)
RECORDING ──2 silent/skipped chunks or 3 in_game=false in a row──▶ PAUSED(auto)
RECORDING ──recorded_seconds ≥ 12 h──▶ ENDED(ceiling)
any ──Stop button / pagehide beacon──▶ ENDED(stop|beacon)
ENDED ──▶ facts.extract enqueued exactly once (singleton), never from anywhere else
```

All timeouts are evaluated by `session.watchdog` (every minute) and additionally on every
heartbeat/chunk request against DB timestamps — never by an in-memory timer. Processing
sub-status (`TRANSCRIBING`/`ANALYZING`/`GENERATING_IMAGE`/`READY`) is derived from the
chunk rows, not stored on the session.

### 4.2 `chunks` — nothing new for card 2

`local_id` unique index (0024) already gives upload idempotency; job dedup is by
`(session_id, index)` singleton key. Card 3 adds `ADD COLUMN off_topic BOOLEAN NOT NULL DEFAULT false` only if that migration has not merged it first.

### 4.3 `rate_limit_windows` (card 5) — `UNLOGGED`

```sql
CREATE UNLOGGED TABLE rate_limit_windows (
  scope        TEXT NOT NULL,        -- 'global-ip','spend-account','password-auth-ip','login-backoff',…
  key          TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  count        INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (scope, key, window_start)
);
```
`INSERT … ON CONFLICT DO UPDATE SET count = count + 1 RETURNING count` — one round trip per
request. `UNLOGGED` is acceptable: losing counters on a crash resets limits, same as today.
Sweep rows older than 2 windows from `retention.sweep`. Login backoff uses the same table with
`scope='login-backoff'` and `count` as the failure counter, `window_start` as the lockout start.

### 4.4 `app_settings` (card 5)

```sql
CREATE TABLE app_settings (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  data       JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
```
Startup: if the row is missing and `data/settings.json` exists, import it once. Pods refresh
on `NOTIFY scenekiln_settings` and on a 60 s poll (belt and braces).

### 4.5 `campaigns.data` path fields (card 6)

`campaignPhotoPath`, `campaignPhotoReferencePath`, `characters.data.referenceCropPath` and
character refs become ObjectStore **keys** relative to the store root, never absolute paths.
Data migration rewrites the prefix `/app/data/campaigns/` → `` for the one live campaign.

## 5. Live updates contract (card 4)

Channel: `scenekiln_events`. Payload is JSON ≤ 1 KB (limit 8000 B), **ids and type only**:

```json
{"v":1,"type":"session.state","campaignId":"<uuid>","sessionId":123}
{"v":1,"type":"campaign.visual-state","campaignId":"<uuid>"}
{"v":1,"type":"settings.changed"}
```

Every writer that today calls `emit("state")`/`emit("visual-state")` executes
`SELECT pg_notify('scenekiln_events', $1)` in the same transaction as the write. Each pod holds
one dedicated `pg.Client` on `LISTEN scenekiln_events` (not from the pool; reconnect with
backoff on `error`/`end`). On receipt the pod re-reads the snapshot from DB and pushes it to its
own SSE subscribers for that `campaignId` — the existing EventEmitter becomes the local
fan-out. SSE clients keep receiving the full snapshot as now, so the frontend does not change.
Ping every 10 s stays. Initial snapshot on connect comes from DB, so a reconnect to any pod is
coherent.

## 6. Process roles and mode checks

`ROLE=all|web|worker` (default `all`).
- `web`: HTTP + SSE + LISTEN client; enqueues jobs; does not call `boss.work()`.
- `worker`: `boss.work()` for all queues + cron; no HTTP except `/health`.
- `all`: both in one process — self-host and dev.

Startup validation (fail fast with a one-line message):
- `DEPLOYMENT_MODE=hosted` and `STORAGE_DRIVER=disk` → refuse unless `ALLOW_DISK_IN_HOSTED=1`
  (single-replica hosted trial). There is no reliable way to detect "several replicas" from
  inside a pod, so the flag is the contract.
- `ROLE=worker` and `DEPLOYMENT_MODE=self-host` → allowed (advanced self-host), warn.
- `STORAGE_DRIVER=s3` without bucket/endpoint/credentials → refuse (already the case).

Identical between modes: queue, NOTIFY, locks, rate limits, schema, code path. Different by
config only: `ROLE`, `STORAGE_DRIVER`, replica count, `trust proxy`.

## 7. Migration and rollout

Before a rollout, record the current schema version and take verified database
and media backups. Rebuild the image rather than assuming the running
container matches the repository. Private campaign identifiers, player names
and session inventory are kept in the operator's backup records.

Order (each step leaves `main` deployable; no deploy between 15:30 IDT and the end of a game):
1. Node 22 bump (card 3 step 0, may be pulled into card 2 if pg-boss is needed for the
   watchdog — decide in card 2; if pulled in, it is a separate commit).
2. Card 2: expand `game_sessions`; `STATE_BACKEND=memory|db` flag; both backends pass the
   restart and two-process tests; flip default to `db`; remove memory path.
3. Card 3: pg-boss, `JOBS_BACKEND=inline|pgboss`; inline = today's `RecordingController`
   queue. Flip when the two-pod duplicate-spend test passes.
4. Card 4: NOTIFY; no flag needed (a pod that both emits locally and receives its own NOTIFY
   must dedup by ignoring events whose origin pod id equals its own).
5. Card 5: rate limits + settings + spend-guard cooldown; `RATE_LIMIT_BACKEND=memory|db`.
6. Card 6: ObjectStore reads, key-based paths, `/media` via store, data migration of the one
   live campaign (copy, verify checksums, then switch; disk files kept until card 9 signs off).
7. Card 7: IndexedDB on the frontend (independent of 2–6; can run any time after 2).
8. Card 8: compose profile `multipod` (2×web + 1×worker + Traefik) and chaos e2e.

Rollback: image `scenekiln:pre-arch-42f5461` is tagged. Because every migration is
expand-only, rolling the image back never needs a schema rollback. The one data migration
(card 6, path → key) keeps the original files in place, so the old image still serves them.

## 8. What we do not do, and why

- **Redis / a broker**: Postgres already gives us SKIP LOCKED, NOTIFY, advisory locks and
  UNLOGGED tables; a second stateful service doubles the self-host surface for no capacity we
  need (one table of ~15 chunks per game night).
- **Kubernetes**: hosted runs as N containers behind Traefik; compose `deploy.replicas` or a
  managed container service is enough. Nothing in this ADR assumes an orchestrator.
- **Microservices**: one image, one codebase, `ROLE` selects behaviour.
- **Product behaviour changes**: none. The DM/TV screens see the same snapshots; only nothing
  is lost any more.
- **Sticky sessions at the load balancer** as a substitute for the above: it hides the restart
  case entirely and makes deploys mid-game impossible — rejected.
