import type { Express, Request, Response } from "express";
import type pg from "pg";
import { createSession, sessionCookieHeader } from "./session.js";
import { reconcilePlatformAdminForAccount } from "./platform-admin.js";
import { linkOrCreateOauthAccount } from "./oauth-account.js";
import {
  generatePkce, randomToken, oauthCookieHeader, clearOauthCookieHeader, readCookie,
  verifyGoogleIdToken, exchangeGoogleCode, exchangeGithubCode, fetchGithubUser, fetchGithubPrimaryVerifiedEmail,
} from "./oauth.js";

const STATE_COOKIE = "oauth_state";
const VERIFIER_COOKIE = "oauth_verifier";
const NONCE_COOKIE = "oauth_nonce";

interface OauthProviderConfig {
  clientId: string;
  clientSecret: string;
}

export interface OauthRoutesConfig {
  google?: OauthProviderConfig;
  github?: OauthProviderConfig;
  publicBaseUrl: string;
  platformAdminEmails?: string[];
}

function redirectUri(publicBaseUrl: string, provider: "google" | "github"): string {
  return `${publicBaseUrl}/api/auth/${provider}/callback`;
}

/**
 * Google/GitHub OAuth sign-in (Authorization Code + PKCE + state/nonce —
 * see the card's security-posture list). Mounted per-provider only when
 * that provider's client id/secret are both configured (same "unreachable,
 * not just refused" posture as ADMIN_TOOLS_ENABLED) — a self-host or an
 * unconfigured hosted deployment shows no dead sign-in route at all.
 *
 * Shares the session/account plumbing with the magic-link flow
 * (auth-routes.ts): both land on createSession + the same dnd_session
 * cookie, and both funnel into the same platform-admin reconciliation.
 */
export function mountOauthRoutes(app: Express, pool: pg.Pool, cfg: OauthRoutesConfig): void {
  if (cfg.google) mountGoogle(app, pool, cfg.google, cfg.publicBaseUrl, cfg.platformAdminEmails ?? []);
  if (cfg.github) mountGithub(app, pool, cfg.github, cfg.publicBaseUrl, cfg.platformAdminEmails ?? []);
}

async function finishLogin(pool: pg.Pool, res: Response, accountId: number, email: string, platformAdminEmails: string[]): Promise<void> {
  const client = await pool.connect();
  try {
    await reconcilePlatformAdminForAccount(client, accountId, email, platformAdminEmails);
  } finally {
    client.release();
  }
  const sessionToken = await createSession(pool, accountId);
  res.setHeader("Set-Cookie", [
    sessionCookieHeader(sessionToken),
    clearOauthCookieHeader(STATE_COOKIE, "/api/auth"),
    clearOauthCookieHeader(VERIFIER_COOKIE, "/api/auth"),
    clearOauthCookieHeader(NONCE_COOKIE, "/api/auth"),
  ]);
  // Fixed landing target only — no `next`/redirect_to query param is ever
  // honored here (the card's explicit "no open redirects" rule).
  res.redirect(302, "/app");
}

