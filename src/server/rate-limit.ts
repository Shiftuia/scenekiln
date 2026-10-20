import type { Request, Response, NextFunction } from "express";
import type pg from "pg";

/**
 * Fixed-window counter per key. Windows are wall-clock buckets
 * (`Math.floor(now / windowMs)`), not sliding — simpler, and the boundary
 * effect (up to 2x traffic across a window edge) doesn't matter at these
 * volumes.
 */
class WindowCounter {
  private counts = new Map<string, { windowStart: number; count: number }>();

  constructor(private readonly windowMs: number) {}

  /** Increments key's count for the current window and returns the new total. */
  hit(key: string): number {
    const windowStart = Math.floor(Date.now() / this.windowMs) * this.windowMs;
    const entry = this.counts.get(key);
    if (!entry || entry.windowStart !== windowStart) {
      this.counts.set(key, { windowStart, count: 1 });
      // Opportunistic sweep of stale keys so this map doesn't grow
      // unbounded across many distinct IPs/accounts over the app's uptime.
      if (this.counts.size > 10_000) {
        for (const [k, v] of this.counts) if (v.windowStart !== windowStart) this.counts.delete(k);
      }
      return 1;
    }
    entry.count += 1;
    return entry.count;
  }
}

/**
 * ADR 0001 §4.3: same fixed-window counter as WindowCounter, backed by the
 * `rate_limit_windows` UNLOGGED table instead of a per-process Map, so N
 * replicas enforce one shared limit instead of N× the configured max.
 * `INSERT ... ON CONFLICT DO UPDATE ... RETURNING count` is one round trip
 * per request and atomic against concurrent hits on the same key.
 */
class DbWindowCounter {
  constructor(private readonly pool: pg.Pool, private readonly windowMs: number, private readonly scope: string) {}

  async hit(key: string): Promise<number> {
    const windowStart = new Date(Math.floor(Date.now() / this.windowMs) * this.windowMs);
    const result = await this.pool.query<{ count: number }>(
      `INSERT INTO rate_limit_windows (scope, key, window_start, count) VALUES ($1, $2, $3, 1)
       ON CONFLICT (scope, key, window_start) DO UPDATE SET count = rate_limit_windows.count + 1
       RETURNING count`,
      [this.scope, key, windowStart],
    );
    return result.rows[0].count;
  }
}

export interface RateLimitOptions {
  windowMs: number;
  max: number;
  /** Derives the bucket key from the request (e.g. IP, or account id). Returning undefined skips limiting for this request (e.g. no owner resolved yet). */
  keyFn: (req: Request) => string | undefined;
  /** Included in the 429 body so a rejected caller knows which limit it hit. */
  label: string;
  /** ADR 0001 card 5 / §4.3: "memory" (default) = today's per-process WindowCounter; "db" = shared rate_limit_windows table (migration 0032), enforced across every replica. Callers pass config.rateLimitBackend explicitly (see index.ts/server.ts) rather than this module reading it itself, so tests can force either path without env-var/module-load ordering games. */
  backend?: "memory" | "db";
}

/**
 * Express client IP: trusts X-Forwarded-For only if Express's own
 * `trust proxy` setting says so (configured in server.ts based on
 * whether this deployment sits behind Traefik) — req.ip already applies
 * that, so using it here (not raw headers) avoids a spoofable IP key.
 */
export function byIp(req: Request): string {
  return req.ip ?? req.socket.remoteAddress ?? "unknown";
}

export function byAccount(req: Request): string | undefined {
  return req.owner?.ownerId;
}

/**
 * 429 with Retry-After on breach; a stable JSON body every caller can parse
 * (no HTML default page). `pool` is required even with `backend: "memory"`
 * (the default) so callers don't need an `if` to construct one; the
 * in-memory path below never touches it.
 */
export function rateLimiter(pool: pg.Pool, opts: RateLimitOptions) {
  const backend = opts.backend ?? "memory";
  const memoryCounter = backend === "memory" ? new WindowCounter(opts.windowMs) : undefined;
  const dbCounter = backend === "db" ? new DbWindowCounter(pool, opts.windowMs, opts.label) : undefined;
  const middleware = async (req: Request, res: Response, next: NextFunction) => {
    const key = opts.keyFn(req);
    if (key === undefined) {
      next();
      return;
    }
    const count = memoryCounter ? memoryCounter.hit(`${opts.label}:${key}`) : await dbCounter!.hit(key);
    if (count > opts.max) {
      res.set("Retry-After", String(Math.ceil(opts.windowMs / 1000)));
      res.status(429).json({ ok: false, error: `Rate limit exceeded (${opts.label}); try again shortly.` });
      return;
    }
    next();
  };
  // Named (not left as an anonymous closure) so spend-route-registry.test.ts
  // can identify this exact middleware by label when it walks a live route's
  // Express layer stack, the same way security-route-registry.ts identifies routes.
  Object.defineProperty(middleware, "name", { value: `rateLimiter:${opts.label}` });
  return middleware;
}
