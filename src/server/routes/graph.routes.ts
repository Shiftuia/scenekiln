import { Router, type Request, type Response, type RequestHandler } from "express";
import { createHash } from "node:crypto";
import { z } from "zod";
import type pg from "pg";
import { requireRole } from "../../identity/membership.js";
import { FACT_NODE_TYPES, GraphConflictError, GraphNodeHasEdgesError, GraphNotFoundError } from "../../facts/types.js";
import { openPaidOperation } from "../../billing/paid-operation.js";
import { InsufficientBalanceError } from "../../billing/ledger.js";
import { PaidCallsDisabledError } from "../../costs/paid-calls-guard.js";
import type { SpendGate } from "../../identity/edition.js";
import { knowledgeGraphShouldRun } from "../../settings/knowledge-gates.js";
import type { GlobalSettings } from "../../types.js";

export interface GraphRouteDeps {
  getCampaignGraph: (campaignId: string) => Promise<unknown>;
  getCampaignJourney: (campaignId: string) => Promise<unknown>;
  askCampaignGraph: (campaignId: string, question: string) => Promise<unknown>;
  graph: {
    review: (campaignId: string, kind: "node" | "edge", ids: string[], decision: "confirmed" | "rejected") => Promise<void>;
  };
  createGraphNode: (campaignId: string, node: { name: string; type: string; description: string }) => Promise<unknown>;
  updateGraphNode: (campaignId: string, nodeId: string, patch: { name?: string; description?: string; type?: string }, expectedVersion?: number) => Promise<unknown>;
  deleteGraphNode: (campaignId: string, nodeId: string, cascade: boolean) => Promise<void>;
  createGraphEdge: (campaignId: string, edge: { fromId: string; toId: string; type: string; description: string }) => Promise<unknown>;
  updateGraphEdge: (campaignId: string, edgeId: string, patch: { type?: string; description?: string }, expectedVersion?: number) => Promise<unknown>;
  deleteGraphEdge: (campaignId: string, edgeId: string) => Promise<void>;
  spendGate?: SpendGate;
  pool: pg.Pool;
  generationReserveUsd: number;
  spendRateLimit: RequestHandler[];
  spendCap: RequestHandler;
  getSettings?: () => GlobalSettings;
}

const graphEditStatus = (err: unknown): number => {
  if (err instanceof z.ZodError) return 400;
  if (err instanceof GraphConflictError) return 409;
  if (err instanceof GraphNotFoundError) return 404;
  if (err instanceof GraphNodeHasEdgesError) return 409;
  return 500;
};

