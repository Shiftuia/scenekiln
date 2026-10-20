import { Router } from "express";
import type { Request, Response } from "express";
import { z } from "zod";
import { requireAuthenticatedOwner } from "../../identity/membership.js";
import { resolveAccountId } from "../../identity/identity.js";
import type { BillingLedger } from "../../billing/ledger.js";

export interface BillingRouteDeps {
  billing?: BillingLedger;
}

export function createBillingRouter(deps: BillingRouteDeps): Router {
  const router = Router();

  router.get("/ledger", requireAuthenticatedOwner, async (req: Request, res: Response) => {
    if (!deps.billing) { res.status(404).json({ ok: false, error: "Billing is not configured" }); return; }
    try {
      res.json({ entries: await deps.billing.entries(resolveAccountId(req.owner!.ownerId)) });
    } catch (error) {
      res.status(500).json({ ok: false, error: (error as Error).message });
    }
  });

  return router;
}

export interface AdminPromoRouteDeps {
  billing?: BillingLedger;
}

export function createAdminPromoRouter(deps: AdminPromoRouteDeps): Router {
  const router = Router();

  router.post("/:accountId/promo-grants", requireAuthenticatedOwner, async (req: Request, res: Response) => {
    if (!deps.billing) { res.status(404).json({ ok: false, error: "Billing is not configured" }); return; }
    try {
      const actorAccountId = resolveAccountId(req.owner!.ownerId);
      if (!await deps.billing.isPlatformAdmin(actorAccountId)) {
        res.status(403).json({ ok: false, error: "Platform administrator role required" });
        return;
      }
      const accountId = z.coerce.number().int().positive().parse(req.params.accountId);
      const idempotencyKey = z.string().uuid().parse(req.get("Idempotency-Key"));
      const input = z.object({
        amountMicrosUsd: z.number().int().positive(),
        reason: z.string().trim().min(1).max(500),
        expiresAt: z.string().datetime().optional(),
      }).parse(req.body ?? {});
      res.status(201).json(await deps.billing.grantPromo({ ...input, accountId, issuedByAccountId: actorAccountId, idempotencyKey }));
    } catch (error) {
      res.status(error instanceof z.ZodError ? 400 : 500).json({ ok: false, error: (error as Error).message });
    }
  });

  return router;
}
