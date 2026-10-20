/**
 * Card 4 (session lifecycle) step 5: named constants and pure decision logic
 * for the two DB-driven auto-pause/ceiling rules layered on top of the
 * ACTIVE/DISCONNECTED/PAUSED/ENDED state machine.
 *
 * The minute-cron watchdog (src/jobs/session-watchdog-job.ts) already owns
 * the *time-based* ceilings (DISCONNECTED > 10min, PAUSED > 2h, ACTIVE
 * recorded_seconds >= 12h -> ENDED) straight off game_sessions timestamps.
 * This module adds the one rule that needs the just-finished chunk's own
 * outcome and isn't expressible as a timestamp comparison: a forgotten
 * recording that's gone silent or drifted off-topic gets auto-paused (not
 * ended) so the DM can resume with one click instead of losing the session
 * outright. It's evaluated from chunk-processor.ts's tail, right after each
 * chunk's outcome (skip_reason / in_game) is known — not from the cron,
 * which only sees timestamps.
 */

/** ~20 minutes of consecutive silent/skipped chunks (default chunk length is ~10 min) auto-pauses a forgotten recording. */
export const AUTO_PAUSE_SILENT_STREAK = 2;
/** Three consecutive off-topic (in_game=false) chunks reads as "the game wrapped and nobody stopped the recorder". */
export const AUTO_PAUSE_OFF_TOPIC_STREAK = 3;

/** The minimal shape of a chunk this rule needs — matches ChunkRecord's relevant fields. */
export interface ChunkOutcome {
  skipReason?: string;
  offTopic?: boolean;
}

/**
 * Scans chunk history from most-recent backwards (history[history.length-1]
 * is the just-finished chunk) and decides whether the silent-streak or
 * off-topic-streak threshold is met. Callers must pass only chunks since the
 * last resume/pause boundary (e.g. session.recordingStartedAt) so an old
 * streak from before a Continue doesn't immediately re-trigger — this
 * function itself has no notion of "since when", it just evaluates the
 * streak at the tail of whatever slice it's given.
 */
export function shouldAutoPause(history: ChunkOutcome[]): { pause: true; reason: "silent_streak" | "off_topic_streak" } | { pause: false } {
  const tailSilent = trailingStreak(history, (c) => !!c.skipReason);
  if (tailSilent >= AUTO_PAUSE_SILENT_STREAK) return { pause: true, reason: "silent_streak" };

  const tailOffTopic = trailingStreak(history, (c) => c.offTopic === true);
  if (tailOffTopic >= AUTO_PAUSE_OFF_TOPIC_STREAK) return { pause: true, reason: "off_topic_streak" };

  return { pause: false };
}

function trailingStreak<T>(items: T[], matches: (item: T) => boolean): number {
  let count = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    if (!matches(items[i])) break;
    count++;
  }
  return count;
}
