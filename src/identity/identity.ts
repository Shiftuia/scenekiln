import type { Request, Response, NextFunction } from "express";
import type pg from "pg";
import { parseSessionCookie, resolveSessionToken } from "./session.js";

/**
 * Ownership seam: Scenekiln ships in two deployment modes from one codebase
 * (self-host: single implicit owner, no accounts; hosted: real per-user
 * accounts). Every request resolves to one OwnerContext through an
 * IdentityProvider — nothing downstream (campaign/character/session storage)
 * knows or cares which mode produced it.
 *
 * Self-host constant. Fixed so a future hosted migration has one known value
 * to reconcile existing on-disk data against, not an implicit null.
 */
export const SELF_HOST_OWNER_ID = "local";

/** accounts.id of the reserved self-host row (migrations/0001_accounts.sql inserts it with an explicit id, not the identity sequence, so this is stable). */
export const SELF_HOST_ACCOUNT_ID = 1;

/**
 * Maps the app-level ownerId seam to the DB's accounts.id FK target.
 * Self-host: the fixed "local" constant. Hosted: ownerId IS the accounts.id
 * as a decimal string — any other value is rejected rather than silently
 * misrouted to the wrong account.
 */
export function resolveAccountId(ownerId: string): number {
  if (ownerId === SELF_HOST_OWNER_ID) return SELF_HOST_ACCOUNT_ID;
  if (/^[1-9][0-9]*$/.test(ownerId)) return Number(ownerId);
  throw new Error(`Cannot resolve accounts.id for ownerId "${ownerId}"`);
}

/** Inverse of resolveAccountId, for reading owner_account_id back off a campaigns row into the app-level ownerId seam. node-pg returns BIGINT columns as strings (they can exceed Number.MAX_SAFE_INTEGER), so this takes either. */
export function accountIdToOwnerId(accountId: number | string): string {
  return Number(accountId) === SELF_HOST_ACCOUNT_ID ? SELF_HOST_OWNER_ID : String(accountId);
}

export interface OwnerContext {
  ownerId: string;
}

export interface IdentityProvider {
  /**
   * Resolves the current request's owner. Self-host: constant, ignores the
   * request. Hosted: session-cookie lookup; resolves to `undefined` for an
   * unauthenticated request (never throws) so routes that don't require a
   * signed-in owner — /health, the magic-link routes themselves — keep
   * working. Routes that DO require an owner already do `req.owner!.ownerId`
   * and get a clear crash on a missing owner rather than a silent self-host
   * fallback.
   */
  currentOwner(req: Request): Promise<OwnerContext | undefined>;
}

/** No accounts, no sessions, no login — every request belongs to the one implicit owner. */
export class SelfHostIdentityProvider implements IdentityProvider {
  async currentOwner(): Promise<OwnerContext> {
    return { ownerId: SELF_HOST_OWNER_ID };
  }
}

/**
 * Hosted mode: session cookie -> web_sessions row -> accounts.id. Session
 * creation/consumption lives in the magic-link routes (see
 * src/identity/auth-routes.ts); this only resolves an already-established
 * session on every subsequent request.
 */
export class HostedIdentityProvider implements IdentityProvider {
  constructor(private readonly pool: pg.Pool) {}

  async currentOwner(req: Request): Promise<OwnerContext | undefined> {
    const token = parseSessionCookie(req.get("cookie"));
    if (!token) return undefined;
    const accountId = await resolveSessionToken(this.pool, token);
    return accountId === undefined ? undefined : { ownerId: accountIdToOwnerId(accountId) };
  }
}

export function createIdentityProvider(mode: "self-host" | "hosted", pool?: pg.Pool): IdentityProvider {
  if (mode === "hosted") {
    if (!pool) throw new Error("Hosted identity requires a database pool");
    return new HostedIdentityProvider(pool);
  }
  return new SelfHostIdentityProvider();
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      owner?: OwnerContext;
    }
  }
}

/** Attaches req.owner ahead of every route. Never fails: self-host always resolves, hosted leaves req.owner undefined for an anonymous request rather than blocking the whole middleware chain (so /health and the login routes work unauthenticated). */
export function attachOwner(identity: IdentityProvider) {
  return (req: Request, _res: Response, next: NextFunction) => {
    identity.currentOwner(req).then((owner) => {
      req.owner = owner;
      next();
    }, next);
  };
}
