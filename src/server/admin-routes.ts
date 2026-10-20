import type { Express, Request, Response } from "express";
import { z } from "zod";
import type pg from "pg";
import type { CampaignManager } from "../campaign/campaign-manager.js";
import type { BillingLedger } from "../billing/ledger.js";
import type { PlatformBillingSettings } from "../billing/platform-billing-settings.js";
import { resolveAccountId, accountIdToOwnerId } from "../identity/identity.js";
import { parseMicros, microsToUsdString } from "../costs/money.js";
import { startImpersonation, endImpersonation, impersonationCookieHeader, clearImpersonationCookieHeader, IMPERSONATION_TTL_MS } from "../identity/impersonation.js";

export interface AdminRouteDeps {
  pool: pg.Pool;
  billing?: BillingLedger;
  campaign: CampaignManager;
  platformBillingSettings: PlatformBillingSettings;
}

/**
 * Admin console (the admin console work): support tools that act "as the admin", never
 * through impersonation (impersonation is for SEEING what a user sees, not
 * for the admin's own privileged actions — see the card's item 2). Every
 * handler here:
 *  1. Rejects a non-platform-admin actor with 403 (never a silent no-op).
 *  2. Rejects a request made WHILE impersonating (req.impersonation set) —
 *     admin privilege doesn't carry into an impersonated session, and vice
 *     versa these routes never look at the impersonated identity.
 *  3. Requires a non-empty `reason` for anything destructive/mutating, and
 *     writes exactly one audit-log row per call (billing.logAdminAction).
 *
 * Mounted only when config.adminToolsEnabled is true (see server.ts) — the
 * routes are not merely 403'd when disabled, they are never registered at
 * all, so a disabled console is indistinguishable from a 404 on every path
 * here, same as any route that was never built. `billing` is optional the
 * same way /api/billing/ledger's is (tests/self-host without billing wired
 * up) — every handler 404s "Billing is not configured" rather than crash.
 */
