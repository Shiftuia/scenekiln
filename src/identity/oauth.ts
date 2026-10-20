import { createHash, createPublicKey, randomBytes, verify as cryptoVerify } from "node:crypto";
import { secureCookieAttribute } from "./session.js";

/**
 * Google/GitHub sign-in (Authorization Code + PKCE, see
 * the operator's destination-and-identity scope note (not in this repository)
 * §2.3 and the OAuth card's security-posture list). No jose/jsonwebtoken
 * dependency: Google's ID token is a standard RS256 JWT and Node's own
 * crypto.createPublicKey(jwk)/crypto.verify cover signature verification
 * without adding a package for what's a few dozen lines.
 */

export function base64url(input: Buffer): string {
  return input.toString("base64url");
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("hex");
}

/** PKCE S256: verifier is the raw secret sent at token-exchange time; challenge (its SHA-256, base64url) is sent at authorize time. */
export function generatePkce(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

// --- short-lived request-scoped cookies (state/nonce/PKCE verifier) --------
// HttpOnly + SameSite=Lax (survives the top-level GET redirect back from the
// provider, same reasoning as session.ts's SESSION_COOKIE) + a short Max-Age
// (this dance lasts seconds, not the session's 30 days) + Path scoped to the
// callback route itself, so the cookie only ever needs to survive from
// /start to /callback.

const OAUTH_COOKIE_TTL_S = 10 * 60;

export function oauthCookieHeader(name: string, value: string, path: string): string {
  return `${name}=${encodeURIComponent(value)}; HttpOnly; Path=${path}; Max-Age=${OAUTH_COOKIE_TTL_S}; SameSite=Lax${secureCookieAttribute()}`;
}

export function clearOauthCookieHeader(name: string, path: string): string {
  return `${name}=; HttpOnly; Path=${path}; Max-Age=0; SameSite=Lax${secureCookieAttribute()}`;
}

export function readCookie(cookieHeader: string | undefined, name: string): string | undefined {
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

// --- Google ID token verification -------------------------------------------

const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
/** Refetched at most this often — Google rotates keys infrequently and publishes overlapping old/new keys during rotation, so a short cache never risks verifying against a revoked key. */
const JWKS_CACHE_MS = 10 * 60 * 1000;

interface GoogleJwk { kid: string; n: string; e: string; kty: string; alg?: string }
let jwksCache: { fetchedAt: number; keys: GoogleJwk[] } | undefined;

async function getGoogleJwks(): Promise<GoogleJwk[]> {
  if (jwksCache && Date.now() - jwksCache.fetchedAt < JWKS_CACHE_MS) return jwksCache.keys;
  const res = await fetch(GOOGLE_JWKS_URL);
  if (!res.ok) throw new Error(`Could not fetch Google JWKS (${res.status})`);
  const body = (await res.json()) as { keys: GoogleJwk[] };
  jwksCache = { fetchedAt: Date.now(), keys: body.keys };
  return body.keys;
}

export interface GoogleIdTokenClaims {
  sub: string;
  email?: string;
  email_verified?: boolean;
  aud: string;
  iss: string;
  exp: number;
  nonce?: string;
}

function decodeJwtPart<T>(part: string): T {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as T;
}

/** Verifies signature, exp, aud, iss, and nonce. Throws with a specific reason on any failure — callers must never treat a caught error as "logged in anyway". */
export async function verifyGoogleIdToken(idToken: string, opts: { clientId: string; expectedNonce: string }): Promise<GoogleIdTokenClaims> {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("Malformed ID token");
  const header = decodeJwtPart<{ alg?: string; kid?: string }>(parts[0]);
  const claims = decodeJwtPart<GoogleIdTokenClaims>(parts[1]);
  if (header.alg !== "RS256") throw new Error(`Unsupported ID token algorithm: ${header.alg}`);
  if (!header.kid) throw new Error("ID token header has no kid");

  const keys = await getGoogleJwks();
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    // Key rotated between our last cache fill and this token being issued — refetch once before giving up.
    jwksCache = undefined;
    jwk = (await getGoogleJwks()).find((k) => k.kid === header.kid);
  }
  if (!jwk) throw new Error("No matching Google signing key for this ID token");

  const publicKey = createPublicKey({ key: { ...jwk, kty: "RSA" }, format: "jwk" });
  const signingInput = `${parts[0]}.${parts[1]}`;
  const signature = Buffer.from(parts[2], "base64url");
  if (!cryptoVerify("RSA-SHA256", Buffer.from(signingInput), publicKey, signature)) {
    throw new Error("ID token signature verification failed");
  }

  if (!GOOGLE_ISSUERS.has(claims.iss)) throw new Error(`Unexpected ID token issuer: ${claims.iss}`);
  if (claims.aud !== opts.clientId) throw new Error("ID token audience does not match GOOGLE_CLIENT_ID");
  if (claims.exp * 1000 < Date.now()) throw new Error("ID token has expired");
  if (claims.nonce !== opts.expectedNonce) throw new Error("ID token nonce does not match the request");

  return claims;
}

// --- provider HTTP calls ----------------------------------------------------

export interface GoogleTokenResponse { id_token: string; access_token?: string }

export async function exchangeGoogleCode(opts: {
  code: string; codeVerifier: string; clientId: string; clientSecret: string; redirectUri: string;
}): Promise<GoogleTokenResponse> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code: opts.code,
      client_id: opts.clientId,
      client_secret: opts.clientSecret,
      redirect_uri: opts.redirectUri,
      grant_type: "authorization_code",
      code_verifier: opts.codeVerifier,
    }),
  });
  if (!res.ok) throw new Error(`Google token exchange failed (${res.status}): ${(await res.text().catch(() => "")).slice(0, 300)}`);
  return (await res.json()) as GoogleTokenResponse;
}

