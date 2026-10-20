import type { PgBoss } from "pg-boss";
import type pg from "pg";
import { SessionManager, chunkIdForIndex } from "../session/session-manager.js";
import { processChunk } from "../pipeline/chunk-processor.js";
import type { ChunkProcessorStaticDeps } from "../session/recording-controller.js";
import { withSessionLock, LOCK_NOT_ACQUIRED } from "./session-lock.js";
import { QUEUES } from "./boss.js";
import type { ProcessRole } from "../config.js";

/**
 * ADR 0001 card 6 gate, extracted so index.ts's two call sites (registering
 * the handler itself, and wiring RecordingController's enqueue callback)
 * share one pure predicate instead of two copies of the same
 * `role === "all" || chunkProcessPortable` condition drifting apart —
 * see this module's top doc comment for the STORAGE_DRIVER=disk vs s3
 * reasoning behind it.
 */

/** Whether this process should register the chunk.process pg-boss handler. ROLE=web never runs job handlers at all (ADR §6); ROLE=worker only once the store is pod-portable. */
export function shouldRegisterChunkProcessHandler(role: ProcessRole, chunkProcessPortable: boolean): boolean {
  return role !== "web" && (role === "all" || chunkProcessPortable);
}

/** Whether this process may enqueue a chunk.process job (vs. falling back to processing inline) — ROLE=web still enqueues (it never runs the handler itself) once the store is pod-portable. */
export function canEnqueueChunkProcess(role: ProcessRole, chunkProcessPortable: boolean): boolean {
  return role === "all" || chunkProcessPortable;
}

export interface ChunkProcessJobData {
  campaignId: string;
  sessionDbId: number;
  chunkIndex: number;
}

export interface ChunkProcessDeps {
  pool: pg.Pool;
  campaignsDir: string;
  podId?: string;
  getProcessorDeps: () => ChunkProcessorStaticDeps;
}

/**
 * ADR §3.1 `chunk.process`: singletonKey `session:<id>:chunk:<index>` (dedup
 * of the *same* chunk) plus `withSessionLock` (mutual exclusion across
 * *different* chunks of the *same* session — see session-lock.ts's doc
 * comment for why the queue's own singleton policy isn't enough by itself).
 *
 * First-cut scope (the project decision, 2026-09-25 card comment thread):
 * `chunk.process` was restricted to the `ROLE=all` self-host process only,
 * since audio files were read from local disk by `chunk-processor.ts` and
 * that wasn't yet pod-portable (S15 in the ADR's state inventory). Card 6
 * (`withReadableFile`/`withReadableFiles` in read-through.ts) made the
 * pipeline read audio/artifacts through the ObjectStore instead of the
 * filesystem directly, so `index.ts` now lifts this restriction whenever
 * the configured store is pod-portable (STORAGE_DRIVER=s3, not the
 * DiskObjectStore default) — any `ROLE=worker`/`all` pod can then register
 * this handler and correctly process a chunk uploaded to a *different* pod.
 * With STORAGE_DRIVER=disk (still the default), the restriction stands:
 * audio still lives only on the pod that received the upload.
 *
 * Builds a scratch `SessionManager` via `loadForProcessing()` rather than
 * reusing whichever `SessionManager` the process's own `SessionRegistry`
 * might already have loaded for this campaign — the two would otherwise be
 * two independent copies of the same session's chunk/scene state (a
 * `chunk.process` job and the still-in-flight `RecordingController` queue
 * writing at once, during the `JOBS_BACKEND=inline`→`pgboss` transition
 * window) racing each other's persisted state instead of just racing the
 * lock. Since ADR §5's NOTIFY (card 4, merged) already re-reads state from
 * DB on every writer's change, the registry's own instance picks the write
 * up the normal way once this job's `processChunk()` call persists it —
 * no direct handoff between the two instances is needed.
 */
export async function registerChunkProcess(boss: PgBoss, deps: ChunkProcessDeps): Promise<void> {
  await boss.createQueue(QUEUES.chunkProcess, { policy: "singleton", retryLimit: 3, retryDelay: 30, retryBackoff: true, expireInSeconds: 600 });
  await boss.work<ChunkProcessJobData>(QUEUES.chunkProcess, async ([job]) => {
    const { campaignId, sessionDbId, chunkIndex } = job.data;
    const ran = await withSessionLock(deps.pool, sessionDbId, async () => {
      const processorDeps = deps.getProcessorDeps();
      const session = await SessionManager.loadForProcessing(deps.pool, deps.campaignsDir, campaignId, sessionDbId, deps.podId, processorDeps.objectStore);
      const chunk = session.getChunk(chunkIdForIndex(chunkIndex));
      if (!chunk) {
        console.warn(`[chunk.process] session ${sessionDbId} chunk ${chunkIndex} not found; nothing to process (likely a stale job after the chunk/session was deleted)`);
        return;
      }
      await processChunk({ ...processorDeps, session, dirs: session.activeDirs!, jobId: job.id }, chunk);
      // processChunk's session.updateChunk()/setStatus() calls schedule a
      // debounced DB write (session-manager.ts's schedule()/lastWrite
      // chain) rather than writing inline — without this, the handler (and
      // therefore the pg-boss job) could report "completed" before the
      // chunk's final status/transcript actually landed in Postgres, which
      // both races enqueueChunkProcess()'s poll-to-completion caller and
      // risks losing the write entirely if the process exits right after.
      await session.flush();
    });
    if (ran === LOCK_NOT_ACQUIRED) {
      // Another pod's job (or this pod's own inline queue, mid-transition)
      // holds the session lock — let pg-boss's retry/backoff give it time
      // to finish rather than treating "someone else has it" as a failure.
      throw new Error(`Session ${sessionDbId} is locked by another chunk.process run; will retry`);
    }
  });
}

/**
 * ADR 0001 card 3 step 3 (see the module doc comment for the ROLE=all vs.
 * S3-portable scoping): `RecordingController.drainQueue()` needs the same
 * "one chunk at a time, in order" contract it had with the in-process
 * `processChunk()` call it's replacing — the queue's own singleton policy
 * dedups a *retried* job, it does not make the *caller* wait for the job to
 * actually finish. This polls the job to a terminal state so `busy`/
 * `pendingChunkIds` (which callers rely on to refuse "start a new session"/
 * "delete this session" while a chunk is still in flight) stay accurate.
 * Polling by job id already works fine cross-pod (boss.getJobById just
 * reads shared Postgres state) — a NOTIFY-driven completion signal instead
 * of polling would only be a latency optimization, not a correctness fix.
 */
export async function enqueueChunkProcess(boss: PgBoss, data: ChunkProcessJobData, pollIntervalMs = 500): Promise<void> {
  const jobId = await boss.send(QUEUES.chunkProcess, data, { singletonKey: `session:${data.sessionDbId}:chunk:${data.chunkIndex}` });
  if (!jobId) return; // singleton collision: an identical job is already queued/active — that one owns completion.
  for (;;) {
    const job = await boss.getJobById(QUEUES.chunkProcess, jobId);
    if (!job || job.state === "completed" || job.state === "cancelled") return;
    if (job.state === "failed") {
      // Already surfaced via handleFailure()'s session.updateChunk / the
      // job's own console.error — this loop's only remaining job is to stop
      // blocking the caller, not to re-throw (the queue design elsewhere,
      // e.g. drainQueue's own try/catch around the old inline call, never
      // treated a per-chunk failure as fatal to the caller either).
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
}
