import type { SessionManager } from "./session-manager.js";
import { SessionOperationError } from "./session-manager.js";
import { processChunk, type ChunkProcessorDeps } from "../pipeline/chunk-processor.js";
import type { ChunkRecord } from "../types.js";
import type { ObjectStore } from "../storage/object-store.js";
import { writeAndClaimChunk } from "./chunk-ingest.js";

/** Everything processChunk needs except `session`/`dirs`, which RecordingController supplies itself at drain time. */
export type ChunkProcessorStaticDeps = Omit<ChunkProcessorDeps, "session" | "dirs">;

export interface RecordingControllerOptions {
  /**
   * Resolves the campaign's current SessionManager on every call instead of
   * capturing one instance at construction time — SessionRegistry.evictIfIdle()
   * can drop and later recreate the campaign's SessionManager (once it has no
   * active session and no SSE subscribers) while this controller, keyed
   * separately by campaignId in index.ts's `controllers` map, stays alive
   * across that eviction. A captured instance would go stale the moment
   * evictIfIdle() replaces it, permanently disagreeing with
   * activeCampaignId/sessionId and 409ing every subsequent request until a
   * process restart. Reading through the registry on each call makes that
   * desync impossible by construction.
   */
  getSession: () => SessionManager;
  getProcessorDeps: () => ChunkProcessorStaticDeps;
  /**
   * ADR 0001 card 3 step 3: when set (JOBS_BACKEND=pgboss), drainQueue()
   * enqueues a `chunk.process` pg-boss job instead of calling processChunk()
   * in-process — the job handler (chunk-process-job.ts) does the actual
   * transcribe/analyze/image work against a fresh DB-loaded SessionManager,
   * guarded by session-lock.ts's per-session advisory lock instead of this
   * queue's own single-threaded drain loop. Unset (JOBS_BACKEND=inline,
   * default) keeps today's exact in-process behaviour.
   */
  enqueueChunkProcess?: (chunkIndex: number) => Promise<void>;
  /** Audio bytes are written through this synchronously, before any DB write happens (design doc §8 risk 2) — for the disk driver this produces the identical file at the identical location as before (root=campaignsDir), so no data movement. Optional for back-compat with existing tests that write straight to `dirs.audio` via fs; omit both this and campaignsDir together to fall back to plain fs.writeFile. */
  objectStore?: ObjectStore;
  /** Needed alongside objectStore to derive the store key (path relative to campaignsDir) from the chunk's absolute audio path. */
  campaignsDir?: string;
  /** No heartbeat within this window is treated as "the browser tab is gone" and clears the recording flag. */
  heartbeatTimeoutMs?: number;
  /** Paused tabs may be heavily timer-throttled by browsers; retain their session ownership for this longer window. */
  pausedHeartbeatTimeoutMs?: number;
  /**
   * ADR 0001 session-lifecycle card, step 3: when true, the DB-backed
   * session-watchdog job (src/jobs/session-watchdog-job.ts) owns
   * disconnect/timeout decisions from game_sessions.lifecycle (20s
   * DISCONNECTED grace, then a 10-minute real timeout) — this in-process
   * heartbeat watchdog must not race it by hard-stopping the recording at
   * the old 20s mark. When true, the controller still tracks heartbeats
   * (setHeartbeatAt keeps firing) and uses a 12-minute local fallback only
   * if the DB watchdog has not ended an abandoned recording. Default false
   * preserves the short in-process timeout.
   */
  lifecycleWatchdogOwnsDisconnect?: boolean;
  /** Last-resort timeout if the DB watchdog does not end an abandoned recording. */
  safetyHeartbeatTimeoutMs?: number;
  /** Called once drainQueue() completes all processing and the queue becomes empty (PIPE-02). */
  onQueueDrained?: (session: SessionManager) => void;
}

/**
 * Owns the "one active recording at a time" state machine and the sequential
 * processing queue, driven entirely by HTTP calls from the browser tab that's
 * actually running MediaRecorder (there is no server-side capture process
 * anymore — see public/control/index.html for the client side).
 *
 * Recording is considered live only while the browser keeps sending
 * heartbeats; if they stop arriving (tab closed, refreshed, crashed, lost
 * network) a watchdog clears the flag on its own so a session can never get
 * stuck reporting "recording" forever.
 */
export class RecordingController {
  private readonly queue: ChunkRecord[] = [];
  private draining = false;
  /** Chunk ids currently queued or actively processing — guards retryChunk() against enqueuing the same chunk twice while a previous attempt hasn't settled yet. */
  private readonly pendingChunkIds = new Set<string>();

