import express, { Router, type Request, type Response, type NextFunction, type RequestHandler } from "express";
import type pg from "pg";
import type { SessionRegistry } from "../../session/session-manager.js";
import {
  listSessions,
  getSessionDetail,
  getSessionUploadGateStatus,
  getPersistedSessionChunks,
  getPersistedSessionChunkDetail,
  SessionOperationError,
} from "../../session/session-manager.js";
import type { CampaignManager } from "../../campaign/campaign-manager.js";
import { resolveAccountId } from "../../identity/identity.js";
import { hasRecordingConsent } from "../../privacy/consent.js";
import { audioMimeType, hasExpectedAudioContainer, sendApiError } from "./route-helpers.js";

export interface SessionRouterDeps {
  deleteSession: (campaignId: string, sessionId: string, deletedBy: string) => Promise<void>;
  previewSessionRemoval: (campaignId: string, sessionId: string) => Promise<{ nodesRemoved: number; edgesRemoved: number; nodesRetained: number }>;
  pool: pg.Pool;
  restoreSession: (campaignId: string, sessionId: string) => Promise<void>;
  purgeSessionNow: (campaignId: string, sessionId: string) => Promise<void>;
  startSession: (campaignId: string, opts: { name?: string; initialDescription?: string; carryoverContext?: string; stylePresetId?: string; styleCustomText?: string }) => Promise<void>;
  continueSession: (campaignId: string, sessionId: string) => Promise<void>;
  updateSessionMeta: (campaignId: string, sessionId: string, patch: { name?: string; initialDescription?: string; stylePresetId?: string | null; styleCustomText?: string | null }) => Promise<void>;
  campaign?: CampaignManager;
  campaignsDir: string;
  sessions: SessionRegistry;
  uploadChunk: (campaignId: string, sessionId: string, buffer: Buffer, contentType?: string, localId?: string) => Promise<{ chunkId: string; sessionId?: string }>;
  beginRecording: (campaignId: string, sessionId: string) => Promise<void>;
  stopSession: (campaignId: string) => Promise<void>;
  pauseRecording: (campaignId: string) => Promise<void>;
  resumeRecording: (campaignId: string) => Promise<void>;
  recordingHeartbeat: (campaignId: string) => Promise<void>;
  recapThresholds?: { minImages: number; captionCoverageMin: number };
  config: {
    maxChunkUploadBytes: number;
  };
  checkActiveSessionLimit: (ownerId: string) => Promise<{ ok: false; error: string } | undefined>;
  requireRole: (role: "owner" | "player" | "viewer") => RequestHandler;
  spendRateLimit: RequestHandler[];
  spendCap: RequestHandler;
  mutation: (fn: (req: Request, res: Response, next?: NextFunction) => Promise<unknown>) => RequestHandler;
  validateSessionIds: (campaignId: string, sessionId: string) => void;
}

