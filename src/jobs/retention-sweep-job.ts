import type { PgBoss } from "pg-boss";
import type pg from "pg";
import type { ObjectStore } from "../storage/object-store.js";
import type { CampaignGraphManager } from "../facts/graph-manager.js";
import type { EntityCardManager } from "../cards/card-manager.js";
import type { BillingLedger } from "../billing/ledger.js";
import { sweepExpiredRecapAudio } from "../recap/retention.js";
import { sweepExpiredTranscripts } from "../session/transcript-retention.js";
import { purgeSessionPermanently } from "../session/session-manager.js";
import { sweepExpiredCapReservations } from "../costs/spend-reservation.js";
import { QUEUES } from "./boss.js";

/** Card requirement, not user-configurable like recap/transcript retention (config.ts) — "восстановление одной кнопкой в течение 30 дней" is the product promise, changing it would silently break that guarantee. */
const SESSION_TRASH_RETENTION_DAYS = 30;

/**
 * F4 (code review ADR §3.1 "release for reserves older than
 * 2x expireIn without settle"): chunk.process's queue expireInSeconds is
 * 600s (chunk-process-job.ts); 2x that plus slack covers its 3 retries
 * with backoff too, so a reserve only gets swept once the job that opened
 * it has genuinely given up, not mid-retry.
 */
const HANGING_RESERVE_MINUTES = 30;

export interface SessionTrashSweepDeps {
  pool: pg.Pool;
  campaignsDir: string;
  graph: CampaignGraphManager;
  objectStore?: ObjectStore;
  cards?: EntityCardManager;
}

export interface RetentionSweepDeps extends SessionTrashSweepDeps {
  objectStore: ObjectStore;
  recapAudioRetentionDays: number;
  transcriptRetentionDays: number;
  billing: BillingLedger;
}

/**
 * Permanently purges every session whose trash window (SESSION_TRASH_RETENTION_DAYS
 * after game_sessions.deleted_at) has passed — the "окончательное удаление"
 * step of the card. One row at a time via purgeSessionPermanently() so a
 * mid-sweep failure on one session never blocks the rest.
 */
export async function sweepExpiredSessionTrash(deps: SessionTrashSweepDeps): Promise<number> {
  const expired = await deps.pool.query<{ campaign_id: string; slug: string }>(
    `SELECT campaign_id, slug FROM game_sessions WHERE deleted_at IS NOT NULL AND deleted_at < now() - ($1 || ' days')::interval`,
    [SESSION_TRASH_RETENTION_DAYS],
  );
  let purged = 0;
  for (const row of expired.rows) {
    try {
      await purgeSessionPermanently(deps.pool, deps.campaignsDir, deps.graph, deps.objectStore, row.campaign_id, row.slug, deps.cards);
      purged++;
    } catch (err) {
      console.error(`[session-trash-sweep] failed to purge session ${row.campaign_id}/${row.slug}:`, err);
    }
  }
  return purged;
}

/**
 * Runs all daily retention sweeps once. Idempotent deletes (ADR §3.1: cost
 * of a duplicate run is only extra DB load, never double-billing), so the
 * pg-boss singleton policy on this queue is belt-and-braces, not a
 * correctness requirement — unlike chunk.process/visual.character/
 * recap.generate.
 */
async function runRetentionSweep(deps: RetentionSweepDeps): Promise<void> {
  if (deps.recapAudioRetentionDays > 0) {
    const n = await sweepExpiredRecapAudio(deps.pool, deps.objectStore, deps.recapAudioRetentionDays);
    if (n > 0) console.log(`[recap-retention] deleted ${n} expired recap audio file(s)`);
  }
  if (deps.transcriptRetentionDays > 0) {
    const n = await sweepExpiredTranscripts(deps.pool, deps.objectStore, deps.transcriptRetentionDays);
    if (n > 0) console.log(`[transcript-retention] deleted ${n} expired transcript(s)`);
  }
  const purged = await sweepExpiredSessionTrash(deps);
  if (purged > 0) console.log(`[session-trash-sweep] permanently purged ${purged} session(s) past the ${SESSION_TRASH_RETENTION_DAYS}-day trash window`);
  const releasedReserves = await deps.billing.sweepHangingReserves(HANGING_RESERVE_MINUTES);
  if (releasedReserves > 0) console.log(`[billing-reserve-sweep] released ${releasedReserves} hanging reserve(s) older than ${HANGING_RESERVE_MINUTES} minutes`);
  // MR-04: expired spend_reservations rows already stop counting toward any
  // cap the instant expires_at passes (spend-reservation.ts's own queries
  // filter on it) — this just reclaims the table space for crashed-process
  // rows the normal res.on("finish"/"close") release path never ran for.
  const sweptReservations = await sweepExpiredCapReservations(deps.pool);
  if (sweptReservations > 0) console.log(`[spend-cap-sweep] deleted ${sweptReservations} expired cap reservation(s)`);
}

/**
 * ADR §3.1 `retention.sweep`: cron `0 3 * * *`, singleton queue policy. Runs
 * once immediately on registration too, matching the inline backend's
 * boot+daily shape (index.ts previously ran `setInterval(..., 24h)` in every
 * process — N pods swept N times; here the queue's own singleton policy
 * means only one pod's job actually executes even if every pod calls this).
 */
export async function registerRetentionSweep(boss: PgBoss, deps: RetentionSweepDeps): Promise<void> {
  await boss.createQueue(QUEUES.retentionSweep, { policy: "singleton" });
  await boss.work(QUEUES.retentionSweep, async () => {
    await runRetentionSweep(deps);
  });
  await boss.schedule(QUEUES.retentionSweep, "0 3 * * *");
  await boss.send(QUEUES.retentionSweep, {});
}