  private heartbeatTimer?: NodeJS.Timeout;
  /** True whenever armHeartbeat() has run and hasn't been cleared — guards duplicate beginRecording() calls independently of the timeout handle. */
  private heartbeatArmed = false;
  private readonly heartbeatTimeoutMs: number;
  private readonly pausedHeartbeatTimeoutMs: number;

  private tickTimer?: NodeJS.Timeout;
  private chunkStartedAt = Date.now();

  /** Wall-clock ms this pause began (Date.now()), set only while paused — used to offset chunkStartedAt on resume so paused time is never counted as chunk-elapsed. */
  private pauseStartedAt?: number;

  /** Wall-clock ms the current recording segment (since begin/resume) started — distinct from chunkStartedAt, which resets on every chunk cut. Flushed into session.addRecordedSeconds() at each pause/stop boundary so recordedSeconds accumulates real recording time only, never paused time. */
  private segmentStartedAt?: number;

  /** Adds elapsed time since segmentStartedAt to the session's recordedSeconds total, then clears the segment marker — call at every point recording stops accruing (pause, stop). A no-op if no segment is open (e.g. stopRecording() called twice). */
  private flushRecordedSeconds() {
    if (this.segmentStartedAt === undefined) return;
    const elapsedSeconds = (Date.now() - this.segmentStartedAt) / 1000;
    this.segmentStartedAt = undefined;
    this.opts.getSession().addRecordedSeconds(elapsedSeconds);
  }

  constructor(private readonly opts: RecordingControllerOptions) {
    this.heartbeatTimeoutMs = opts.heartbeatTimeoutMs ?? 20_000;
    // Browsers throttle timers in an inactive tab, especially while capture is
    // paused. Keep the watchdog (so a closed tab still self-heals), but give a
    // deliberate pause enough time to resume rather than falsely stopping it.
    this.pausedHeartbeatTimeoutMs = opts.pausedHeartbeatTimeoutMs ?? 300_000;
  }

  /** True while a new session start/continue or a session delete must be refused. */
  get busy(): boolean {
    return this.opts.getSession().snapshot().recording || this.draining || this.queue.length > 0;
  }

  /**
   * Called once the browser's MediaRecorder is actually capturing for this
   * exact session. Also doubles as the rehydration path after a process
   * restart (ADR 0001 §4.1 S1): a fresh RecordingController's timers are
   * never armed even when the DB row it just loaded says `recording: true`
   * (the previous process died before it could persist otherwise), so a
   * client reconnecting and re-announcing "recording started" must be
   * allowed to (re-)arm this controller's timers rather than being told
   * "already recording" — the 409 guard only fires when *this* controller's
   * own timer is already armed, i.e. a genuine duplicate call in-process.
   *
   * UX-B1: in DB-watchdog mode a dead tab can leave heartbeatArmed true
   * until the watchdog ends the session. A synced DISCONNECTED state permits
   * resume, while ACTIVE still rejects a second tab.
   */
  beginRecording(campaignId: string, sessionId: string) {
    const session = this.opts.getSession();
    if (session.activeCampaignId !== campaignId || session.sessionId !== sessionId) {
      throw new SessionOperationError("Session is not the currently active session", 409);
    }
    if (this.heartbeatArmed && session.lifecycleState === "ACTIVE") {
      throw new SessionOperationError("Already recording", 409);
    }
    session.setRecording(true);
    session.setStatus("RECORDING");
    session.resumeAutoPauseScan();
    session.markRecordingStarted();
    this.chunkStartedAt = Date.now();
    this.segmentStartedAt = Date.now();
    this.armTick();
    this.armHeartbeat();
  }

  /** Browser announcing a clean stop, a manual /api/session/stop call, or the heartbeat watchdog firing. */
  stopRecording() {
    this.clearHeartbeat();
    this.clearTick();
    this.flushRecordedSeconds();
    const session = this.opts.getSession();
    if (session.snapshot().recording) session.setRecording(false);
    this.pauseStartedAt = undefined;
    session.setPausedAt(undefined);
    if (this.queue.length === 0 && !this.draining) {
      session.setStatus("IDLE");
    }
  }

