import { Router, type Request, type Response, type RequestHandler } from "express";
import { requireRole } from "../../identity/membership.js";
import { InsufficientBalanceError } from "../../billing/ledger.js";
import { RecapGenerationError } from "../../recap/recap-generator.js";
import { SessionOperationError, validateSessionIds } from "../../session/session-manager.js";
import type { RecapStore } from "../../recap/recap-store.js";

export interface RecapRouteDeps {
  recap?: RecapStore;
  spendRateLimit: RequestHandler[];
  spendCap: RequestHandler;
}

export function createRecapRouter(deps: RecapRouteDeps): Router {
  const router = Router({ mergeParams: true });

  router.post("/recap", requireRole("player"), ...deps.spendRateLimit, deps.spendCap, async (req: Request, res: Response) => {
    if (!deps.recap) { res.status(404).json({ ok: false, error: "Recap is not enabled" }); return; }
    try {
      validateSessionIds(req.params.campaignId, req.params.id);
      const result = await deps.recap.trigger(req.params.campaignId, req.params.id);
      res.status(202).json({ ok: true, status: result.status });
    } catch (err) {
      if (err instanceof InsufficientBalanceError) {
        res.status(402).json({ ok: false, error: err.message });
        return;
      }
      if (err instanceof RecapGenerationError) {
        res.status(err.retriable ? 502 : 400).json({ ok: false, error: err.message, retriable: err.retriable });
        return;
      }
      const status = err instanceof SessionOperationError ? err.status : (err as NodeJS.ErrnoException).code === "ENOENT" ? 404 : 500;
      res.status(status).json({ ok: false, error: status === 404 ? "Session not found" : (err as Error).message });
    }
  });

  router.get("/recap/status", async (req: Request, res: Response) => {
    if (!deps.recap) { res.status(404).json({ ok: false, error: "Recap is not enabled" }); return; }
    try {
      validateSessionIds(req.params.campaignId, req.params.id);
      res.json({ ok: true, ...(await deps.recap.status(req.params.campaignId, req.params.id)) });
    } catch (err) {
      const status = (err as NodeJS.ErrnoException).code === "ENOENT" ? 404 : 500;
      res.status(status).json({ ok: false, error: status === 404 ? "Session not found" : (err as Error).message });
    }
  });

  router.get("/recap", async (req: Request, res: Response) => {
    if (!deps.recap) { res.status(404).json({ ok: false, error: "Recap is not enabled" }); return; }
    try {
      validateSessionIds(req.params.campaignId, req.params.id);
      const manifest = await deps.recap.manifest(req.params.campaignId, req.params.id);
      if (!manifest) { res.status(404).json({ ok: false, error: "Session not found" }); return; }
      res.json({ ok: true, ...manifest });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  return router;
}
