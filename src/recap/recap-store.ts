import path from "node:path";
import type pg from "pg";
import type { RecapRecord } from "../types.js";
import { getRecapSessionContext, recoverInterruptedRecaps, updateRecapRecord } from "../session/session-manager.js";
import { computeRecapEligibility, type RecapEligibilityConfig } from "./eligibility.js";
import { generateRecap, RecapGenerationError, type RecapGeneratorDeps } from "./recap-generator.js";
import { config } from "../config.js";
import { PRICE_LIST } from "../costs/price-list.js";
import type { SpendGate } from "../identity/edition.js";
import { InsufficientBalanceError } from "../billing/ledger.js";
import { openPaidOperation, type PaidOperation } from "../billing/paid-operation.js";

export interface RecapManifestSlide {
  imageUrl: string;
  caption: string;
  startMs: number;
  durationMs: number;
  /** This slide's own audio clip (per-segment recaps), or the shared whole-recap file for legacy recaps generated before per-segment audio. Absent when this segment's synthesis permanently failed — the slide shows silently instead. */
  audioUrl?: string;
}

export interface RecapManifest {
  status: RecapRecord["status"];
  /** Legacy only: the shared whole-recap audio file (pre per-segment-audio recaps) — the player falls back to this single <audio> element when set. Per-segment recaps instead carry one audioUrl per slide. */
  audioUrl?: string;
  durationMs?: number;
  slides?: RecapManifestSlide[];
  error?: string;
  imageCount?: number;
  estimatedCostUsd?: number;
  paidCallsEnabled?: boolean;
}

export function estimateRecapCostUsd(imageCount: number, secondsPerImage = 7): number | undefined {
  if (imageCount <= 0) return undefined;
  const scriptMicros =
    (PRICE_LIST.recapScriptLlmInputTokensPerImage / 1_000_000) * PRICE_LIST.llmInputPerMillionTokensMicros +
    (PRICE_LIST.recapScriptLlmOutputTokensPerImage / 1_000_000) * PRICE_LIST.llmOutputPerMillionTokensMicros;
  const audioMicros = secondsPerImage * PRICE_LIST.ttsPerSecondAudioMicros;
  const totalMicros = Math.ceil((scriptMicros + audioMicros) * imageCount);
  return totalMicros > 0 ? Math.max(0.01, Math.round((totalMicros / 1_000_000) * 100) / 100) : undefined;
}


function mediaUrl(key: string): string {
  return `/media/${key}`;
}

/**
 * Owns the "trigger generation / poll status / fetch manifest" flow the
 * recap API exposes (see src/recap/recap-generator.ts for the actual
 * synthesis). One in-memory in-flight map dedups concurrent requests for
 * the same session — a rapid double-click on the Recap button must not
 * fire two TTS calls (the cache in the persisted record only protects
 * against a *second, later* request; two requests racing before the first
 * one has written READY would otherwise both synthesize).
 */
export class RecapStore {
  private inFlight = new Map<string, Promise<RecapRecord>>();

  constructor(
    private readonly pool: pg.Pool,
    private readonly campaignsDir: string,
    private readonly deps: Omit<RecapGeneratorDeps, "pool" | "campaignsDir">,
    private readonly eligibility: RecapEligibilityConfig,
    /** ADR 0001 card 3: when set, trigger() enqueues a `recap.generate` pg-boss job instead of running generateRecap in-process — see index.ts's JOBS_BACKEND wiring. */
    private readonly enqueue?: (campaignId: string, sessionId: string) => Promise<void>,
    /** MR-05: bills each generation to the campaign owner. Unset = ungated (tests). */
    private readonly spendGate?: SpendGate,
  ) {}

  private key(campaignId: string, sessionId: string): string {
    return `${campaignId}/${sessionId}`;
  }

  /** Throws InsufficientBalanceError before any provider call when the owner's balance can't cover this recap's reserve. */
  private openPaid(campaignId: string, imageCount: number): Promise<PaidOperation> {
    return openPaidOperation(this.spendGate, this.pool, campaignId, "recap", config.recapReserveBaseUsd + config.recapReservePerImageUsd * imageCount);
  }

  private generate(campaignId: string, sessionId: string, paid: PaidOperation): Promise<RecapRecord> {
    return paid.run(() => generateRecap({ ...this.deps, pool: this.pool, campaignsDir: this.campaignsDir }, campaignId, sessionId));
  }

  /** Marks recaps abandoned mid-generation by a process restart as retryable. */
  async recoverInterrupted(): Promise<number> {
    return recoverInterruptedRecaps(this.pool);
  }

  /** Trigger (idempotent): returns the current/started record without blocking on synthesis — the caller polls status separately. */
  async trigger(campaignId: string, sessionId: string): Promise<{ status: RecapRecord["status"] }> {
    const context = await getRecapSessionContext(this.pool, this.campaignsDir, campaignId, sessionId);
    if (!context) throw new RecapGenerationError("Session not found.", false);
    if (context.recap?.status === "READY") return { status: "READY" };

    const { recapEligible, imageCount } = computeRecapEligibility(context.chunks, this.eligibility);
    if (!recapEligible) {
      throw new RecapGenerationError("This session does not have enough captioned images for a recap.", false);
    }

    const key = this.key(campaignId, sessionId);
    if (this.enqueue) {
      // Balance preflight so the caller gets its 402 now; the job reserves again for the real run (generateNow).
      await (await this.openPaid(campaignId, imageCount)).release();
      // pg-boss owns dedup via the queue's singleton policy — no local inFlight bookkeeping needed on this path.
      await this.enqueue(campaignId, sessionId);
      return { status: context.recap?.status ?? "PENDING" };
    }
    if (!this.inFlight.has(key)) {
      const paid = await this.openPaid(campaignId, imageCount);
      if (this.inFlight.has(key)) {
        await paid.release();
      } else {
        const job = this.generate(campaignId, sessionId, paid).finally(() => this.inFlight.delete(key));
        this.inFlight.set(key, job);
        // Fire-and-forget from the caller's perspective (async job, per the API task's requirement); surface failures via status polling, not by rejecting this call.
        job.catch(() => undefined);
      }
    }
    return { status: context.recap?.status ?? "PENDING" };
  }