  /**
   * Freezes capture without emitting a chunk: stops the tick timer (so
   * `chunkElapsedSeconds` stops advancing) but deliberately leaves the
   * heartbeat watchdog armed — the client keeps sending heartbeats while
   * paused, and `recording`/`busy` stay true so the session can't be
   * abandoned or restarted from under the paused tab.
   */
  pauseRecording() {
    const session = this.opts.getSession();
    if (!session.snapshot().recording) {
      throw new SessionOperationError("Not currently recording", 409);
    }
    if (session.snapshot().status === "PAUSED") {
      throw new SessionOperationError("Already paused", 409);
    }
    this.clearTick();
    this.pauseStartedAt = Date.now();
    this.flushRecordedSeconds();
    session.setPausedAt(new Date().toISOString());
    session.setStatus("PAUSED");
    this.armHeartbeat();
  }

  /** Resumes the same chunk segment: offsets chunkStartedAt by however long the pause lasted so paused time never counts toward chunkElapsedSeconds, then re-arms the tick timer. */
  resumeRecording() {
    const session = this.opts.getSession();
    if (session.snapshot().status !== "PAUSED") {
      throw new SessionOperationError("Not currently paused", 409);
    }
    const pausedMs = this.pauseStartedAt !== undefined ? Date.now() - this.pauseStartedAt : 0;
    this.chunkStartedAt += pausedMs;
    this.pauseStartedAt = undefined;
    this.segmentStartedAt = Date.now();
    session.setPausedAt(undefined);
    session.setStatus("RECORDING");
    // Card 4 step 5: a resume (manual or from the "Продолжить" auto-pause
    // prompt) resets the silent/off-topic streak scan window — chunks from
    // before this point must never immediately re-trigger auto-pause.
    session.resumeAutoPauseScan();
    this.armTick();
    this.armHeartbeat();
  }

  /** Resets the watchdog; a no-op if nothing is currently recording (e.g. a heartbeat arriving just after Stop). */
  heartbeat() {
    if (this.opts.getSession().snapshot().recording) this.armHeartbeat();
  }

  private armHeartbeat() {
    this.clearHeartbeat();
    this.heartbeatArmed = true;
    this.opts.getSession().setHeartbeatAt(new Date().toISOString());
    // The DB watchdog owns the normal timeout; this timer only covers a
    // stalled watchdog after its ten-minute disconnect window has passed.
    if (this.opts.lifecycleWatchdogOwnsDisconnect) {
      this.heartbeatTimer = setTimeout(() => {
        const expiredTimer = this.heartbeatTimer;
        void this.opts.getSession().syncLifecycleFromDb(() => this.stopRecording()).then(() => {
          if (this.heartbeatTimer !== expiredTimer) return;
          const session = this.opts.getSession();
          if (session.lifecycleState === "ENDED") return;
          this.onHeartbeatTimeout();
          session.endSession("heartbeat safety timeout");
        }).catch((error) => console.error("Recording safety timeout failed:", error));
      }, this.opts.safetyHeartbeatTimeoutMs ?? 12 * 60_000);
      return;
    }
    const timeoutMs = this.opts.getSession().snapshot().status === "PAUSED"
      ? this.pausedHeartbeatTimeoutMs
      : this.heartbeatTimeoutMs;
    this.heartbeatTimer = setTimeout(() => this.onHeartbeatTimeout(), timeoutMs);
  }

  private clearHeartbeat() {
    this.heartbeatArmed = false;
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private onHeartbeatTimeout() {
    this.heartbeatTimer = undefined;
    this.opts.getSession().log(
      "Recording stopped: no heartbeat from the browser tab (closed, refreshed, or lost connection)",
      "warn",
    );
    this.stopRecording();
  }

  private armTick() {
    this.clearTick();
    this.tickTimer = setInterval(() => {
      this.opts.getSession().setChunkElapsedSeconds(Math.floor((Date.now() - this.chunkStartedAt) / 1000));
    }, 1000);
  }

  private clearTick() {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = undefined;
    }
  }

