import { randomBytes } from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import type pg from "pg";
import { hashToken, parseCookie, secureCookieAttribute } from "./session.js";
import { accountIdToOwnerId } from "./identity.js";

/** Short-lived: this is a support tool, not a second login — see the operator's admin-console design note for the rationale. */
export const IMPERSONATION_TTL_MS = 60 * 60 * 1000;
export const IMPERSONATION_COOKIE_NAME = "dnd_impersonation";

export interface ImpersonationContext {
  adminAccountId: number;
  targetAccountId: number;
}

export async function startImpersonation(pool: pg.Pool, adminAccountId: number, targetAccountId: number): Promise<string> {
  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + IMPERSONATION_TTL_MS);
  await pool.query(
    "INSERT INTO impersonation_sessions (token_hash, admin_account_id, target_account_id, expires_at) VALUES ($1, $2, $3, $4)",
    [hashToken(token), adminAccountId, targetAccountId, expiresAt],
  );
  return token;
}

export async function resolveImpersonation(pool: pg.Pool, rawToken: string): Promise<ImpersonationContext | undefined> {
  const result = await pool.query<{ admin_account_id: string; target_account_id: string }>(
    "SELECT admin_account_id, target_account_id FROM impersonation_sessions WHERE token_hash = $1 AND expires_at > now() AND ended_at IS NULL",
    [hashToken(rawToken)],
  );
  const row = result.rows[0];
  return row ? { adminAccountId: Number(row.admin_account_id), targetAccountId: Number(row.target_account_id) } : undefined;
}

export async function endImpersonation(pool: pg.Pool, rawToken: string): Promise<void> {
  await pool.query("UPDATE impersonation_sessions SET ended_at = now() WHERE token_hash = $1 AND ended_at IS NULL", [hashToken(rawToken)]);
}

export function impersonationCookieHeader(token: string): string {
  return `${IMPERSONATION_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Path=/; Max-Age=${Math.floor(IMPERSONATION_TTL_MS / 1000)}; SameSite=Lax${secureCookieAttribute()}`;
}

export function clearImpersonationCookieHeader(): string {
  return `${IMPERSONATION_COOKIE_NAME}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax${secureCookieAttribute()}`;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Set once per request by attachImpersonation when a valid impersonation cookie is present — req.owner is already overridden to the target by then. Every audit-log call in admin-routes.ts reads this to record "admin X, impersonating Y, did Z" instead of just Y. */
      impersonation?: ImpersonationContext;
    }
  }
}

/**
 * Mounted right after attachOwner (identity.ts). If a valid, unexpired
 * impersonation cookie is present, overrides req.owner to the TARGET
 * account (so every downstream membership/ownership check — including the
 * campaign membership gate — evaluates as that user, never as the admin)
 * and records req.impersonation for the audit trail. An expired/unknown
 * cookie is silently ignored (falls back to the admin's own session), never
 * a 401 — the whole point is this degrades gracefully once the hour is up.
 */
export function attachImpersonation(pool: pg.Pool) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const token = parseCookie(req.get("cookie"), IMPERSONATION_COOKIE_NAME);
    if (!token) { next(); return; }
    resolveImpersonation(pool, token).then((context) => {
      if (context) {
        req.impersonation = context;
        req.owner = { ownerId: accountIdToOwnerId(context.targetAccountId) };
      }
      next();
    }, next);
  };
}