  /**
   * ADR 0001 card 3 (recap.generate pg-boss job): runs generation and
   * awaits it, unlike trigger() which is deliberately fire-and-forget for
   * the HTTP caller. Shares the same eligibility check and `inFlight` dedup
   * map as trigger() — a pg-boss job racing an HTTP-triggered generation
   * for the same session still only synthesizes once.
   */
  async generateNow(campaignId: string, sessionId: string): Promise<RecapRecord> {
    const context = await getRecapSessionContext(this.pool, this.campaignsDir, campaignId, sessionId);
    if (!context) throw new RecapGenerationError("Session not found.", false);
    if (context.recap?.status === "READY") return context.recap;

    const { recapEligible, imageCount } = computeRecapEligibility(context.chunks, this.eligibility);
    if (!recapEligible) {
      throw new RecapGenerationError("This session does not have enough captioned images for a recap.", false);
    }

    const key = this.key(campaignId, sessionId);
    let job = this.inFlight.get(key);
    if (!job) {
      let paid: PaidOperation;
      try {
        paid = await this.openPaid(campaignId, imageCount);
      } catch (err) {
        // Balance ran out between trigger and job pickup: a visible terminal state, not a pg-boss retry loop.
        if (!(err instanceof InsufficientBalanceError)) throw err;
        return updateRecapRecord(this.pool, context.dbId, { status: "FAILED", error: err.message });
      }
      job = this.inFlight.get(key);
      if (job) {
        await paid.release();
      } else {
        job = this.generate(campaignId, sessionId, paid).finally(() => this.inFlight.delete(key));
        this.inFlight.set(key, job);
      }
    }
    return job;
  }

  /** Poll status only — cheap, single-row read. */
  async status(campaignId: string, sessionId: string): Promise<{ status: RecapRecord["status"] | "NOT_REQUESTED"; error?: string }> {
    const context = await getRecapSessionContext(this.pool, this.campaignsDir, campaignId, sessionId);
    if (!context?.recap) return { status: "NOT_REQUESTED" };
    return { status: context.recap.status, error: context.recap.error };
  }

  /** Full manifest for a READY recap; also usable mid-generation to show partial state (status only, no slides yet). */
  async manifest(campaignId: string, sessionId: string): Promise<RecapManifest | undefined> {
    const context = await getRecapSessionContext(this.pool, this.campaignsDir, campaignId, sessionId);
    if (!context) return undefined;
    const recap = context.recap;
    const { imageCount } = computeRecapEligibility(context.chunks, this.eligibility);
    const estimatedCostUsd = estimateRecapCostUsd(imageCount);
    const paidCallsEnabled = config.paidCallsEnabled;

    if (!recap) {
      return {
        status: "PENDING" as RecapRecord["status"],
        imageCount,
        estimatedCostUsd,
        paidCallsEnabled,
      };
    }

    if (recap.status !== "READY" || !recap.segments) {
      return {
        status: recap.status,
        error: recap.error,
        imageCount,
        estimatedCostUsd,
        paidCallsEnabled,
      };
    }


    const chunksById = new Map(context.chunks.map((c) => [c.id, c]));
    const isLegacySharedAudio = recap.audioPath !== undefined;
    if (isLegacySharedAudio) {
      const slides: RecapManifestSlide[] = recap.segments
        .filter((s) => s.imagePath && s.startMs !== undefined && s.durationMs !== undefined)
        .map((s) => ({
          imageUrl: mediaUrl(`${campaignId}/sessions/${sessionId}/images/${path.basename(s.imagePath!)}`),
          caption: chunksById.get(s.chunkId)?.recapCaption ?? s.text,
          startMs: s.startMs!,
          durationMs: s.durationMs!,
        }));
      return { status: "READY", audioUrl: mediaUrl(recap.audioPath!), durationMs: recap.durationMs, slides, paidCallsEnabled };
    }

    // Per-segment recap: each slide carries its own audio clip; slide start
    // offsets are cumulative sums of the segments' own durations (no shared
    // timeline to derive them from — see card 2).
    let cursor = 0;
    const slides: RecapManifestSlide[] = [];
    for (const s of recap.segments) {
      const durationMs = s.durationMs ?? 0;
      if (s.imagePath) {
        slides.push({
          imageUrl: mediaUrl(`${campaignId}/sessions/${sessionId}/images/${path.basename(s.imagePath)}`),
          caption: chunksById.get(s.chunkId)?.recapCaption ?? s.text,
          startMs: cursor,
          durationMs,
          audioUrl: s.audioKey ? mediaUrl(s.audioKey) : undefined,
        });
      }
      cursor += durationMs;
    }

    return { status: "READY", durationMs: recap.durationMs, slides, paidCallsEnabled };

  }
}