export function createGraphRouter(deps: GraphRouteDeps): Router {
  const router = Router({ mergeParams: true });

  const requireKnowledgeGraph: RequestHandler = function requireKnowledgeGraph(_req: Request, res: Response, next) {
    const settings = deps.getSettings?.() ?? {};
    if (!knowledgeGraphShouldRun(settings)) {
      res.status(409).json({ error: "knowledge_graph_disabled" });
      return;
    }
    next();
  };

  router.get("/graph", requireKnowledgeGraph, async (req: Request, res: Response) => {
    try {
      res.json(await deps.getCampaignGraph(req.params.campaignId));
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  const requireJourney: RequestHandler = function requireJourney(_req: Request, res: Response, next) {
    if (deps.getSettings?.().journeyEnabled !== true) {
      res.status(409).json({ error: "journey_disabled" });
      return;
    }
    next();
  };

  router.get("/journey", requireJourney, async (req: Request, res: Response) => {
    try {
      const journey = await deps.getCampaignJourney(req.params.campaignId);
      const etag = `"${createHash("sha1").update(JSON.stringify(journey)).digest("hex")}"`;
      res.set("ETag", etag);
      if (req.headers["if-none-match"] === etag) { res.status(304).end(); return; }
      res.json(journey);
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  router.post("/graph/ask", requireRole("player"), requireKnowledgeGraph, ...deps.spendRateLimit, deps.spendCap, async (req: Request, res: Response) => {
    try {
      const question = z.string().trim().min(1).max(2000).parse(req.body?.question);
      const paid = await openPaidOperation(deps.spendGate, deps.pool, req.params.campaignId, "graph_qa", deps.generationReserveUsd);
      res.json(await paid.run(() => deps.askCampaignGraph(req.params.campaignId, question)));
    } catch (err) {
      if (err instanceof InsufficientBalanceError) { res.status(402).json({ ok: false, error: err.message }); return; }
      if (err instanceof PaidCallsDisabledError) { res.status(409).json({ ok: false, error: "paid_calls_disabled", message: err.message }); return; }
      res.status(err instanceof z.ZodError ? 400 : 500).json({ ok: false, error: (err as Error).message });
    }
  });

  router.post("/graph/review", requireRole("owner"), requireKnowledgeGraph, async (req: Request, res: Response) => {
    try {
      const { kind, ids, decision } = z.object({
        kind: z.enum(["node", "edge"]),
        ids: z.array(z.string().uuid()).min(1).max(100),
        decision: z.enum(["confirmed", "rejected"]),
      }).parse(req.body);
      await deps.graph.review(req.params.campaignId, kind, ids, decision);
      res.json({ ok: true });
    } catch (err) {
      res.status(graphEditStatus(err)).json({ ok: false, error: (err as Error).message });
    }
  });

  router.post("/graph/nodes", requireRole("owner"), requireKnowledgeGraph, async (req: Request, res: Response) => {
    try {
      const input = z.object({
        name: z.string().trim().min(1),
        type: z.enum(FACT_NODE_TYPES),
        description: z.string().trim().default(""),
      }).parse(req.body ?? {});
      res.status(201).json(await deps.createGraphNode(req.params.campaignId, input));
    } catch (err) {
      res.status(graphEditStatus(err)).json({ ok: false, error: (err as Error).message });
    }
  });

  router.patch("/graph/nodes/:nodeId", requireRole("owner"), requireKnowledgeGraph, async (req: Request, res: Response) => {
    try {
      const body = z.object({
        name: z.string().trim().min(1).optional(),
        description: z.string().trim().optional(),
        type: z.enum(FACT_NODE_TYPES).optional(),
        expectedVersion: z.number().int().optional(),
      }).parse(req.body ?? {});
      const { expectedVersion, ...patch } = body;
      res.json(await deps.updateGraphNode(req.params.campaignId, req.params.nodeId, patch, expectedVersion));
    } catch (err) {
      res.status(graphEditStatus(err)).json({ ok: false, error: (err as Error).message });
    }
  });

  router.delete("/graph/nodes/:nodeId", requireRole("owner"), requireKnowledgeGraph, async (req: Request, res: Response) => {
    try {
      const cascade = req.query.cascade === "true";
      await deps.deleteGraphNode(req.params.campaignId, req.params.nodeId, cascade);
      res.status(204).end();
    } catch (err) {
      res.status(graphEditStatus(err)).json({ ok: false, error: (err as Error).message });
    }
  });

  router.post("/graph/edges", requireRole("owner"), requireKnowledgeGraph, async (req: Request, res: Response) => {
    try {
      const input = z.object({
        fromId: z.string().trim().min(1),
        toId: z.string().trim().min(1),
        type: z.string().trim().min(1),
        description: z.string().trim().default(""),
      }).parse(req.body ?? {});
      res.status(201).json(await deps.createGraphEdge(req.params.campaignId, input));
    } catch (err) {
      res.status(graphEditStatus(err)).json({ ok: false, error: (err as Error).message });
    }
  });

  router.patch("/graph/edges/:edgeId", requireRole("owner"), requireKnowledgeGraph, async (req: Request, res: Response) => {
    try {
      const body = z.object({
        type: z.string().trim().min(1).optional(),
        description: z.string().trim().optional(),
        expectedVersion: z.number().int().optional(),
      }).parse(req.body ?? {});
      const { expectedVersion, ...patch } = body;
      res.json(await deps.updateGraphEdge(req.params.campaignId, req.params.edgeId, patch, expectedVersion));
    } catch (err) {
      res.status(graphEditStatus(err)).json({ ok: false, error: (err as Error).message });
    }
  });

  router.delete("/graph/edges/:edgeId", requireRole("owner"), requireKnowledgeGraph, async (req: Request, res: Response) => {
    try {
      await deps.deleteGraphEdge(req.params.campaignId, req.params.edgeId);
      res.status(204).end();
    } catch (err) {
      res.status(graphEditStatus(err)).json({ ok: false, error: (err as Error).message });
    }
  });

  return router;
}
