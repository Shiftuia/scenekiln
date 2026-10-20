import { randomBytes } from "node:crypto";
import type { Express, Request, Response } from "express";
import { z } from "zod";
import type pg from "pg";
import { createSession, sessionCookieHeader, clearSessionCookieHeader, parseSessionCookie, deleteSession, hashToken, LOGIN_LINK_TTL_MS } from "./session.js";
import type { MagicLinkMailer } from "./mailer.js";
import { reconcilePlatformAdminForAccount } from "./platform-admin.js";
import { rateLimiter, byIp } from "../server/rate-limit.js";
import { config } from "../config.js";

const EmailSchema = z.string().trim().toLowerCase().email();

/**
 * Email + passwordless magic-link login for hosted mode (see
 * the operator's destination-and-identity scope note (not in this repository)
 * §2.3). Mounted only when DEPLOYMENT_MODE=hosted — self-host has no routes
 * here at all, not even disabled ones.
 */
export function mountAuthRoutes(app: Express, pool: pg.Pool, mailer: MagicLinkMailer, platformAdminEmails: string[] = []): void {
  const magicLinkRateLimit = rateLimiter(pool, {
    windowMs: config.rateLimitWindowMs,
    max: config.rateLimitMagicLinkPerIp,
    keyFn: byIp,
    label: "magic-link-ip",
    backend: config.rateLimitBackend,
  });
  app.post("/api/auth/magic-link", magicLinkRateLimit, async (req: Request, res: Response) => {
    try {
      const email = EmailSchema.parse(req.body?.email);
      const token = randomBytes(32).toString("hex");
      const expiresAt = new Date(Date.now() + LOGIN_LINK_TTL_MS);
      await pool.query(
        "INSERT INTO invites (token_hash, email, purpose, expires_at) VALUES ($1, $2, 'login', $3)",
        [hashToken(token), email, expiresAt],
      );
      const base = (config.publicBaseUrl || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
      await mailer.sendLoginLink(email, `${base}/api/auth/magic-link/consume?token=${token}`);
      // Never reveal whether the email is new/existing/rate-limited — same response either way.
      res.json({ ok: true });
    } catch (err) {
      res.status(err instanceof z.ZodError ? 400 : 500).json({ ok: false, error: err instanceof z.ZodError ? "Invalid email" : (err as Error).message });
    }
  });

  app.post("/api/auth/magic-link/consume", async (req: Request, res: Response) => {
    const token = z.string().trim().min(1).safeParse(req.query.token ?? req.body?.token);
    if (!token.success) { res.status(400).json({ ok: false, error: "token is required" }); return; }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // FOR UPDATE: a concurrent replay of the same link must not both succeed.
      const invite = await client.query<{ id: string; email: string; expires_at: Date; consumed_at: Date | null }>(
        "SELECT id, email, expires_at, consumed_at FROM invites WHERE token_hash = $1 AND purpose = 'login' FOR UPDATE",
        [hashToken(token.data)],
      );
      const row = invite.rows[0];
      if (!row) { await client.query("ROLLBACK"); res.status(400).json({ ok: false, error: "Invalid or unknown link" }); return; }
      if (row.consumed_at) { await client.query("ROLLBACK"); res.status(400).json({ ok: false, error: "This link has already been used" }); return; }
      if (row.expires_at.valueOf() < Date.now()) { await client.query("ROLLBACK"); res.status(400).json({ ok: false, error: "This link has expired" }); return; }

      await client.query("UPDATE invites SET consumed_at = now() WHERE id = $1", [row.id]);
      const account = await client.query<{ id: string }>(
        `INSERT INTO accounts (email, email_verified_at) VALUES ($1, now())
         ON CONFLICT (email) WHERE email IS NOT NULL
         DO UPDATE SET email_verified_at = COALESCE(accounts.email_verified_at, now())
         RETURNING id`,
        [row.email],
      );
      const accountId = Number(account.rows[0].id);
      await client.query("UPDATE invites SET account_id = $1 WHERE id = $2", [accountId, row.id]);
      // Config is the single source of truth for platform_admin — reconcile on every
      // login, not just boot, so a newly-added email is granted on first sign-in.
      await reconcilePlatformAdminForAccount(client, accountId, row.email, platformAdminEmails);
      const sessionToken = await createSession(client, accountId);
      await client.query("COMMIT");
      res.setHeader("Set-Cookie", sessionCookieHeader(sessionToken));
      res.json({ ok: true, ownerId: String(accountId) });
    } catch (err) {
      await client.query("ROLLBACK");
      res.status(500).json({ ok: false, error: (err as Error).message });
    } finally {
      client.release();
    }
  });

  app.post("/api/auth/logout", async (req: Request, res: Response) => {
    const token = parseSessionCookie(req.get("cookie"));
    if (token) await deleteSession(pool, token);
    res.setHeader("Set-Cookie", clearSessionCookieHeader());
    res.json({ ok: true });
  });

  app.get("/api/auth/me", async (req: Request, res: Response) => {
    res.json({ ownerId: req.owner?.ownerId });
  });
}
