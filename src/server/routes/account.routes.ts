import { Router, type Request, type Response } from "express";
import type pg from "pg";
import { z } from "zod";
import type { BillingLedger } from "../../billing/ledger.js";
import type { CampaignManager } from "../../campaign/campaign-manager.js";
import { resolveAccountId } from "../../identity/identity.js";
import { exportAccountArchive } from "../../identity/account-export.js";
import { requestAccountDeletion, SelfHostAccountDeletionError } from "../../identity/account-deletion.js";
import { clearSessionCookieHeader } from "../../identity/session.js";
import { getAnalyticsConsent, setAnalyticsConsent } from "../../privacy/analytics-consent.js";
import { config } from "../../config.js";

export interface AccountRouterDeps {
  pool: pg.Pool;
  billing?: BillingLedger;
  campaign: CampaignManager;
}

const AnalyticsConsentPatchSchema = z.object({ optIn: z.boolean() }).strict();

export function createAccountRouter(deps: AccountRouterDeps): Router {
  const router = Router();

  // GET /api/account/export
  router.get("/export", async (req: Request, res: Response) => {
    if (!req.owner) {
      res.status(401).json({ ok: false, error: "Sign in required" });
      return;
    }
    try {
      if (!deps.billing) {
        res.status(404).json({ ok: false, error: "Billing is not configured" });
        return;
      }
      const archive = await exportAccountArchive(deps.pool, deps.billing, resolveAccountId(req.owner.ownerId));
      res.setHeader("Content-Disposition", 'attachment; filename="account-export.json"');
      res.json(archive);
    } catch (error) {
      res.status(500).json({ ok: false, error: (error as Error).message });
    }
  });

  // DELETE /api/account
  router.delete("/", async (req: Request, res: Response) => {
    if (!req.owner) {
      res.status(401).json({ ok: false, error: "Sign in required" });
      return;
    }
    try {
      await requestAccountDeletion(deps.pool, deps.campaign, resolveAccountId(req.owner.ownerId));
      res.setHeader("Set-Cookie", clearSessionCookieHeader());
      res.json({ ok: true });
    } catch (error) {
      res.status(error instanceof SelfHostAccountDeletionError ? 400 : 500).json({ ok: false, error: (error as Error).message });
    }
  });

  // GET /api/account/analytics-consent
  router.get("/analytics-consent", async (req: Request, res: Response) => {
    if (!req.owner) {
      res.status(401).json({ ok: false, error: "Sign in required" });
      return;
    }
    if (!config.isHosted()) {
      res.status(404).json({ ok: false, error: "Product analytics is a hosted-only feature" });
      return;
    }
    try {
      res.json(await getAnalyticsConsent(deps.pool, resolveAccountId(req.owner.ownerId)));
    } catch (error) {
      res.status(500).json({ ok: false, error: (error as Error).message });
    }
  });

  // PATCH /api/account/analytics-consent
  router.patch("/analytics-consent", async (req: Request, res: Response) => {
    if (!req.owner) {
      res.status(401).json({ ok: false, error: "Sign in required" });
      return;
    }
    if (!config.isHosted()) {
      res.status(404).json({ ok: false, error: "Product analytics is a hosted-only feature" });
      return;
    }
    try {
      const { optIn } = AnalyticsConsentPatchSchema.parse(req.body ?? {});
      res.json(await setAnalyticsConsent(deps.pool, resolveAccountId(req.owner.ownerId), optIn));
    } catch (error) {
      res.status(error instanceof z.ZodError ? 400 : 500).json({ ok: false, error: (error as Error).message });
    }
  });

  return router;
}
