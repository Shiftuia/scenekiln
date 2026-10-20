import { Router, type Request, type Response, type RequestHandler } from "express";
import { z } from "zod";
import type pg from "pg";
import { requireRole } from "../../identity/membership.js";
import type { SpendGate } from "../../identity/edition.js";
import type { LLMProvider } from "../../llm/provider.js";
import type { GlobalSettings } from "../../types.js";
import { knowledgeNotesShouldRun } from "../../settings/knowledge-gates.js";
import { InsufficientBalanceError } from "../../billing/ledger.js";
import { PaidCallsDisabledError } from "../../costs/paid-calls-guard.js";
import { config } from "../../config.js";
import { askKnowledge } from "../../knowledge/qa.js";
import {
  getCoreEntity,
  updateCoreEntity,
  mergeCoreEntities,
  splitCoreEntity,
  getCoreThread,
  updateCoreThread,
  getCoreEntitySourcesDetailed,
  getActiveCoreEntities,
  getCoreThreads,
} from "../../knowledge/core/storage.js";
import { renderCore } from "../../knowledge/core/render.js";
import type { EmbeddingProvider } from "../../knowledge/embeddings.js";
import { buildSessionNotes, enqueueNotesForEndedSession } from "../../knowledge/notes/notes-builder.js";

export interface KnowledgeRouteDeps {
  pool: pg.Pool;
  campaignsDir?: string;
  llm?: LLMProvider;
  embedder?: EmbeddingProvider;
  spendGate?: SpendGate;
  spendRateLimit?: RequestHandler[];
  spendCap?: RequestHandler;
  getSettings?: () => GlobalSettings;
  askKnowledge?: (
    campaignId: string,
    question: string,
    sessionId?: string | number,
  ) => Promise<unknown>;
  buildSessionNotes?: typeof buildSessionNotes;
  enqueueNotesForEndedSession?: typeof enqueueNotesForEndedSession;
}

