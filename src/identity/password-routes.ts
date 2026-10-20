import { randomBytes } from "node:crypto";
import type { Express, Request, Response } from "express";
import { z } from "zod";
import type pg from "pg";
import { rateLimiter, byIp } from "../server/rate-limit.js";
import { createSession, sessionCookieHeader, parseSessionCookie, deleteOtherSessions, hashToken, EMAIL_CONFIRM_TTL_MS, PASSWORD_RESET_TTL_MS } from "./session.js";
import type { MagicLinkMailer } from "./mailer.js";
import { hashPassword, verifyPasswordConstantTime, validatePasswordPolicy, checkPwnedPassword, PasswordPolicyError } from "./password.js";
import { confirmPasswordRegistration } from "./password-account.js";
import { reconcilePlatformAdminForAccount } from "./platform-admin.js";
import { LoginBackoff } from "./login-backoff.js";
import { config } from "../config.js";

const EmailSchema = z.string().trim().toLowerCase().email();
const PasswordSchema = z.string().min(1).max(1000); // upper bound just a sane HTTP-body guard; validatePasswordPolicy enforces the real 8-64 rule with a clear message

/**
 * Email + password sign-in (the card's sibling to magic-link and OAuth —
 * same accounts/web_sessions plumbing, a password is just a third way in).
 * Mounted only when DEPLOYMENT_MODE=hosted, same as auth-routes.ts.
 *
 * Registration never creates or touches an accounts row until the email is
 * confirmed — the password hash sits on the `invites` row
 * (purpose='email_confirm') until then, so there is no window where an
 * unverified account could squat the address (see oauth-account.ts's doc
 * comment on exactly that hole; this flow structurally can't have it).
 */
