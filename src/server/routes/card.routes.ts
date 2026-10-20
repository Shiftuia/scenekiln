import { Router } from "express";
import type { Request, Response } from "express";
import { z } from "zod";
import { requireRole } from "../../identity/membership.js";
import { FACT_NODE_TYPES } from "../../facts/types.js";
import { CardNotFoundError } from "../../cards/card-manager.js";

export interface CardRouteDeps {
  getCampaignCards: (campaignId: string) => Promise<unknown>;
  reviewCard: (campaignId: string, cardId: string, decision: "confirmed" | "rejected") => Promise<void>;
  createCard: (campaignId: string, input: { name: string; type: string; description?: string }) => Promise<unknown>;
  updateCard: (campaignId: string, cardId: string, patch: { name?: string; description?: string; type?: string }) => Promise<unknown>;
  deleteCard: (campaignId: string, cardId: string) => Promise<void>;
}

const cardEditStatus = (err: unknown): number => {
  if (err instanceof z.ZodError) return 400;
  if (err instanceof CardNotFoundError) return 404;
  return 500;
};

export function createCardRouter(deps: CardRouteDeps): Router {
  const router = Router({ mergeParams: true });

  router.get("/", async (req: Request, res: Response) => {
    try {
      res.json(await deps.getCampaignCards(req.params.campaignId));
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  router.post("/review", requireRole("owner"), async (req: Request, res: Response) => {
    try {
      const { cardId, decision } = z.object({
        cardId: z.string().uuid(),
        decision: z.enum(["confirmed", "rejected"]),
      }).parse(req.body);
      await deps.reviewCard(req.params.campaignId, cardId, decision);
      res.json({ ok: true });
    } catch (err) {
      res.status(cardEditStatus(err)).json({ ok: false, error: (err as Error).message });
    }
  });

  router.post("/", requireRole("owner"), async (req: Request, res: Response) => {
    try {
      const input = z.object({
        name: z.string().trim().min(1),
        type: z.enum(FACT_NODE_TYPES),
        description: z.string().trim().default(""),
      }).parse(req.body ?? {});
      res.status(201).json(await deps.createCard(req.params.campaignId, input));
    } catch (err) {
      res.status(cardEditStatus(err)).json({ ok: false, error: (err as Error).message });
    }
  });

  router.patch("/:cardId", requireRole("owner"), async (req: Request, res: Response) => {
    try {
      const patch = z.object({
        name: z.string().trim().min(1).optional(),
        description: z.string().trim().optional(),
        type: z.enum(FACT_NODE_TYPES).optional(),
      }).parse(req.body ?? {});
      res.json(await deps.updateCard(req.params.campaignId, req.params.cardId, patch));
    } catch (err) {
      res.status(cardEditStatus(err)).json({ ok: false, error: (err as Error).message });
    }
  });

  router.delete("/:cardId", requireRole("owner"), async (req: Request, res: Response) => {
    try {
      await deps.deleteCard(req.params.campaignId, req.params.cardId);
      res.status(204).end();
    } catch (err) {
      res.status(cardEditStatus(err)).json({ ok: false, error: (err as Error).message });
    }
  });

  return router;
}