export function createKnowledgeRouter(deps: KnowledgeRouteDeps): Router {
  const router = Router({ mergeParams: true });

  const requireKnowledgeNotes: RequestHandler = function requireKnowledgeNotes(_req: Request, res: Response, next) {
    const settings = deps.getSettings?.() ?? {};
    if (!knowledgeNotesShouldRun(settings)) {
      res.status(409).json({ error: "knowledge_v2_disabled" });
      return;
    }
    next();
  };

  /** Ask/build both need an LLM call; fail fast with a controlled 409 instead of letting PaidCallsDisabledError reach the generic 500 handler (bug: all 3 live smoke questions returned 500). */
  const requirePaidCalls: RequestHandler = function requirePaidCalls(_req: Request, res: Response, next) {
    if (!config.paidCallsEnabled) {
      res.status(409).json({ error: "paid_calls_disabled", message: "Paid calls are disabled on this instance — answers need an LLM call." });
      return;
    }
    next();
  };

  // POST /api/campaigns/:campaignId/knowledge/ask
  const spendRateLimit = deps.spendRateLimit ?? [];
  const spendCap = deps.spendCap;

  router.post(
    "/ask",
    requireRole("player"),
    requireKnowledgeNotes,
    ...spendRateLimit,
    ...(spendCap ? [spendCap] : []),
    async (req: Request, res: Response) => {
      try {
        const body = z.object({
          question: z.string().trim().min(1).max(2000),
          sessionId: z.union([z.string().trim().min(1), z.number().int()]).optional(),
        }).parse(req.body ?? {});

        if (deps.askKnowledge) {
          const result = await deps.askKnowledge(req.params.campaignId, body.question, body.sessionId);
          res.json(result);
          return;
        }

        if (!deps.llm) {
          throw new Error("LLM provider not configured");
        }

        const result = await askKnowledge(deps.pool, deps.llm, req.params.campaignId, body.question, {
          sessionId: body.sessionId,
          spendGate: deps.spendGate,
          embedder: deps.embedder,
        });
        res.json(result);
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          res.status(402).json({ ok: false, error: err.message });
          return;
        }
        if (err instanceof PaidCallsDisabledError) {
          res.status(409).json({ ok: false, error: "paid_calls_disabled", message: err.message });
          return;
        }
        res.status(err instanceof z.ZodError ? 400 : 500).json({ ok: false, error: (err as Error).message });
      }
    },
  );

  // GET /api/campaigns/:campaignId/knowledge/core
  // Returns ALL non-merged entities/threads for the UI (cards page, counters) plus the
  // prompt-budgeted markdown/tokenCount from renderCore for display/debug purposes.
  // renderCore's trimming is for the LLM context budget (Q&A) and must never gate what the GM sees.
  router.get("/core", async (req: Request, res: Response) => {
    try {
      const campaignId = req.params.campaignId;
      const [core, allEntities, allThreads, sourcesMap] = await Promise.all([
        renderCore(deps.pool, campaignId),
        getActiveCoreEntities(deps.pool, campaignId),
        getCoreThreads(deps.pool, campaignId),
        getCoreEntitySourcesDetailed(deps.pool, campaignId),
      ]);
      const entitiesWithSources = allEntities.map((e) => ({
        ...e,
        sources: sourcesMap.get(e.id) ?? [],
      }));
      res.json({
        ok: true,
        markdown: core.markdown,
        tokenCount: core.tokenCount,
        entities: entitiesWithSources,
        threads: allThreads,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  // GET /api/campaigns/:campaignId/knowledge/citations/:id
  router.get("/citations/:id", async (req: Request, res: Response) => {
    try {
      const { campaignId, id } = req.params;
      const chunkRes = await deps.pool.query<{
        id: string;
        source: string;
        session_id: number | string;
        chunk_index: number | null;
        text: string;
      }>(
        `SELECT id, source, session_id, chunk_index, text
         FROM knowledge_chunks
         WHERE campaign_id = $1 AND id = $2`,
        [campaignId, id],
      );
      if (chunkRes.rows[0]) {
        res.json({
          ok: true,
          citation: {
            id: chunkRes.rows[0].id,
            kind: chunkRes.rows[0].source === "note_record" ? "record" : "passage",
            sessionId: Number(chunkRes.rows[0].session_id),
            chunkIndex: chunkRes.rows[0].chunk_index,
            text: chunkRes.rows[0].text,
          },
        });
        return;
      }

      const noteRecRes = await deps.pool.query<{
        id: string;
        session_id: number | string;
        text: string;
      }>(
        `SELECT id, session_id, text
         FROM note_records
         WHERE campaign_id = $1 AND id = $2`,
        [campaignId, id],
      );
      if (noteRecRes.rows[0]) {
        res.json({
          ok: true,
          citation: {
            id: noteRecRes.rows[0].id,
            kind: "record",
            sessionId: Number(noteRecRes.rows[0].session_id),
            chunkIndex: null,
            text: noteRecRes.rows[0].text,
          },
        });
        return;
      }

      res.status(404).json({ ok: false, error: "Citation not found" });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  // PATCH /api/campaigns/:campaignId/knowledge/entities/:id
  router.patch("/entities/:id", requireRole("owner"), async (req: Request, res: Response) => {
    try {
      const body = z.object({
        name: z.string().trim().min(1).optional(),
        canonical_name: z.string().trim().min(1).optional(),
        aliases: z.array(z.string().trim()).optional(),
        summary: z.string().optional(),
        status: z.string().optional(),
        current_status: z.string().optional(),
        kind: z.enum(["character", "item", "place", "monster", "event", "faction", "quest"]).optional(),
        role: z.enum(["pc", "npc", "pet", "none"]).optional(),
        pinned: z.boolean().optional(),
      }).parse(req.body ?? {});

      const entity = await getCoreEntity(deps.pool, req.params.campaignId, req.params.id);
      if (!entity) {
        res.status(404).json({ ok: false, error: `Entity not found: ${req.params.id}` });
        return;
      }

      const lockedFields = new Set(entity.locked_fields);
      const patch: Parameters<typeof updateCoreEntity>[2] = {};

      const nameVal = body.canonical_name ?? body.name;
      if (body.kind !== undefined) {
        patch.kind = body.kind;
        lockedFields.add("kind");
      }
      if (body.role !== undefined) {
        patch.role = body.role;
        lockedFields.add("role");
      }
      if (nameVal !== undefined) {
        patch.canonical_name = nameVal;
        lockedFields.add("canonical_name");
      }
      if (body.aliases !== undefined) {
        patch.aliases = body.aliases;
        lockedFields.add("aliases");
      }
      if (body.summary !== undefined) {
        patch.summary = body.summary;
        lockedFields.add("summary");
      }
      const statusVal = body.current_status ?? body.status;
      if (statusVal !== undefined) {
        patch.current_status = statusVal;
        lockedFields.add("current_status");
      }
      if (body.pinned !== undefined) {
        patch.pinned = body.pinned;
        lockedFields.add("pinned");
      }

      patch.locked_fields = Array.from(lockedFields);

      const updated = await updateCoreEntity(deps.pool, entity.id, patch);
      res.json({ ok: true, entity: updated });
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json({ ok: false, error: err.message });
      } else {
        res.status(500).json({ ok: false, error: (err as Error).message });
      }
    }
  });

  // POST /api/campaigns/:campaignId/knowledge/entities/:id/merge
  router.post("/entities/:id/merge", requireRole("owner"), async (req: Request, res: Response) => {
    try {
      const { intoId } = z.object({
        intoId: z.string().uuid(),
      }).parse(req.body ?? {});

      const merged = await mergeCoreEntities(deps.pool, req.params.campaignId, req.params.id, intoId);
      res.json({ ok: true, source: merged.source, target: merged.target });
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json({ ok: false, error: err.message });
      } else if ((err as Error).message.includes("not found")) {
        res.status(404).json({ ok: false, error: (err as Error).message });
      } else {
        res.status(500).json({ ok: false, error: (err as Error).message });
      }
    }
  });

  // POST /api/campaigns/:campaignId/knowledge/entities/:id/split
  router.post("/entities/:id/split", requireRole("owner"), async (req: Request, res: Response) => {
    try {
      const body = z.object({
        aliasesOrSourceIds: z.array(z.string().trim()).min(1),
        name: z.string().trim().min(1).optional(),
        newName: z.string().trim().min(1).optional(),
      }).parse(req.body ?? {});

      const split = await splitCoreEntity(deps.pool, req.params.campaignId, req.params.id, {
        aliasesOrSourceIds: body.aliasesOrSourceIds,
        newName: body.newName ?? body.name,
      });
      res.json({ ok: true, source: split.source, newEntity: split.newEntity });
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json({ ok: false, error: err.message });
      } else if ((err as Error).message.includes("not found")) {
        res.status(404).json({ ok: false, error: (err as Error).message });
      } else {
        res.status(500).json({ ok: false, error: (err as Error).message });
      }
    }
  });

  // PATCH /api/campaigns/:campaignId/knowledge/threads/:id
  router.patch("/threads/:id", requireRole("owner"), async (req: Request, res: Response) => {
    try {
      const body = z.object({
        title: z.string().trim().min(1).optional(),
        summary: z.string().optional(),
        status: z.enum(["open", "progressed", "closed"]).optional(),
        pinned: z.boolean().optional(),
      }).parse(req.body ?? {});

      const thread = await getCoreThread(deps.pool, req.params.campaignId, req.params.id);
      if (!thread) {
        res.status(404).json({ ok: false, error: `Thread not found: ${req.params.id}` });
        return;
      }

      const lockedFields = new Set(thread.locked_fields);
      const patch: Parameters<typeof updateCoreThread>[2] = {};

      if (body.title !== undefined) {
        patch.title = body.title;
        lockedFields.add("title");
      }
      if (body.summary !== undefined) {
        patch.summary = body.summary;
        lockedFields.add("summary");
      }
      if (body.status !== undefined) {
        patch.status = body.status;
        lockedFields.add("status");
      }
      if (body.pinned !== undefined) {
        patch.pinned = body.pinned;
        lockedFields.add("pinned");
      }

      patch.locked_fields = Array.from(lockedFields);

      const updated = await updateCoreThread(deps.pool, thread.id, patch);
      res.json({ ok: true, thread: updated });
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json({ ok: false, error: err.message });
      } else {
        res.status(500).json({ ok: false, error: (err as Error).message });
      }
    }
  });

  // POST /api/campaigns/:campaignId/knowledge/threads/:id/close
  router.post("/threads/:id/close", requireRole("owner"), async (req: Request, res: Response) => {
    try {
      const thread = await getCoreThread(deps.pool, req.params.campaignId, req.params.id);
      if (!thread) {
        res.status(404).json({ ok: false, error: `Thread not found: ${req.params.id}` });
        return;
      }

      const lockedFields = new Set(thread.locked_fields);
      lockedFields.add("status");

      const updated = await updateCoreThread(deps.pool, thread.id, {
        status: "closed",
        locked_fields: Array.from(lockedFields),
      });
      res.json({ ok: true, thread: updated });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  // GET /api/campaigns/:campaignId/knowledge/notes
  router.get("/notes", async (req: Request, res: Response) => {
    try {
      const { campaignId } = req.params;
      const resQuery = await deps.pool.query<{
        session_id: number | string;
        session_slug: string;
        session_name: string;
        notes_id: string | null;
        status: string | null;
        cost_micros: number | string | null;
        metrics: unknown;
        model: string | null;
        created_at: string | null;
        updated_at: string | null;
      }>(
        `SELECT gs.id AS session_id, gs.slug AS session_slug, gs.name AS session_name,
                sn.id AS notes_id, sn.status, sn.cost_micros, sn.metrics, sn.model,
                sn.created_at, sn.updated_at
         FROM game_sessions gs
         LEFT JOIN session_notes sn ON sn.session_id = gs.id AND sn.campaign_id = gs.campaign_id
         WHERE gs.campaign_id = $1 AND gs.deleted_at IS NULL
         ORDER BY gs.created_at DESC, gs.id DESC`,
        [campaignId],
      );

      const notes = resQuery.rows.map((r) => {
        const costMicros = r.cost_micros !== null ? Number(r.cost_micros) : 0;
        return {
          sessionId: Number(r.session_id),
          sessionSlug: r.session_slug,
          sessionName: r.session_name,
          notesId: r.notes_id ?? null,
          status: r.status ?? "pending",
          costMicros,
          costUsd: Math.round((costMicros / 1_000_000) * 10000) / 10000,
          metrics: r.metrics ?? {},
          model: r.model ?? null,
          createdAt: r.created_at ?? null,
          updatedAt: r.updated_at ?? null,
        };
      });

      res.json({ ok: true, notes });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  // GET /api/campaigns/:campaignId/knowledge/notes/:sessionId/estimate
  router.get("/notes/:sessionId/estimate", requireRole("player"), async (req: Request, res: Response) => {
    try {
      const { campaignId, sessionId } = req.params;
      if (!deps.campaignsDir) {
        throw new Error("campaignsDir not configured");
      }
      if (!deps.llm) {
        throw new Error("LLM provider not configured");
      }
      const builder = deps.buildSessionNotes ?? buildSessionNotes;
      const result = await builder(
        deps.pool,
        deps.campaignsDir,
        deps.llm,
        campaignId,
        sessionId,
        { dryRun: true },
        deps.spendGate,
      );
      res.json({
        ok: true,
        estimatedTokens: result.estimatedTokens ?? 0,
        estimatedCostUsd: result.estimatedCostUsd ?? 0.02,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  // POST /api/campaigns/:campaignId/knowledge/notes/:sessionId/build
  router.post(
    "/notes/:sessionId/build",
    requireRole("owner"),
    requireKnowledgeNotes,
    requirePaidCalls,
    ...spendRateLimit,
    ...(spendCap ? [spendCap] : []),
    async (req: Request, res: Response) => {
      try {
        const { campaignId, sessionId } = req.params;
        if (!deps.campaignsDir) {
          throw new Error("campaignsDir not configured");
        }
        if (!deps.llm) {
          throw new Error("LLM provider not configured");
        }

        const enqueuer = deps.enqueueNotesForEndedSession ?? enqueueNotesForEndedSession;
        void enqueuer(
          {
            pool: deps.pool,
            campaignsDir: deps.campaignsDir,
            llm: deps.llm,
            spendGate: deps.spendGate,
            getSettings: deps.getSettings ?? (() => ({})),
            buildNotes: deps.buildSessionNotes,
          },
          campaignId,
          sessionId,
          { force: true },
        );

        res.status(202).json({ ok: true, status: "running" });
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          res.status(402).json({ ok: false, error: err.message });
          return;
        }
        if (err instanceof PaidCallsDisabledError) {
          res.status(409).json({ ok: false, error: "paid_calls_disabled", message: err.message });
          return;
        }
        res.status(500).json({ ok: false, error: (err as Error).message });
      }
    },
  );

  return router;
}
