# Deployment modes (ADR 0001: stateless backend)

Scenekiln runs as one Node process by default (`ROLE=all`), and that's still
the right choice for self-host. Hosted (and anyone who wants horizontal
scaling or zero-downtime deploys) runs several processes instead, split by
`ROLE` and backed by shared state instead of in-process memory. This doc
covers how the split works and how it's verified. For the decision record —
why these specific flags, what was rejected and why — see
[`docs/adr/0001-stateless-backend.md`](adr/0001-stateless-backend.md).

## The three knobs

Every pod runs the same image; which role it plays is pure config.

| Env var | Values | Default | What it controls |
|---|---|---|---|
| `ROLE` | `all` \| `web` \| `worker` | `all` | `all`: HTTP + pg-boss worker in one process (self-host/dev). `web`: HTTP only, enqueues jobs, never calls `boss.work()`. `worker`: `boss.work()` + cron, no HTTP except `/health`. |
| `STORAGE_DRIVER` | `disk` \| `s3` | `disk` | `disk`: campaign/session files under `data/` on the pod's own filesystem — only safe with exactly one pod. `s3`: Cloudflare R2 (hosted) or any S3-compatible store (self-host MinIO) — safe with any pod reachable by the bucket. |
| `JOBS_BACKEND` | `inline` \| `pgboss` | `inline` | `inline`: each job is a fire-and-forget in-process call/timer — lost if the pod dies mid-job. `pgboss`: the same work runs as a pg-boss job in Postgres — survives a pod restart, deduped against double billing across replicas. |
| `RATE_LIMIT_BACKEND` | `memory` \| `db` | `memory` | `memory`: per-process `Map`-based counters — an N-pod deployment gives an attacker N× the nominal limit. `db`: shared Postgres-backed windows (`rate_limit_windows`, `login_backoff`), enforced across every pod. |

A single-pod deployment (self-host) can leave everything at its default.
Running more than one pod requires `STORAGE_DRIVER=s3`, `JOBS_BACKEND=pgboss`,
and `RATE_LIMIT_BACKEND=db` — otherwise state silently lives on whichever pod
happened to handle the request, and the next request round-robined to a
different pod sees none of it (lost chunks, double spend, a rate limit that
never bites).

## Topologies

**Self-host (default): one process, `ROLE=all`.** Everything in one
container — HTTP, job processing, cron. `docker-compose.yml` runs this.
Nothing above needs to be touched.

**Hosted / multipod: N `ROLE=web` + 1 `ROLE=worker`, stateless storage/jobs/
rate-limit.** Web pods take HTTP traffic behind a plain round-robin load
balancer — **no sticky sessions**. Session affinity would hide a real bug
(a pod that forgets state when killed) behind "well it always came back to
the same pod" instead of fixing it, so it's deliberately excluded (see
ADR §8). The worker pod does all pg-boss job processing and cron; it exposes
only `/health` (`createHealthOnlyApp`, `src/server/server.ts`) — there is no
other reason for anything to reach it directly.

Both roles read `podId` (a random UUID picked once at process start,
`src/index.ts`) back in `GET /health`'s JSON body and in every response's
`X-Pod-Id` header. That's purely an operational/debugging signal — "which
pod served this" — nothing in the app logic keys off it; two pods serving
the same request are expected to behave identically.

## Verifying a multipod deployment is actually stateless

Config flags describe intent; they don't prove a pod kill mid-request
doesn't lose or duplicate work. `docker-compose.multipod.yml` plus
`scripts/verify-multipod-chaos.ts` is the actual proof: it builds the image,
brings up 2×web + 1×worker + Postgres + MinIO + Traefik, and drives the real
HTTP surface through the load balancer while killing containers mid-flight.

```
docker compose -f docker-compose.multipod.yml --env-file .env.multipod up -d --build
npx tsx scripts/verify-multipod-chaos.ts   # builds, seeds, runs scenarios, tears down
```

(The script manages its own `up`/`down` and a throwaway `.env.multipod`; the
manual `up` line above is only useful if you want to poke at the stack by
hand first.)

Scenarios covered:

1. Eight requests through the LB land on both web pods (no sticky session).
2. Ten chunk uploads fired through the LB while `web-2` is `docker kill`ed
   mid-stream — every chunk the LB accepted (202) lands in the DB exactly
   once (no loss, no duplicate from a client retry hitting the surviving
   pod).
3. A chunk uploaded right before the worker pod is killed is still in the DB
   once the worker restarts (pg-boss job durability — `JOBS_BACKEND=pgboss`
   is the only thing standing between this and a silently dropped job).
4. A rolling recreate of both web pods one at a time (simulating a deploy)
   loses no chunk and still accepts uploads once both are back.
5. Two different web pods asked for the same session detail agree on the
   chunk count (no pod-local cache drift).
6. Alternating uploads between the two web pods trip the shared rate limit
   at the configured threshold — proving the limit is enforced across pods,
   not per-pod (which `RATE_LIMIT_BACKEND=memory` would silently allow).

All scenarios run with `PAID_CALLS_ENABLED=false`; nothing here needs a real
OpenRouter/Groq key or spends real money — chunk persistence and job
durability are the thing under test, not transcription/image quality.

Run this after any change to `ROLE`, `STORAGE_DRIVER`, `JOBS_BACKEND`,
`RATE_LIMIT_BACKEND`, or the chunk-upload/processing path — a green unit
test suite does not exercise an actual pod kill.

This chaos run is what caught a real multipod bug during development:
chunk index used to be a pod-local in-process counter
(`RecordingController`), so two web pods serving the same session could
independently assign the same index to different uploads, hitting
Postgres's unique constraint as a raw unhandled 500. Fixed by moving index
allocation into Postgres itself — one atomic `UPDATE ... RETURNING` per
upload (migration `0050_chunk_index_sequence.sql`,
`SessionManager.allocateChunkIndex`), serialized by the row regardless of
which pod handles the request.

## Verifying self-host (`ROLE=all`, one container) survives a restart

Self-host only has one process, so there's no cross-pod race to prove —
but a `docker restart` mid-recording must still not lose a chunk that was
already accepted (202). `docker-compose.selfhost-restart-verify.yml` plus
`scripts/verify-selfhost-restart.ts` covers this on a throwaway profile
(its own container names/ports/DB — never the live `scenekiln`/
`scenekiln-postgres` containers):

```
npx tsx scripts/verify-selfhost-restart.ts   # builds, seeds, restarts, tears down
```

It uploads a chunk, `docker restart`s the single container, and checks the
chunk is still in the DB once the container comes back, plus that a
follow-up upload still works.
