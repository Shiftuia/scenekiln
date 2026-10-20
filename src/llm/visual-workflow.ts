import { randomUUID } from "node:crypto";
import { CampaignManager, isVisualReady } from "../campaign/campaign-manager.js";
import type { CampaignCharacter } from "../types.js";

export type GeneratedVisual = { visual: string; anchor?: string };

/** One campaign worker coalesces saves; only a captured revision can commit. */
export class VisualWorkflow {
  private running = new Map<string, Promise<void>>();
  private pending = new Set<string>();
  private attempts = new Map<string, number>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private campaign: CampaignManager,
    private generate: (campaign: Awaited<ReturnType<CampaignManager["getCampaign"]>>, character: CampaignCharacter) => Promise<GeneratedVisual>,
    private retryDelayMs = 5000,
    /** ADR 0001 card 3: when set, queue() enqueues a `visual.character` pg-boss job instead of running the in-process attempts/timers loop below — see index.ts's JOBS_BACKEND wiring. */
    private readonly enqueueJob?: (campaignId: string) => Promise<void>,
  ) {
    campaign.on("visual-input", this.queue);
  }

  queue = (id: string): void => {
    if (this.enqueueJob) {
      // pg-boss's singleton queue policy owns dedup/retry on this path — fire-and-forget like the inline path's own queue().
      void this.enqueueJob(id).catch((error) => console.error("[visual-workflow]", id, error));
      return;
    }
    this.pending.add(id);
    if (this.running.has(id)) return;
    const job = this.run(id).catch(error => {
      console.error("[visual-workflow]", id, error);
    }).finally(() => {
      this.running.delete(id);
      if (this.pending.has(id)) this.queue(id);
    });
    this.running.set(id, job);
  };

  async idle(id: string): Promise<void> {
    while (this.running.has(id)) await this.running.get(id);
  }

  async retry(id: string): Promise<void> {
    const data = await this.campaign.getCampaign(id);
    for (const c of data.characters.filter(c => c.visualStatus === "failed")) {
      const key = this.key(id, c);
      this.attempts.delete(key);
      const timer = this.timers.get(key);
      if (timer) clearTimeout(timer);
      this.timers.delete(key);
    }
    // Failed entries with an exhausted budget become eligible again. On the
    // pgboss path this only enqueues — the job runs async, so the caller
    // sees "generating" on the next readiness poll rather than the finished
    // result synchronously (pg-boss's own retry/backoff replaces the
    // attempts/timers budget reset above for jobs already in flight).
    this.queue(id);
    if (this.enqueueJob) return;
    await this.idle(id);
  }

  private key(id: string, c: CampaignCharacter) { return id + "/" + c.id + "/" + (c.visualRevision ?? 0); }

  private async run(id: string): Promise<void> {
    do {
      this.pending.delete(id);
      const data = await this.campaign.getCampaign(id);
      for (const c of data.characters) {
        if (isVisualReady(c)) continue;
        const key = this.key(id, c);
        const attempt = this.attempts.get(key) ?? 0;
        if (attempt >= 3 || this.timers.has(key)) continue;
        const captured = await this.campaign.beginVisual(id, c.id);
        if (!captured) continue;
        const capturedKey = this.key(id, captured);
        this.attempts.set(capturedKey, attempt + 1);
        try {
          const generated = await this.generate(data, captured);
          if (!generated.visual.trim()) throw new Error("Empty appearance response");
          const committed = await this.campaign.finishVisual(id, c.id, captured.visualRevision!, generated);
          if (!committed) this.pending.add(id);
          this.attempts.delete(capturedKey);
        } catch (error) {
          const errorId = randomUUID();
          console.error("[visual-workflow]", errorId, error);
          const retryAt = attempt < 2 ? new Date(Date.now() + this.retryDelayMs).toISOString() : undefined;
          // UX review §B4: storing the opaque errorId instead of the
          // real message (e.g. PaidCallsDisabledError's explanation) is exactly
          // what left the GM staring at generic "preparing" text with no way
          // to tell why — the pg-boss job path (visual-character-job.ts) never
          // had this problem since it stores error.message directly.
          const message = error instanceof Error ? error.message : String(error);
          const committed = await this.campaign.finishVisual(id, c.id, captured.visualRevision!, { error: message, retryAt });
          if (!committed) { this.pending.add(id); continue; }
          if (retryAt) {
            const timer = setTimeout(() => {
              this.timers.delete(capturedKey);
              this.queue(id);
            }, this.retryDelayMs);
            timer.unref();
            this.timers.set(capturedKey, timer);
          }
        }
      }
    } while (this.pending.has(id));
  }

  close(): void {
    this.campaign.off("visual-input", this.queue);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
