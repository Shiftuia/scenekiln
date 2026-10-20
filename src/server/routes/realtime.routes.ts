import { Router, type Request, type Response } from "express";
import type pg from "pg";
import type { SessionRegistry } from "../../session/session-manager.js";
import type { CampaignManager } from "../../campaign/campaign-manager.js";
import { requireCampaignMembershipFromQuery } from "../../identity/membership.js";

export interface RealtimeRouterDeps {
  pool: pg.Pool;
  sessions: SessionRegistry;
  campaign: CampaignManager;
}

export function createRealtimeRouter(deps: RealtimeRouterDeps): Router {
  const router = Router();
  const membershipGate = requireCampaignMembershipFromQuery(deps.pool);

  // Scoped per campaign (see SessionRegistry) — a client without ?campaignId
  // gets a 400 rather than silently reading whichever campaign happens to be
  // in the registry, since there is no longer a well-defined global "the"
  // session.
  router.get("/api/state", membershipGate, (req: Request, res: Response) => {
    const campaignId = String(req.query.campaignId ?? "");
    res.json(deps.sessions.get(campaignId).snapshot());
  });

  router.get("/events", membershipGate, (req: Request, res: Response) => {
    const campaignId = String(req.query.campaignId ?? "");
    const session = deps.sessions.get(campaignId);
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(`data: ${JSON.stringify(session.snapshot())}\n\n`);

    const onState = (state: unknown) => {
      res.write(`data: ${JSON.stringify(state)}\n\n`);
    };
    session.on("state", onState);
    const onVisual = (visualCampaignId: string) => {
      if (visualCampaignId !== campaignId) return;
      res.write(`event: visual-state
data: ${JSON.stringify({ campaignId: visualCampaignId })}

`);
    };
    deps.campaign.on("visual-state", onVisual);
    // Named event (not a bare SSE comment) so EventSource listeners can observe it —
    // a comment-only ping never fires onmessage/addEventListener and the client has
    // no way to distinguish a quiet-but-live session from a dead connection.
    const ping = setInterval(() => res.write("event: heartbeat\ndata: {}\n\n"), 10_000);

    req.on("close", () => {
      clearInterval(ping);
      session.off("state", onState);
      deps.campaign.off("visual-state", onVisual);
      deps.sessions.evictIfIdle(campaignId);
    });
  });

  return router;
}
