import type { Request, Response, NextFunction } from "express";
import type pg from "pg";
import { randomUUID } from "node:crypto";
import { config } from "../config.js";
import { usdToMicros, microsToUsdString } from "./money.js";
import { reserveCapSlot, releaseCapSlot, GlobalCapExceededError, AccountCapExceededError } from "./spend-reservation.js";

// Re-exported for existing call sites (byok/oauth-routes.ts, tests) that
// import committed-spend readers from this module; the queries themselves
// now live in spend-reservation.ts alongside the in-flight reservation
// counters they're paired with for the cap check.
export { accountSpendMicros, globalSpendMicros } from "./spend-reservation.js";

/** Sends an operational alert if Discord is configured; failures stay local to stderr. */
export async function sendDiscordAlert(message: string): Promise<void> {
  if (!config.discordAlertWebhookUrl) {
    console.error(`[alert] ${message} (DISCORD_ALERT_WEBHOOK_URL not set, alert not sent)`);
    return;
  }
  try {
    const res = await fetch(config.discordAlertWebhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: message }),
    });
    if (!res.ok) console.error(`[alert] Discord alert POST failed: ${res.status} ${await res.text()}`);
  } catch (err) {
    console.error("[alert] Discord alert POST failed:", err);
  }
}

async function sendGlobalBreakerAlert(capMicros: number, windowHours: number): Promise<void> {
  const message = `⚠️ scenekiln global spend breaker tripped (cap $${microsToUsdString(capMicros)}/${windowHours}h, committed+in-flight). New paid generations are blocked until spend drops back under the cap.`;
  await sendDiscordAlert(message);
}

// One breach alert per this cooldown, not one per request — the breaker
// stays tripped (every request in that window still gets 503) but Discord
// only hears about it once per period.
const ALERT_COOLDOWN_MS = 15 * 60 * 1000;
let lastGlobalAlertAt = 0;

/**
 * Blocks a spend-triggering route before any provider call happens:
 * - 503 if the global circuit breaker has tripped (checked first — it's
 *   the "everything stops" case and should never be shadowed by a
 *   per-account 402).
 * - 402 if this account's own rolling-window spend (committed + in-flight)
 *   is at/over its cap.
 * Requires req.owner (mount after attachOwner) and an accounts.id resolvable
 * from it; unresolvable owner (hosted identity not implemented) fails
 * closed with 500 rather than silently skipping the check.
 *
 * MR-04: the check and the reservation that makes it stick are one atomic
 * step (reserveCapSlot) — concurrent requests no longer all read the same
 * pre-write committed total and all pass before any of them has recorded
 * its cost. The reservation this opens is released when the response
 * finishes or the client disconnects, with a TTL as the crash fallback
 * (see spend-reservation.ts).
 */
export function spendGuard(pool: pg.Pool, resolveAccountId: (ownerId: string) => number) {
  const reserveMicros = Math.max(1, usdToMicros(config.spendGuardReserveUsd));
  const middleware = async (req: Request, res: Response, next: NextFunction) => {
    const externalRef = `spend-guard:${randomUUID()}`;
    try {
      await reserveCapSlot(pool, () => resolveAccountId(req.owner!.ownerId), reserveMicros, externalRef, config.spendGuardReservationTtlSeconds);
    } catch (err) {
      if (err instanceof GlobalCapExceededError) {
        if (Date.now() - lastGlobalAlertAt > ALERT_COOLDOWN_MS) {
          lastGlobalAlertAt = Date.now();
          void sendGlobalBreakerAlert(usdToMicros(config.spendCapGlobalUsd), config.spendCapGlobalWindowHours);
        }
        res.status(503).json({ ok: false, error: "Service-wide spend cap reached; new generations are paused. Try again later." });
        return;
      }
      if (err instanceof AccountCapExceededError) {
        res.status(402).json({
          ok: false,
          error: `Account spend cap reached ($${config.spendCapAccountUsd}/${config.spendCapAccountWindowHours}h). Try again later.`,
        });
        return;
      }
      res.status(500).json({ ok: false, error: (err as Error).message });
      return;
    }
    // Release as soon as this request is done, whichever way it ends — a
    // held-open reservation would otherwise double-count against the next
    // request's cap check for no reason once this one has already failed
    // or succeeded. "finish" covers the normal response path; "close"
    // covers a client disconnecting before the handler responds.
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      void releaseCapSlot(pool, externalRef).catch((err) => console.error("[spend-guard] failed to release cap reservation:", err));
    };
    res.on("finish", release);
    res.on("close", release);
    next();
  };
  // Named so spend-route-registry.test.ts can identify this exact middleware
  // by name when it walks a live route's Express layer stack.
  Object.defineProperty(middleware, "name", { value: "spendGuard" });
  return middleware;
}