export function createSessionRouter(deps: SessionRouterDeps): Router {
  const router = Router({ mergeParams: true });

  // 1. DELETE /sessions/:id
  router.delete("/sessions/:id", deps.requireRole("owner"), deps.mutation(async (req, res) => {
    try {
      deps.validateSessionIds(req.params.campaignId, req.params.id);
      await deps.deleteSession(req.params.campaignId, req.params.id, req.owner!.ownerId);
      res.json({ ok: true });
    } catch (err) {
      const status = err instanceof SessionOperationError ? err.status : 500;
      if (status === 500) console.error("Session deletion failed:", err);
      res.status(status).json({
        ok: false,
        error: status === 500
          ? "Could not delete the session completely. Please retry."
          : (err as Error).message,
      });
    }
  }));

  // 2. GET /sessions/:id/delete-preview
  router.get("/sessions/:id/delete-preview", deps.requireRole("owner"), async (req: Request, res: Response) => {
    try {
      deps.validateSessionIds(req.params.campaignId, req.params.id);
      res.json(await deps.previewSessionRemoval(req.params.campaignId, req.params.id));
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  // 3. GET /sessions/trash
  router.get("/sessions/trash", deps.requireRole("owner"), async (req: Request, res: Response) => {
    const trashRes = await deps.pool.query<{ slug: string; name: string | null; deleted_at: string; deleted_by: string | null }>(
      `SELECT slug, name, deleted_at, deleted_by FROM game_sessions WHERE campaign_id = $1 AND deleted_at IS NOT NULL ORDER BY deleted_at DESC`,
      [req.params.campaignId],
    );
    res.json(trashRes.rows.map((r) => ({ id: r.slug, name: r.name ?? undefined, deletedAt: r.deleted_at, deletedBy: r.deleted_by ?? undefined })));
  });

  // 4. POST /sessions/:id/restore
  router.post("/sessions/:id/restore", deps.requireRole("owner"), deps.mutation(async (req, res) => {
    try {
      deps.validateSessionIds(req.params.campaignId, req.params.id);
      await deps.restoreSession(req.params.campaignId, req.params.id);
      res.json({ ok: true });
    } catch (err) {
      sendApiError(res, err);
    }
  }));

  // 5. DELETE /sessions/:id/purge
  router.delete("/sessions/:id/purge", deps.requireRole("owner"), deps.mutation(async (req, res) => {
    try {
      deps.validateSessionIds(req.params.campaignId, req.params.id);
      await deps.purgeSessionNow(req.params.campaignId, req.params.id);
      res.json({ ok: true });
    } catch (err) {
      sendApiError(res, err);
    }
  }));

  // 6. POST /sessions/delete-test-sessions
  router.post("/sessions/delete-test-sessions", deps.requireRole("owner"), deps.mutation(async (req: Request, res: Response) => {
    const candidates = (await listSessions(deps.pool, req.params.campaignId)).filter((s) => s.testMode);
    const deleted: string[] = [];
    const skipped: { id: string; error: string }[] = [];
    for (const s of candidates) {
      try {
        await deps.deleteSession(req.params.campaignId, s.id, req.owner!.ownerId);
        deleted.push(s.id);
      } catch (err) {
        skipped.push({ id: s.id, error: (err as Error).message });
      }
    }
    res.json({ ok: true, deleted, skipped });
  }));

  // 7. GET /sessions
  router.get("/sessions", async (req: Request, res: Response) => {
    res.json(await listSessions(deps.pool, req.params.campaignId, deps.recapThresholds));
  });

  // 8. POST /sessions/start
  router.post("/sessions/start", deps.requireRole("owner"), ...deps.spendRateLimit, deps.spendCap, deps.mutation(async (req: Request, res: Response) => {
    try {
      const activeLimit = await deps.checkActiveSessionLimit(req.owner!.ownerId);
      if (activeLimit) { res.status(429).json(activeLimit); return; }
      if (!await hasRecordingConsent(deps.pool, req.params.campaignId, resolveAccountId(req.owner!.ownerId))) {
        res.status(409).json({ ok: false, code: "RECORDING_CONSENT_REQUIRED", error: "Confirm that everyone at the table has agreed to be recorded before starting a session." });
        return;
      }
      const { name, initialDescription, carryoverContext, stylePresetId, styleCustomText } = req.body ?? {};
      await deps.startSession(req.params.campaignId, { name, initialDescription, carryoverContext, stylePresetId, styleCustomText });
      res.json({ ok: true });
    } catch (err) {
      const preflight = err as Error & { status?: number; readiness?: unknown };
      res.status(preflight.status ?? 500).json({ ok: false, error: preflight.message, readiness: preflight.readiness });
    }
  }));

  // 9. POST /sessions/:id/continue
  router.post("/sessions/:id/continue", deps.requireRole("owner"), ...deps.spendRateLimit, deps.spendCap, deps.mutation(async (req: Request, res: Response) => {
    try {
      const activeLimit = await deps.checkActiveSessionLimit(req.owner!.ownerId);
      if (activeLimit) { res.status(429).json(activeLimit); return; }
      if (deps.campaign) {
        const readiness = await deps.campaign.getVisualReadiness(req.params.campaignId);
        if (!readiness.ready) { res.status(409).json({ ok: false, code: readiness.code, reasons: readiness.reasons, readiness }); return; }
      }
      await deps.continueSession(req.params.campaignId, req.params.id);
      res.json({ ok: true });
    } catch (err) {
      sendApiError(res, err);
    }
  }));

  // 10. PATCH /sessions/:id
  router.patch("/sessions/:id", deps.requireRole("owner"), deps.mutation(async (req: Request, res: Response) => {
    try {
      const { name, initialDescription, stylePresetId, styleCustomText } = req.body ?? {};
      await deps.updateSessionMeta(req.params.campaignId, req.params.id, { name, initialDescription, stylePresetId, styleCustomText });
      res.json({ ok: true });
    } catch (err) {
      sendApiError(res, err);
    }
  }));

  // 11. GET /sessions/:id
  router.get("/sessions/:id", async (req: Request, res: Response) => {
    const campaignPhotoUrl = deps.campaign
      ? await deps.campaign.getCampaign(req.params.campaignId).then((c) => c.campaignPhotoUrl, () => undefined)
      : undefined;
    const detail = await getSessionDetail(deps.pool, req.params.campaignId, req.params.id, campaignPhotoUrl);
    if (!detail) {
      res.status(404).json({ ok: false, error: "Session not found" });
      return;
    }
    const snap = deps.sessions.peek(req.params.campaignId)?.snapshot();
    const isLivePaused = snap?.campaignId === req.params.campaignId && snap?.sessionId === req.params.id && snap?.status === "PAUSED";
    res.json({ ...detail, isPaused: isLivePaused });
  });

  // 12. GET /sessions/:id/chunks
  router.get("/sessions/:id/chunks", async (req: Request, res: Response) => {
    try {
      deps.validateSessionIds(req.params.campaignId, req.params.id);
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
      return;
    }
    const chunks = await getPersistedSessionChunks(deps.pool, req.params.campaignId, req.params.id);
    if (!chunks) {
      res.status(404).json({ ok: false, error: "Session not found" });
      return;
    }
    res.json({ ok: true, chunks });
  });

  // 13. GET /sessions/:id/chunks/:chunkId
  router.get("/sessions/:id/chunks/:chunkId", async (req: Request, res: Response) => {
    try {
      deps.validateSessionIds(req.params.campaignId, req.params.id);
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
      return;
    }
    const detail = await getPersistedSessionChunkDetail(deps.pool, deps.campaignsDir, req.params.campaignId, req.params.id, req.params.chunkId);
    if (!detail) {
      res.status(404).json({ ok: false, error: "Chunk not found" });
      return;
    }
    const speakerAttribution = detail.speakerAttribution
      ? {
          strategy: detail.speakerAttribution.strategy,
          speakers: detail.speakerAttribution.speakers.map((s) => ({
            label: s.label,
            character: s.confidence === "high" ? s.character : null,
            confidence: s.confidence,
          })),
        }
      : undefined;
    res.json({ ok: true, ...detail, speakerAttribution });
  });

  // 14. POST /sessions/:id/chunks
  router.post(
    "/sessions/:id/chunks",
    deps.requireRole("owner"),
    ...deps.spendRateLimit,
    deps.spendCap,
    (req: Request, res: Response, next) => {
      if (!audioMimeType(req.get("content-type"))) {
        res.status(415).json({ ok: false, error: "Content-Type must be audio/webm or audio/ogg" });
        return;
      }
      next();
    },
    express.raw({ type: (req) => Boolean(audioMimeType(req.headers["content-type"])), limit: deps.config.maxChunkUploadBytes }),
    deps.mutation(async (req: Request, res: Response) => {
      try {
        deps.validateSessionIds(req.params.campaignId, req.params.id);
        const gate = await getSessionUploadGateStatus(deps.pool, req.params.campaignId, req.params.id);
        if (gate === "not_found") {
          res.status(404).json({ ok: false, error: "Session not found" });
          return;
        }
        if (gate === "deleted") {
          res.status(410).json({ ok: false, error: "This session has been deleted." });
          return;
        }
        const buffer = req.body as Buffer;
        if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
          res.status(400).json({ ok: false, error: "No audio data received" });
          return;
        }
        const contentType = audioMimeType(req.get("content-type"));
        if (!contentType || !hasExpectedAudioContainer(buffer, contentType)) {
          res.status(415).json({ ok: false, error: "Audio data does not match its Content-Type" });
          return;
        }
        const localId = req.headers["x-chunk-local-id"];
        const { chunkId, sessionId: landedSessionId } = await deps.uploadChunk(
          req.params.campaignId,
          req.params.id,
          buffer,
          contentType,
          typeof localId === "string" ? localId : undefined,
        );
        res.status(202).json({ ok: true, chunkId, ...(landedSessionId ? { lateSessionId: landedSessionId } : {}) });
      } catch (err) {
        const status = err instanceof SessionOperationError ? err.status : 500;
        res.status(status).json({ ok: false, error: (err as Error).message });
      }
    }),
  );

  // 15. POST /sessions/:id/recording/start
  router.post("/sessions/:id/recording/start", deps.requireRole("owner"), deps.mutation(async (req: Request, res: Response) => {
    try {
      deps.validateSessionIds(req.params.campaignId, req.params.id);
      if (deps.campaign) {
        const readiness = await deps.campaign.getVisualReadiness(req.params.campaignId);
        if (!readiness.ready) { res.status(409).json({ ok: false, code: readiness.code, reasons: readiness.reasons, readiness }); return; }
      }
      await deps.beginRecording(req.params.campaignId, req.params.id);
      res.json({ ok: true });
    } catch (err) {
      const status = err instanceof SessionOperationError ? err.status : 500;
      res.status(status).json({ ok: false, error: (err as Error).message });
    }
  }));

  // 16. POST /session/stop
  router.post("/session/stop", deps.requireRole("owner"), deps.mutation(async (req: Request, res: Response) => {
    try {
      await deps.stopSession(req.params.campaignId);
      res.json({ ok: true });
    } catch (err) {
      sendApiError(res, err);
    }
  }));

  // 17. POST /session/recording/pause
  router.post("/session/recording/pause", deps.requireRole("owner"), deps.mutation(async (req: Request, res: Response) => {
    try {
      await deps.pauseRecording(req.params.campaignId);
      res.json({ ok: true });
    } catch (err) {
      sendApiError(res, err);
    }
  }));

  // 18. POST /session/recording/resume
  router.post("/session/recording/resume", deps.requireRole("owner"), deps.mutation(async (req: Request, res: Response) => {
    try {
      await deps.resumeRecording(req.params.campaignId);
      res.json({ ok: true });
    } catch (err) {
      sendApiError(res, err);
    }
  }));

  // 19. POST /session/recording/heartbeat
  router.post("/session/recording/heartbeat", deps.requireRole("owner"), async (req: Request, res: Response) => {
    try {
      await deps.recordingHeartbeat(req.params.campaignId);
      res.json({ ok: true });
    } catch (err) {
      sendApiError(res, err);
    }
  });

  return router;
}