function mountGoogle(app: Express, pool: pg.Pool, providerCfg: OauthProviderConfig, publicBaseUrl: string, platformAdminEmails: string[]): void {
  app.get("/api/auth/google/start", (_req: Request, res: Response) => {
    const state = randomToken(16);
    const nonce = randomToken(16);
    const { verifier, challenge } = generatePkce();
    res.setHeader("Set-Cookie", [
      oauthCookieHeader(STATE_COOKIE, state, "/api/auth"),
      oauthCookieHeader(VERIFIER_COOKIE, verifier, "/api/auth"),
      oauthCookieHeader(NONCE_COOKIE, nonce, "/api/auth"),
    ]);
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.searchParams.set("client_id", providerCfg.clientId);
    url.searchParams.set("redirect_uri", redirectUri(publicBaseUrl, "google"));
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", "openid email");
    url.searchParams.set("state", state);
    url.searchParams.set("nonce", nonce);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    res.redirect(302, url.toString());
  });

  app.get("/api/auth/google/callback", async (req: Request, res: Response) => {
    try {
      const cookieState = readCookie(req.get("cookie"), STATE_COOKIE);
      const verifier = readCookie(req.get("cookie"), VERIFIER_COOKIE);
      const nonce = readCookie(req.get("cookie"), NONCE_COOKIE);
      const queryState = typeof req.query.state === "string" ? req.query.state : undefined;
      const code = typeof req.query.code === "string" ? req.query.code : undefined;
      if (!cookieState || !verifier || !nonce || !queryState || queryState !== cookieState) {
        res.status(400).send("Invalid or expired sign-in attempt (state mismatch). Please try signing in again.");
        return;
      }
      if (!code) { res.status(400).send("Google did not return an authorization code."); return; }

      const tokens = await exchangeGoogleCode({
        code, codeVerifier: verifier, clientId: providerCfg.clientId, clientSecret: providerCfg.clientSecret,
        redirectUri: redirectUri(publicBaseUrl, "google"),
      });
      const claims = await verifyGoogleIdToken(tokens.id_token, { clientId: providerCfg.clientId, expectedNonce: nonce });
      if (!claims.email || claims.email_verified !== true) {
        res.status(403).send("Your Google account has no verified email address — sign-in requires one.");
        return;
      }
      const email = claims.email.trim().toLowerCase();
      const accountId = await linkOrCreateOauthAccount(pool, "google", claims.sub, email);
      await finishLogin(pool, res, accountId, email, platformAdminEmails);
    } catch (err) {
      res.status(400).send(`Google sign-in failed: ${(err as Error).message}`);
    }
  });
}

function mountGithub(app: Express, pool: pg.Pool, providerCfg: OauthProviderConfig, publicBaseUrl: string, platformAdminEmails: string[]): void {
  app.get("/api/auth/github/start", (_req: Request, res: Response) => {
    const state = randomToken(16);
    const { verifier, challenge } = generatePkce();
    res.setHeader("Set-Cookie", [
      oauthCookieHeader(STATE_COOKIE, state, "/api/auth"),
      oauthCookieHeader(VERIFIER_COOKIE, verifier, "/api/auth"),
    ]);
    const url = new URL("https://github.com/login/oauth/authorize");
    url.searchParams.set("client_id", providerCfg.clientId);
    url.searchParams.set("redirect_uri", redirectUri(publicBaseUrl, "github"));
    url.searchParams.set("scope", "user:email");
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    res.redirect(302, url.toString());
  });

  app.get("/api/auth/github/callback", async (req: Request, res: Response) => {
    try {
      const cookieState = readCookie(req.get("cookie"), STATE_COOKIE);
      const verifier = readCookie(req.get("cookie"), VERIFIER_COOKIE);
      const queryState = typeof req.query.state === "string" ? req.query.state : undefined;
      const code = typeof req.query.code === "string" ? req.query.code : undefined;
      if (!cookieState || !verifier || !queryState || queryState !== cookieState) {
        res.status(400).send("Invalid or expired sign-in attempt (state mismatch). Please try signing in again.");
        return;
      }
      if (!code) { res.status(400).send("GitHub did not return an authorization code."); return; }

      const accessToken = await exchangeGithubCode({
        code, codeVerifier: verifier, clientId: providerCfg.clientId, clientSecret: providerCfg.clientSecret,
        redirectUri: redirectUri(publicBaseUrl, "github"),
      });
      const user = await fetchGithubUser(accessToken);
      const email = await fetchGithubPrimaryVerifiedEmail(accessToken);
      if (!email) {
        res.status(403).send("Your GitHub account has no primary, verified email address — sign-in requires one.");
        return;
      }
      const normalizedEmail = email.trim().toLowerCase();
      const accountId = await linkOrCreateOauthAccount(pool, "github", String(user.id), normalizedEmail);
      await finishLogin(pool, res, accountId, normalizedEmail, platformAdminEmails);
    } catch (err) {
      res.status(400).send(`GitHub sign-in failed: ${(err as Error).message}`);
    }
  });
}
