import type pg from "pg";

/**
 * Growing-delay throttle for password login attempts, by account (email)
 * AND by IP at once (the card's explicit rule) — deliberately NOT a hard
 * lockout after N failures: a full account lock is itself a denial-of-
 * service anyone can trigger against someone else's account just by
 * typing the wrong password a few times. Instead each failure doubles the
 * wait before that key's next attempt is accepted, capped, and a success
 * resets the key to zero.
 *
 * ADR 0001 §4.3/card 5: backend "memory" (default) keeps this per-process
 * (single-process app posture, same as rate-limit.ts's old WindowCounter);
 * "db" persists to the shared `login_backoff` table (migration 0032) so the
 * backoff is enforced across every replica instead of resetting per pod.
 * The caller passes config.rateLimitBackend explicitly (password-routes.ts)
 * rather than this reading config itself, so it stays a plain constructor
 * argument any test can force either way.
 */
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 5 * 60 * 1000; // 5 minutes — enough friction that scripted guessing is impractical, never longer than a real user's patience for "wrong password, try again"
const RESET_AFTER_MS = 30 * 60 * 1000; // failure count itself decays if the key goes quiet for a while, so a long-past incident doesn't linger forever

interface Entry {
  failures: number;
  blockedUntil: number;
  lastFailureAt: number;
}

function computeNext(prev: Entry | undefined, now: number): Entry {
  const stale = prev && now - prev.lastFailureAt > RESET_AFTER_MS;
  const failures = (stale || !prev ? 0 : prev.failures) + 1;
  const delay = Math.min(BASE_DELAY_MS * 2 ** (failures - 1), MAX_DELAY_MS);
  return { failures, blockedUntil: now + delay, lastFailureAt: now };
}

export class LoginBackoff {
  private entries = new Map<string, Entry>();

  constructor(private readonly pool?: pg.Pool, private readonly backend: "memory" | "db" = "memory") {}

  private useDb(): boolean {
    return this.backend === "db" && this.pool !== undefined;
  }

  /** Returns the seconds the caller must still wait, or 0 if this key may attempt now. */
  async retryAfterSeconds(key: string): Promise<number> {
    if (this.useDb()) {
      const result = await this.pool!.query<{ blocked_until: Date }>("SELECT blocked_until FROM login_backoff WHERE key = $1", [key]);
      const blockedUntil = result.rows[0]?.blocked_until;
      if (!blockedUntil) return 0;
      const remaining = blockedUntil.valueOf() - Date.now();
      return remaining > 0 ? Math.ceil(remaining / 1000) : 0;
    }
    const entry = this.entries.get(key);
    if (!entry) return 0;
    const remaining = entry.blockedUntil - Date.now();
    return remaining > 0 ? Math.ceil(remaining / 1000) : 0;
  }

  async recordFailure(key: string): Promise<void> {
    const now = Date.now();
    if (this.useDb()) {
      const existing = await this.pool!.query<{ failures: number; last_failure_at: Date }>("SELECT failures, last_failure_at FROM login_backoff WHERE key = $1", [key]);
      const prevRow = existing.rows[0];
      const prev: Entry | undefined = prevRow ? { failures: prevRow.failures, blockedUntil: 0, lastFailureAt: prevRow.last_failure_at.valueOf() } : undefined;
      const next = computeNext(prev, now);
      await this.pool!.query(
        `INSERT INTO login_backoff (key, failures, blocked_until, last_failure_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (key) DO UPDATE SET failures = $2, blocked_until = $3, last_failure_at = $4`,
        [key, next.failures, new Date(next.blockedUntil), new Date(next.lastFailureAt)],
      );
      return;
    }
    const prev = this.entries.get(key);
    const next = computeNext(prev, now);
    this.entries.set(key, next);
    // Opportunistic sweep, same bound as rate-limit.ts's WindowCounter.
    if (this.entries.size > 10_000) {
      for (const [k, v] of this.entries) if (now - v.lastFailureAt > RESET_AFTER_MS) this.entries.delete(k);
    }
  }

  async recordSuccess(key: string): Promise<void> {
    if (this.useDb()) {
      await this.pool!.query("DELETE FROM login_backoff WHERE key = $1", [key]);
      return;
    }
    this.entries.delete(key);
  }
}
