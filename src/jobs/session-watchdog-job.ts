import type { PgBoss } from "pg-boss";
import type pg from "pg";
import { QUEUES } from "./boss.js";
import { buildCarryoverText, CARRYOVER_CHUNK_COUNT } from "../session/carryover.js";
import type { SceneAnalysis } from "../types.js";

const HEARTBEAT_GRACE_SECONDS = 20;
const DISCONNECT_TIMEOUT_MINUTES = 10;
const PAUSE_TIMEOUT_HOURS = 2;
const MAX_RECORDED_SECONDS = 12 * 60 * 60;

export interface EndedSession {
  campaignId: string;
  sessionId: string;
}

export interface SessionWatchdogDeps {
  pool: pg.Pool;
  enqueueFacts: (session: EndedSession) => Promise<void>;
}

async function queueFactsForEndedSessions(pool: pg.Pool, sessions: EndedSession[], enqueueFacts: SessionWatchdogDeps["enqueueFacts"]): Promise<void> {
  for (const session of sessions) {
    const claimed = await pool.query<{ campaign_id: string; slug: string }>(
      `UPDATE game_sessions
       SET fact_extraction_status = 'queued', fact_extraction_error = NULL, updated_at = now()
       WHERE campaign_id = $1 AND slug = $2 AND fact_extraction_status IS NULL
       RETURNING campaign_id, slug`,
      [session.campaignId, session.sessionId],
    );
    const row = claimed.rows[0];
    if (row) await enqueueFacts({ campaignId: row.campaign_id, sessionId: row.slug });
  }
}

/** Evaluates DB-backed lifecycle deadlines; it is safe to run on every replica. */
export async function runSessionWatchdog(deps: SessionWatchdogDeps): Promise<void> {
  const disconnected = await deps.pool.query(
    `UPDATE game_sessions
     SET lifecycle = 'DISCONNECTED', disconnected_at = now(), updated_at = now()
     WHERE lifecycle = 'ACTIVE'
       AND last_heartbeat_at < now() - ($1 * interval '1 second')`,
    [HEARTBEAT_GRACE_SECONDS],
  );

  if ((disconnected.rowCount ?? 0) > 0) {
    console.warn(`[session-watchdog] marked ${disconnected.rowCount} session(s) disconnected`);
  }

  await deps.pool.query(
    `UPDATE game_sessions
     SET lifecycle = 'ACTIVE', disconnected_at = NULL, updated_at = now()
     WHERE lifecycle = 'DISCONNECTED' AND last_heartbeat_at > disconnected_at`,
  );

  const ended = await deps.pool.query<{ id: number; campaign_id: string; slug: string; current_scene: SceneAnalysis["current_scene"] | null; last_summary: string | null }>(
    `UPDATE game_sessions
     SET lifecycle = 'ENDED', recording = false, paused_at = NULL, ended_at = now(),
         end_reason = CASE
           WHEN lifecycle = 'DISCONNECTED' THEN 'disconnect_timeout'
           WHEN lifecycle = 'PAUSED' THEN 'pause_timeout'
           ELSE 'ceiling'
         END,
         updated_at = now()
     WHERE (lifecycle = 'DISCONNECTED' AND disconnected_at < now() - ($1 * interval '1 minute'))
        OR (lifecycle = 'PAUSED' AND paused_at < now() - ($2 * interval '1 hour'))
        OR (lifecycle = 'ACTIVE' AND recorded_seconds >= $3)
     RETURNING id, campaign_id, slug, current_scene, last_summary`,
    [DISCONNECT_TIMEOUT_MINUTES, PAUSE_TIMEOUT_HOURS, MAX_RECORDED_SECONDS],
  );

  // A session the watchdog ends never went through SessionManager.endSession()
  // (this process may not even have that session loaded in memory) — compute
  // and persist its carryover here too, mirroring endSession()'s logic, so a
  // timed-out session still hands the next one a "previously on…".
  for (const row of ended.rows) {
    const summariesRes = await deps.pool.query<{ analysis: SceneAnalysis | null }>(
      `SELECT analysis FROM chunks WHERE session_id = $1 AND analysis IS NOT NULL ORDER BY index DESC LIMIT $2`,
      [row.id, CARRYOVER_CHUNK_COUNT],
    );
    const carryover = buildCarryoverText({
      currentScene: row.current_scene ?? undefined,
      lastSummary: row.last_summary ?? undefined,
      recentStories: summariesRes.rows.reverse().map((r) => r.analysis?.story).filter((story): story is NonNullable<typeof story> => !!story),
      recentSummaries: summariesRes.rows.map((r) => r.analysis?.summary).filter((s): s is string => !!s),
    });
    if (carryover) await deps.pool.query(`UPDATE game_sessions SET carryover = $2 WHERE id = $1`, [row.id, carryover]);
  }

  await queueFactsForEndedSessions(
    deps.pool,
    ended.rows.map((row) => ({ campaignId: row.campaign_id, sessionId: row.slug })),
    deps.enqueueFacts,
  );
}

export async function registerSessionWatchdog(boss: PgBoss, deps: SessionWatchdogDeps): Promise<void> {
  await boss.createQueue(QUEUES.sessionWatchdog, { policy: "singleton" });
  await boss.work(QUEUES.sessionWatchdog, async () => runSessionWatchdog(deps));
  await boss.schedule(QUEUES.sessionWatchdog, "* * * * *");
}
