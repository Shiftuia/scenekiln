import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { config } from "../config.js";

/** Login link: short-lived, single-use (invites.purpose='login'; consumed_at set on use). */
export const LOGIN_LINK_TTL_MS = 15 * 60 * 1000;
/** Password registration/email-change confirmation link (invites.purpose='email_confirm'). Longer than login's TTL — this is a "get around to it" action, not a login attempt. */
export const EMAIL_CONFIRM_TTL_MS = 24 * 60 * 60 * 1000;
/** Password reset link (invites.purpose='password_reset') — short per the card's explicit "~30 min" rule; a reset link is a bearer credential to a real account takeover if leaked. */
export const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;
/** Session token: long-lived, revocable (delete the web_sessions row to log out). */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const SESSION_COOKIE_NAME = "dnd_session";

/** Tokens are stored hashed (matches invites.token_hash) — a DB read never exposes a value that can be replayed. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function resolveSessionToken(pool: pg.Pool, rawToken: string): Promise<number | undefined> {
  const result = await pool.query<{ account_id: string }>(
    "SELECT account_id FROM web_sessions WHERE token_hash = $1 AND expires_at > now()",
    [hashToken(rawToken)],
  );
  return result.rows[0] ? Number(result.rows[0].account_id) : undefined;
}

export async function createSession(client: pg.PoolClient | pg.Pool, accountId: number): Promise<string> {
  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await client.query("INSERT INTO web_sessions (token_hash, account_id, expires_at) VALUES ($1, $2, $3)", [hashToken(token), accountId, expiresAt]);
  return token;
}

export async function deleteSession(pool: pg.Pool, rawToken: string): Promise<void> {
  await pool.query("DELETE FROM web_sessions WHERE token_hash = $1", [hashToken(rawToken)]);
}

/** Logs an account out everywhere — used after a password reset/change so a stolen old password (or an attacker's already-open session) is cut off the moment the real owner regains control. `keepToken`, if given, spares that one session (the device making the change stays logged in). */
export async function deleteOtherSessions(pool: pg.Pool, accountId: number, keepToken?: string): Promise<void> {
  if (keepToken) {
    await pool.query("DELETE FROM web_sessions WHERE account_id = $1 AND token_hash != $2", [accountId, hashToken(keepToken)]);
  } else {
    await pool.query("DELETE FROM web_sessions WHERE account_id = $1", [accountId]);
  }
}

/** No cookie-parser dependency for one name/value pair — hand-rolled parse/serialize is a few lines. Shared by every cookie this app sets (session, impersonation — see identity/impersonation.ts). */
export function parseCookie(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function parseSessionCookie(cookieHeader: string | undefined): string | undefined {
  return parseCookie(cookieHeader, SESSION_COOKIE_NAME);
}

/**
 * `Secure` attribute for every auth cookie in the app (session, impersonation,
 * OAuth state/nonce/PKCE — see impersonation.ts and oauth.ts). Gated on
 * hosted mode or an https:// PUBLIC_BASE_URL, not hardcoded on, so a local
 * HTTP self-host (the default deployment) never ships a cookie the browser
 * silently refuses to send back.
 */
export function secureCookieAttribute(): string {
  return config.deploymentMode === "hosted" || config.publicBaseUrl.startsWith("https://") ? "; Secure" : "";
}

export function sessionCookieHeader(token: string): string {
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}; SameSite=Lax${secureCookieAttribute()}`;
}

export function clearSessionCookieHeader(): string {
  return `${SESSION_COOKIE_NAME}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax${secureCookieAttribute()}`;
}