export function mountAdminRoutes(app: Express, deps: AdminRouteDeps): void {
  async function requirePlatformAdmin(req: Request, res: Response): Promise<{ actorAccountId: number; billing: BillingLedger } | undefined> {
    if (!deps.billing) { res.status(404).json({ ok: false, error: "Billing is not configured" }); return undefined; }
    if (!req.owner) { res.status(403).json({ ok: false, error: "Platform administrator role required" }); return undefined; }
    if (req.impersonation) { res.status(403).json({ ok: false, error: "Admin tools are unavailable while impersonating a user" }); return undefined; }
    const actorAccountId = resolveAccountId(req.owner.ownerId);
    if (!await deps.billing.isPlatformAdmin(actorAccountId)) {
      res.status(403).json({ ok: false, error: "Platform administrator role required" });
      return undefined;
    }
    return { actorAccountId, billing: deps.billing };
  }

  app.get("/api/admin/accounts", async (req: Request, res: Response) => {
    const admin = await requirePlatformAdmin(req, res);
    if (!admin) return;
    const result = await deps.pool.query<{ id: string; email: string | null; role: string; created_at: Date }>(
      "SELECT id, email, role, created_at FROM accounts ORDER BY id ASC",
    );
    res.json({ accounts: result.rows.map((row) => ({ id: Number(row.id), email: row.email, role: row.role, createdAt: row.created_at.toISOString() })) });
  });

  app.get("/api/admin/audit-log", async (req: Request, res: Response) => {
    const admin = await requirePlatformAdmin(req, res);
    if (!admin) return;
    res.json({ entries: await admin.billing.auditLog() });
  });

  app.post("/api/admin/impersonate", async (req: Request, res: Response) => {
    const admin = await requirePlatformAdmin(req, res);
    if (!admin) return;
    try {
      const input = z.object({ targetAccountId: z.number().int().positive(), reason: z.string().trim().min(1).max(500) }).parse(req.body ?? {});
      const token = await startImpersonation(deps.pool, admin.actorAccountId, input.targetAccountId);
      await admin.billing.logAdminAction({ actorAccountId: admin.actorAccountId, targetAccountId: input.targetAccountId, action: "admin.impersonate_start", reason: input.reason });
      res.setHeader("Set-Cookie", impersonationCookieHeader(token));
      res.json({ ok: true, targetOwnerId: accountIdToOwnerId(input.targetAccountId), expiresInSeconds: Math.floor(IMPERSONATION_TTL_MS / 1000) });
    } catch (error) {
      res.status(error instanceof z.ZodError ? 400 : 500).json({ ok: false, error: (error as Error).message });
    }
  });

  // Deliberately NOT gated by requirePlatformAdmin: this ends the CURRENT
  // impersonation cookie (req.impersonation, attached before req.owner was
  // overridden), which is the one case an impersonating "admin" must be able
  // to act on — stepping back out of the borrowed identity.
  app.post("/api/admin/impersonate/end", async (req: Request, res: Response) => {
    if (!deps.billing) { res.status(404).json({ ok: false, error: "Billing is not configured" }); return; }
    const impersonation = req.impersonation;
    if (!impersonation) { res.status(400).json({ ok: false, error: "Not currently impersonating" }); return; }
    const cookie = req.get("cookie");
    const token = cookie?.match(/(?:^|;\s*)dnd_impersonation=([^;]+)/)?.[1];
    if (token) await endImpersonation(deps.pool, decodeURIComponent(token));
    await deps.billing.logAdminAction({
      actorAccountId: impersonation.adminAccountId,
      targetAccountId: impersonation.targetAccountId,
      action: "admin.impersonate_end",
      reason: "ended by admin",
    });
    res.setHeader("Set-Cookie", clearImpersonationCookieHeader());
    res.json({ ok: true });
  });

  app.delete("/api/admin/campaigns/:campaignId", async (req: Request, res: Response) => {
    const admin = await requirePlatformAdmin(req, res);
    if (!admin) return;
    try {
      const input = z.object({ reason: z.string().trim().min(1).max(500) }).parse(req.body ?? {});
      // Existence check + audit BEFORE delete: audit.campaign_id has an FK
      // to campaigns, so it must be inserted while the row still exists,
      // and a caller re-deleting an already-gone campaign must still see 404.
      const exists = await deps.pool.query("SELECT 1 FROM campaigns WHERE id = $1", [req.params.campaignId]);
      if (!exists.rowCount) { res.status(404).json({ ok: false, error: "Unknown campaign" }); return; }
      await admin.billing.logAdminAction({ actorAccountId: admin.actorAccountId, campaignId: req.params.campaignId, action: "admin.campaign_delete", reason: input.reason });
      await deps.campaign.deleteCampaign(req.params.campaignId);
      res.json({ ok: true });
    } catch (error) {
      res.status(error instanceof z.ZodError ? 400 : 500).json({ ok: false, error: (error as Error).message });
    }
  });

  app.get("/api/admin/accounts/:accountId/billing/transactions", async (req: Request, res: Response) => {
    const admin = await requirePlatformAdmin(req, res);
    if (!admin) return;
    const accountId = z.coerce.number().int().positive().parse(req.params.accountId);
    res.json({ entries: await admin.billing.entries(accountId) });
  });

  app.post("/api/admin/accounts/:accountId/balance-adjustments", async (req: Request, res: Response) => {
    const admin = await requirePlatformAdmin(req, res);
    if (!admin) return;
    try {
      const accountId = z.coerce.number().int().positive().parse(req.params.accountId);
      const idempotencyKey = z.string().uuid().parse(req.get("Idempotency-Key"));
      const input = z.object({ deltaMicrosUsd: z.number().int().refine((n) => n !== 0), reason: z.string().trim().min(1).max(500) }).parse(req.body ?? {});
      res.status(201).json(await admin.billing.adminAdjust({ ...input, accountId, actorAccountId: admin.actorAccountId, idempotencyKey }));
    } catch (error) {
      res.status(error instanceof z.ZodError ? 400 : 500).json({ ok: false, error: (error as Error).message });
    }
  });

  app.get("/api/admin/generation-costs", async (req: Request, res: Response) => {
    const admin = await requirePlatformAdmin(req, res);
    if (!admin) return;
    const days = Math.min(Math.max(Number.parseInt(String(req.query.days ?? "7"), 10) || 7, 1), 365);
    const result = await deps.pool.query<{ call_type: string; model: string; provider_cost_micros: string | null; count: string }>(
      // succeeded=true matches spend-guard.ts and typical-game.ts's own "unknown is not free"
      // convention — a failed call's retry already produced its own successful row, so counting
      // both would double the displayed spend for that one image/call.
      `SELECT call_type, model, SUM(provider_cost_micros) AS provider_cost_micros, COUNT(*) AS count
       FROM generation_costs WHERE created_at >= now() - $1::interval AND succeeded = true GROUP BY call_type, model ORDER BY provider_cost_micros DESC NULLS LAST`,
      [`${days} days`],
    );
    res.json({ days, rows: result.rows.map((row) => ({ callType: row.call_type, model: row.model, providerCostUsd: row.provider_cost_micros === null ? null : microsToUsdString(parseMicros(row.provider_cost_micros)), count: Number(row.count) })) });
  });

  // Reference-library storage has no self-host limit (item 5); this
  // just surfaces byte usage per account so a hosted-tier quota can be layered on later.
  app.get("/api/admin/accounts/:accountId/reference-storage", async (req: Request, res: Response) => {
    const admin = await requirePlatformAdmin(req, res);
    if (!admin) return;
    const accountId = z.coerce.number().int().positive().parse(req.params.accountId);
    const result = await deps.pool.query<{ byte_size: string | null; count: string }>(
      `SELECT COALESCE(SUM(i.byte_size), 0) AS byte_size, COUNT(*) AS count
       FROM images i JOIN campaigns c ON c.id = i.campaign_id
       WHERE c.owner_account_id = $1 AND i.kind = 'character_reference' AND i.deleted_at IS NULL`,
      [accountId],
    );
    res.json({ accountId, byteSize: Number(result.rows[0]?.byte_size ?? 0), count: Number(result.rows[0]?.count ?? 0) });
  });

  // Platform billing rates (markup/BYO fee) that drive the public pricing
  // page and calculator — "editable by admin without a deploy".
  // Not gated on deps.billing (that's the credit-ledger dependency used by
  // every other admin route) because platform_billing_settings is its own
  // table with no FK to accounts/billing — still platform-admin-only via
  // the same requirePlatformAdmin gate.
  app.get("/api/admin/billing-rates", async (req: Request, res: Response) => {
    const admin = await requirePlatformAdmin(req, res);
    if (!admin) return;
    res.json(await deps.platformBillingSettings.get());
  });

  app.patch("/api/admin/billing-rates", async (req: Request, res: Response) => {
    const admin = await requirePlatformAdmin(req, res);
    if (!admin) return;
    try {
      const input = z.object({ markupPercent: z.number().finite().min(0).optional(), byoFeePercent: z.number().finite().min(0).optional() }).parse(req.body ?? {});
      res.json(await deps.platformBillingSettings.update(input));
    } catch (error) {
      res.status(error instanceof z.ZodError ? 400 : 500).json({ ok: false, error: (error as Error).message });
    }
  });
}
