import type { Request, Response, NextFunction } from "express";
import type pg from "pg";
import { resolveAccountId } from "./identity.js";

/**
 * Campaign-level role (audit 3/3 §2.2, finding #1: `memberships` was
 * write-only — every campaign-scoped route trusted the campaignId in the
 * URL/query with no check against who is asking). Three roles, ranked:
 * owner (created it, invites/removes/pays) > player (runs/views a session,
 * asks the graph) > viewer (views + asks the graph, cannot write). Platform
 * admin (src/identity/platform-admin.ts) is a separate global role — it does
 * NOT imply campaign ownership and is never consulted here.
 */
export type CampaignRole = "owner" | "player" | "viewer";
const ROLE_RANK: Record<CampaignRole, number> = { viewer: 0, player: 1, owner: 2 };

export function roleAtLeast(role: CampaignRole | undefined, min: CampaignRole): boolean {
  return role !== undefined && ROLE_RANK[role] >= ROLE_RANK[min];
}

// campaigns.id is a UUID surrogate PK (migrations/0002_campaigns.sql) — a
// campaignId that isn't UUID-shaped can never be a real campaign, so reject
// it before it ever reaches a DB query or the filesystem. Kept generic
// ("Invalid campaign or session ID") to match validateSessionIds' message,
// since callers don't need to know which of the two ids in a path failed.
const CAMPAIGN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isValidCampaignId(id: string): boolean {
  return CAMPAIGN_ID_RE.test(id);
}

/** Looks up the caller's role on one campaign. Returns undefined for "not a member" and "campaign doesn't exist" alike — the two must be indistinguishable to the caller (see requireCampaignMembership). */
export async function getCampaignRole(pool: pg.Pool, campaignId: string, ownerId: string): Promise<CampaignRole | undefined> {
  if (!isValidCampaignId(campaignId)) return undefined;
  const accountId = resolveAccountId(ownerId);
  const result = await pool.query<{ role: CampaignRole }>(
    "SELECT role FROM memberships WHERE campaign_id = $1 AND account_id = $2",
    [campaignId, accountId],
  );
  return result.rows[0]?.role;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Set by requireCampaignMembership once a membership row is found for req.params.campaignId. */
      campaignRole?: CampaignRole;
    }
  }
}

/**
 * The single gate for every `/api/campaigns/:campaignId*` route (card's
 * central ask: one gate, not a check copy-pasted into every handler).
 * Malformed campaignId -> 400 before any query. No req.owner (unauth'd
 * hosted request) or no membership row -> 404, deliberately indistinguishable
 * from "campaign doesn't exist" so this can never be used to enumerate other
 * people's campaign ids. A real member with an insufficient role for the
 * specific route gets 403 from requireRole below (existence is already known
 * to them at that point, so there's nothing left to hide).
 */
export function requireCampaignMembership(pool: pg.Pool) {
  return campaignMembershipGate(pool, (req) => req.params.campaignId);
}

/** Same gate, for the two routes (/api/state, /events) that take campaignId as a query param instead of a path param. */
export function requireCampaignMembershipFromQuery(pool: pg.Pool) {
  return campaignMembershipGate(pool, (req) => String(req.query.campaignId ?? ""));
}

function campaignMembershipGate(pool: pg.Pool, readCampaignId: (req: Request) => string) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const campaignId = readCampaignId(req);
    if (!campaignId) {
      res.status(400).json({ ok: false, error: "campaignId is required" });
      return;
    }
    if (!isValidCampaignId(campaignId)) {
      res.status(400).json({ ok: false, error: "Invalid campaign or session ID" });
      return;
    }
    if (!req.owner) {
      res.status(404).json({ ok: false, error: "Campaign not found" });
      return;
    }
    try {
      const role = await getCampaignRole(pool, campaignId, req.owner.ownerId);
      if (!role) {
        res.status(404).json({ ok: false, error: "Campaign not found" });
        return;
      }
      req.campaignRole = role;
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function requireAuthenticatedOwner(req: Request, res: Response, next: NextFunction): void {
  if (!req.owner) {
    res.status(401).json({ ok: false, error: "Sign in required" });
    return;
  }
  next();
}

/** Per-route escalation above the gate's implicit viewer minimum — mount after requireCampaignMembership. */
export function requireRole(minRole: CampaignRole) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!roleAtLeast(req.campaignRole, minRole)) {
      res.status(403).json({ ok: false, error: `This action requires the "${minRole}" role or higher on this campaign` });
      return;
    }
    next();
  };
}