  /** Moves an uploaded chunk blob into the session's audio dir and enqueues it for the usual transcribe/analyze/image pipeline. */
  async uploadChunk(campaignId: string, sessionId: string, buffer: Buffer, contentType?: string, localId?: string): Promise<{ chunkId: string }> {
    const session = this.opts.getSession();
    const dirs = session.activeDirs;
    if (!dirs || session.activeCampaignId !== campaignId || session.sessionId !== sessionId) {
      throw new SessionOperationError("Session is not the currently active session", 409);
    }

    // The database is the source of truth for a browser retry, including
    // retries sent to a fresh controller after a process restart.
    if (localId) {
      const existingChunkId = await session.findChunkIdByLocalId(localId);
      if (existingChunkId) return { chunkId: existingChunkId };
    }

    // Index comes from the DB, not an in-process counter (ADR 0001 card 8
    // chaos e2e caught two web pods racing to the same index — see
    // SessionManager.allocateChunkIndex's doc comment / migration 0050).
    const index = await session.allocateChunkIndex();
    // Audio bytes are written before any DB write (design doc §8 risk 2) —
    // losing the DB connection mid-chunk must never lose already-written audio.
    const claimed = await writeAndClaimChunk(session, index, buffer, contentType, localId, {
      objectStore: this.opts.objectStore,
      campaignsDir: this.opts.campaignsDir,
    });
    if (!claimed.created) return { chunkId: claimed.chunkId };
    const chunk = session.getChunk(claimed.chunkId)!;
    session.log(`Audio chunk received: ${chunk.id}`);
    this.chunkStartedAt = Date.now();
    // A successful upload is itself proof the browser is still recording.
    if (session.snapshot().recording) this.armHeartbeat();

    this.enqueue(chunk);
    return { chunkId: chunk.id };
  }

  /** Queues a chunk id for processing, ignoring a request already queued or actively processing — see retryChunk(). */
  private enqueue(chunk: ChunkRecord) {
    if (this.pendingChunkIds.has(chunk.id)) return;
    this.pendingChunkIds.add(chunk.id);
    this.queue.push(chunk);
    void this.drainQueue();
  }

  /**
   * Re-queues a failed chunk for processing. Deduplicated against anything
   * already queued or currently being processed for the same chunk id, so
   * repeated Retry clicks (e.g. while a previous attempt is still running)
   * can't stack up multiple redundant runs against the same mutable chunk —
   * including duplicate image regeneration that would otherwise overwrite
   * the same file for no reason. Returns whether this call actually queued
   * a new attempt, so callers can show clear "already in progress" feedback
   * instead of silently doing nothing.
   */
  async retryChunk(chunkId: string): Promise<{ queued: boolean }> {
    const chunk = this.opts.getSession().getChunk(chunkId);
    if (!chunk) throw new Error(`Unknown chunk: ${chunkId}`);
    if (this.pendingChunkIds.has(chunkId)) return { queued: false };
    this.enqueue(chunk);
    return { queued: true };
  }

  private async drainQueue() {
    if (this.draining) return;
    this.draining = true;
    const session = this.opts.getSession();
    while (this.queue.length > 0) {
      const chunk = this.queue.shift()!;
      // F13: surface backlog depth (chunks waiting behind whatever is
      // currently processing) so a stall's downstream impact is visible
      // instead of only ever showing the current stage with no queue signal.
      session.setQueueDepth(this.queue.length);
      const dirs = session.activeDirs;
      if (!dirs) { this.pendingChunkIds.delete(chunk.id); continue; }
      if (this.opts.enqueueChunkProcess) {
        // pg-boss now owns sequencing for this chunk (its per-chunk
        // singletonKey plus session-lock.ts's advisory lock — see
        // RecordingControllerOptions.enqueueChunkProcess's doc comment), so
        // this loop doesn't wait for the job to finish before moving on;
        // `pendingChunkIds` only needs to prevent the *same* chunk being
        // enqueued twice by this process's own queue, which the delete
        // right after send() already covers (a genuine duplicate job send
        // is itself deduped by pg-boss's singletonKey).
        try {
          await this.opts.enqueueChunkProcess(chunk.index);
        } catch (err) {
          session.log(`Failed to enqueue chunk.process for ${chunk.id}: ${err instanceof Error ? err.message : String(err)}`, "error");
        } finally {
          this.pendingChunkIds.delete(chunk.id);
        }
        continue;
      }
      try {
        await processChunk({ ...this.opts.getProcessorDeps(), session, dirs }, chunk);
      } finally {
        this.pendingChunkIds.delete(chunk.id);
      }
    }
    session.setQueueDepth(0);
    this.draining = false;
    this.opts.onQueueDrained?.(session);
    // If the DM paused while this chunk was still draining, PAUSED must win —
    // don't let the queue-drain completion flip status back to RECORDING/READY
    // out from under an active pause.
    if (session.snapshot().status === "PAUSED") return;
    session.setStatus(session.snapshot().recording ? "RECORDING" : "READY");
  }
}