export interface GithubTokenResponse { access_token: string; error?: string; error_description?: string }

export async function exchangeGithubCode(opts: {
  code: string; codeVerifier: string; clientId: string; clientSecret: string; redirectUri: string;
}): Promise<string> {
  const res = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      code: opts.code,
      client_id: opts.clientId,
      client_secret: opts.clientSecret,
      redirect_uri: opts.redirectUri,
      code_verifier: opts.codeVerifier,
    }),
  });
  if (!res.ok) throw new Error(`GitHub token exchange failed (${res.status})`);
  const body = (await res.json()) as GithubTokenResponse;
  if (!body.access_token) throw new Error(body.error_description ?? "GitHub token exchange returned no access_token");
  return body.access_token;
}

export interface GithubUser { id: number }
export interface GithubEmail { email: string; primary: boolean; verified: boolean }

export async function fetchGithubUser(accessToken: string): Promise<GithubUser> {
  const res = await fetch("https://api.github.com/user", {
    headers: { Authorization: `Bearer ${accessToken}`, "User-Agent": "scenekiln", Accept: "application/vnd.github+json" },
  });
  if (!res.ok) throw new Error(`GitHub /user failed (${res.status})`);
  return (await res.json()) as GithubUser;
}

/** Only the primary AND verified email — see the card's explicit rule: GitHub's profile `email` field can be unset or unverified, never trustworthy on its own. */
export async function fetchGithubPrimaryVerifiedEmail(accessToken: string): Promise<string | undefined> {
  const res = await fetch("https://api.github.com/user/emails", {
    headers: { Authorization: `Bearer ${accessToken}`, "User-Agent": "scenekiln", Accept: "application/vnd.github+json" },
  });
  if (!res.ok) throw new Error(`GitHub /user/emails failed (${res.status})`);
  const emails = (await res.json()) as GithubEmail[];
  return emails.find((e) => e.primary && e.verified)?.email;
}