export function mountPasswordRoutes(app: Express, pool: pg.Pool, mailer: MagicLinkMailer, platformAdminEmails: string[] = []): void {
  // Per-account and per-IP backoff (the card's explicit rule), scoped to this route set only
  // — a fresh process on restart is an acceptable, deliberate reset of the throttle state.
  const loginBackoff = new LoginBackoff(pool, config.rateLimitBackend);
  const passwordAuthRateLimit = rateLimiter(pool, { windowMs: config.rateLimitWindowMs, max: config.rateLimitPasswordAuthPerIp, keyFn: byIp, label: "password-auth-ip", backend: config.rateLimitBackend });
  app.post("/api/auth/register", passwordAuthRateLimit, async (req: Request, res: Response) => {
    try {
      const email = EmailSchema.parse(req.body?.email);
      const password = PasswordSchema.parse(req.body?.password);
      validatePasswordPolicy(password);
      // Fails open (see checkPwnedPassword's doc) — an HIBP outage must never block registration, only skip this one check.
      const pwned = await checkPwnedPassword(password);
      if (pwned.checked && pwned.pwned) {
        res.status(400).json({ ok: false, error: `This password has appeared in ${pwned.count ?? "a number of"} known data breaches. Please choose a different one.`, code: "PASSWORD_PWNED" });
        return;
      }
      const passwordHash = await hashPassword(password);
      const token = randomBytes(32).toString("hex");
      const expiresAt = new Date(Date.now() + EMAIL_CONFIRM_TTL_MS);
      await pool.query(
        "INSERT INTO invites (token_hash, email, purpose, password_hash, expires_at) VALUES ($1, $2, 'email_confirm', $3, $4)",
        [hashToken(token), email, passwordHash, expiresAt],
      );
      const base = (config.publicBaseUrl || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
      await mailer.sendLoginLink(email, `${base}/api/auth/email-confirm?token=${token}`);
      // Same "never reveal whether the email is new/existing" posture as magic-link — identical response either way.
      res.json({ ok: true, pwnedCheckSkipped: !pwned.checked });
    } catch (err) {
      const status = err instanceof z.ZodError || err instanceof PasswordPolicyError ? 400 : 500;
      res.status(status).json({ ok: false, error: err instanceof PasswordPolicyError ? err.message : err instanceof z.ZodError ? "Invalid email or password" : (err as Error).message });
    }
  });

  app.post("/api/auth/email-confirm", async (req: Request, res: Response) => {
    const token = z.string().trim().min(1).safeParse(req.query.token ?? req.body?.token);
    if (!token.success) { res.status(400).json({ ok: false, error: "token is required" }); return; }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const invite = await client.query<{ id: string; email: string; password_hash: string | null; expires_at: Date; consumed_at: Date | null }>(
        "SELECT id, email, password_hash, expires_at, consumed_at FROM invites WHERE token_hash = $1 AND purpose = 'email_confirm' FOR UPDATE",
        [hashToken(token.data)],
      );
      const row = invite.rows[0];
      if (!row || !row.password_hash) { await client.query("ROLLBACK"); res.status(400).json({ ok: false, error: "Invalid or unknown link" }); return; }
      if (row.consumed_at) { await client.query("ROLLBACK"); res.status(400).json({ ok: false, error: "This link has already been used" }); return; }
      if (row.expires_at.valueOf() < Date.now()) { await client.query("ROLLBACK"); res.status(400).json({ ok: false, error: "This link has expired" }); return; }
      await client.query("UPDATE invites SET consumed_at = now() WHERE id = $1", [row.id]);
      await client.query("COMMIT"); // confirmPasswordRegistration below opens its own transaction
      const accountId = await confirmPasswordRegistration(pool, row.email, row.password_hash);
      const adminClient = await pool.connect();
      try {
        await reconcilePlatformAdminForAccount(adminClient, accountId, row.email, platformAdminEmails);
      } finally {
        adminClient.release();
      }
      const sessionToken = await createSession(pool, accountId);
      res.setHeader("Set-Cookie", sessionCookieHeader(sessionToken));
      res.json({ ok: true, ownerId: String(accountId) });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      res.status(500).json({ ok: false, error: (err as Error).message });
    } finally {
      client.release();
    }
  });

  app.post("/api/auth/login", passwordAuthRateLimit, async (req: Request, res: Response) => {
    try {
      const email = EmailSchema.parse(req.body?.email);
      const password = PasswordSchema.parse(req.body?.password);
      const ipKey = `ip:${req.ip ?? req.socket.remoteAddress ?? "unknown"}`;
      const emailKey = `email:${email}`;
      const retryAfter = Math.max(await loginBackoff.retryAfterSeconds(ipKey), await loginBackoff.retryAfterSeconds(emailKey));
      if (retryAfter > 0) {
        res.set("Retry-After", String(retryAfter));
        res.status(429).json({ ok: false, error: "Too many attempts. Please wait before trying again." });
        return;
      }
      const account = await pool.query<{ id: string; password_hash: string | null }>(
        "SELECT id, password_hash FROM accounts WHERE email = $1 AND email_verified_at IS NOT NULL",
        [email],
      );
      const row = account.rows[0];
      // verifyPasswordConstantTime always does one real argon2 verify (against a dummy hash when there's no
      // account/no password set) so "no such user" and "wrong password" take the same time and look identical below.
      const valid = await verifyPasswordConstantTime(row?.password_hash, password);
      if (!row || !valid) {
        await loginBackoff.recordFailure(ipKey);
        await loginBackoff.recordFailure(emailKey);
        res.status(401).json({ ok: false, error: "Incorrect email or password." });
        return;
      }
      await loginBackoff.recordSuccess(ipKey);
      await loginBackoff.recordSuccess(emailKey);
      const accountId = Number(row.id);
      const client = await pool.connect();
      try {
        await reconcilePlatformAdminForAccount(client, accountId, email, platformAdminEmails);
      } finally {
        client.release();
      }
      const sessionToken = await createSession(pool, accountId);
      res.setHeader("Set-Cookie", sessionCookieHeader(sessionToken));
      res.json({ ok: true, ownerId: String(accountId) });
    } catch (err) {
      res.status(err instanceof z.ZodError ? 400 : 500).json({ ok: false, error: err instanceof z.ZodError ? "Invalid email or password" : (err as Error).message });
    }
  });

  app.post("/api/auth/password-reset", passwordAuthRateLimit, async (req: Request, res: Response) => {
    try {
      const email = EmailSchema.parse(req.body?.email);
      const account = await pool.query<{ id: string }>("SELECT id FROM accounts WHERE email = $1 AND email_verified_at IS NOT NULL", [email]);
      if (account.rows[0]) {
        const token = randomBytes(32).toString("hex");
        const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MS);
        await pool.query(
          "INSERT INTO invites (token_hash, email, purpose, expires_at) VALUES ($1, $2, 'password_reset', $3)",
          [hashToken(token), email, expiresAt],
        );
        const base = (config.publicBaseUrl || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
        await mailer.sendLoginLink(email, `${base}/api/auth/password-reset/confirm?token=${token}`);
      }
      // Same response whether or not the email is registered — otherwise this endpoint enumerates accounts.
      res.json({ ok: true });
    } catch (err) {
      res.status(err instanceof z.ZodError ? 400 : 500).json({ ok: false, error: err instanceof z.ZodError ? "Invalid email" : (err as Error).message });
    }
  });

  app.post("/api/auth/password-reset/confirm", passwordAuthRateLimit, async (req: Request, res: Response) => {
    const token = z.string().trim().min(1).safeParse(req.query.token ?? req.body?.token);
    const parsedBody = z.object({ password: PasswordSchema }).safeParse(req.body ?? {});
    if (!token.success) { res.status(400).json({ ok: false, error: "token is required" }); return; }
    if (!parsedBody.success) { res.status(400).json({ ok: false, error: "A new password is required" }); return; }
    try {
      validatePasswordPolicy(parsedBody.data.password);
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
      return;
    }
    const pwned = await checkPwnedPassword(parsedBody.data.password);
    if (pwned.checked && pwned.pwned) {
      res.status(400).json({ ok: false, error: `This password has appeared in ${pwned.count ?? "a number of"} known data breaches. Please choose a different one.`, code: "PASSWORD_PWNED" });
      return;
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const invite = await client.query<{ id: string; email: string; expires_at: Date; consumed_at: Date | null }>(
        "SELECT id, email, expires_at, consumed_at FROM invites WHERE token_hash = $1 AND purpose = 'password_reset' FOR UPDATE",
        [hashToken(token.data)],
      );
      const row = invite.rows[0];
      if (!row) { await client.query("ROLLBACK"); res.status(400).json({ ok: false, error: "Invalid or unknown link" }); return; }
      if (row.consumed_at) { await client.query("ROLLBACK"); res.status(400).json({ ok: false, error: "This link has already been used" }); return; }
      if (row.expires_at.valueOf() < Date.now()) { await client.query("ROLLBACK"); res.status(400).json({ ok: false, error: "This link has expired" }); return; }
      const account = await client.query<{ id: string }>("SELECT id FROM accounts WHERE email = $1 FOR UPDATE", [row.email]);
      if (!account.rows[0]) { await client.query("ROLLBACK"); res.status(400).json({ ok: false, error: "Invalid or unknown link" }); return; }
      const accountId = Number(account.rows[0].id);
      const passwordHash = await hashPassword(parsedBody.data.password);
      await client.query("UPDATE accounts SET password_hash = $1 WHERE id = $2", [passwordHash, accountId]);
      await client.query("UPDATE invites SET consumed_at = now() WHERE id = $1", [row.id]);
      await client.query("COMMIT");
      // Card's explicit rule: a successful reset ends every other session, so a leaked old password (or an
      // attacker's own already-open session) loses access the moment the real owner regains control.
      await deleteOtherSessions(pool, accountId);
      res.json({ ok: true });
    } catch (err) {
      await client.query("ROLLBACK");
      res.status(500).json({ ok: false, error: (err as Error).message });
    } finally {
      client.release();
    }
  });

  /** Requires the CURRENT password (card's explicit rule) — never a bare "set new password" while logged in. */
  app.post("/api/auth/password-change", async (req: Request, res: Response) => {
    if (!req.owner) { res.status(401).json({ ok: false, error: "Sign in required" }); return; }
    try {
      const body = z.object({ currentPassword: PasswordSchema, newPassword: PasswordSchema }).parse(req.body ?? {});
      validatePasswordPolicy(body.newPassword);
      const accountId = Number(req.owner.ownerId);
      const account = await pool.query<{ password_hash: string | null }>("SELECT password_hash FROM accounts WHERE id = $1", [accountId]);
      const valid = await verifyPasswordConstantTime(account.rows[0]?.password_hash, body.currentPassword);
      if (!valid) { res.status(401).json({ ok: false, error: "Current password is incorrect." }); return; }
      const pwned = await checkPwnedPassword(body.newPassword);
      if (pwned.checked && pwned.pwned) {
        res.status(400).json({ ok: false, error: `This password has appeared in ${pwned.count ?? "a number of"} known data breaches. Please choose a different one.`, code: "PASSWORD_PWNED" });
        return;
      }
      const newHash = await hashPassword(body.newPassword);
      await pool.query("UPDATE accounts SET password_hash = $1 WHERE id = $2", [newHash, accountId]);
      // Keep the session making this change alive; every other one is ended (same reasoning as password-reset above).
      const currentToken = parseSessionCookie(req.get("cookie"));
      await deleteOtherSessions(pool, accountId, currentToken);
      res.json({ ok: true });
    } catch (err) {
      res.status(err instanceof z.ZodError || err instanceof PasswordPolicyError ? 400 : 500).json({ ok: false, error: err instanceof PasswordPolicyError ? err.message : (err as Error).message });
    }
  });
}
