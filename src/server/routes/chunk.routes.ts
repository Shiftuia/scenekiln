import { Router, type Request, type Response, type NextFunction, type RequestHandler } from "express";
import type { SessionRegistry } from "../../session/session-manager.js";
import { sendApiError } from "./route-helpers.js";

export interface ChunkRouterDeps {
  retryChunk: (campaignId: string, chunkId: string) => Promise<{ queued: boolean }>;
  sessions: SessionRegistry;
  requireRole: (role: "owner" | "player" | "viewer") => RequestHandler;
  spendRateLimit: RequestHandler[];
  spendCap: RequestHandler;
  mutation: (fn: (req: Request, res: Response, next?: NextFunction) => Promise<unknown>) => RequestHandler;
  config: {
    paidCallsEnabled?: boolean;
  };
}

export function createChunkRouter(deps: ChunkRouterDeps): Router {
  const router = Router({ mergeParams: true });

  router.post("/:id/retry", deps.requireRole("owner"), ...deps.spendRateLimit, deps.spendCap, deps.mutation(async (req: Request, res: Response) => {
    if (!deps.config.paidCallsEnabled) {
      res.status(400).json({ ok: false, error: "Retry is disabled: PAID_CALLS_ENABLED is not set on this server." });
      return;
    }
    try {
      const result = await deps.retryChunk(req.params.campaignId, req.params.id);
      res.json({ ok: true, queued: result.queued });
    } catch (err) {
      sendApiError(res, err);
    }
  }));

  router.get("/:id", (req: Request, res: Response) => {
    const chunk = deps.sessions.peek(req.params.campaignId)?.getChunk(req.params.id);
    if (!chunk) {
      res.status(404).json({ ok: false, error: "Unknown chunk" });
      return;
    }
    res.json({
      id: chunk.id,
      status: chunk.status,
      error: chunk.error,
      skipReason: chunk.skipReason,
      transcript: chunk.transcript,
      analysis: chunk.analysis,
      composedImagePrompt: chunk.composedImagePrompt,
      speakerAttribution: chunk.speakerAttribution
        ? {
            strategy: chunk.speakerAttribution.strategy,
            speakers: chunk.speakerAttribution.speakers.map((s) => ({
              label: s.label,
              character: s.confidence === "high" ? s.character : null,
              confidence: s.confidence,
            })),
          }
        : undefined,
    });
  });

  return router;
}
