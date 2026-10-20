import express, { Router, type Request, type Response, type NextFunction, type RequestHandler } from "express";
import path from "node:path";
import { writeFile, rm } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { z } from "zod";
import type pg from "pg";
import type { CampaignManager } from "../../campaign/campaign-manager.js";
import { ActiveReferenceDeleteError, listCampaigns } from "../../campaign/campaign-manager.js";
import type { CampaignGraphManager } from "../../facts/graph-manager.js";
import type { SessionRegistry } from "../../session/session-manager.js";
import type { ObjectStore } from "../../storage/object-store.js";
import { DiskObjectStore } from "../../storage/disk-object-store.js";
import { exportCampaignArchive, importCampaignArchive, type ListableObjectStore } from "../../campaign/campaign-transfer.js";
import { resolveAccountId } from "../../identity/identity.js";
import { getCampaignRole } from "../../identity/membership.js";
import { hasRecordingConsent, recordConsent, CONSENT_POLICY_VERSION } from "../../privacy/consent.js";
import { openPaidOperation } from "../../billing/paid-operation.js";
import { InsufficientBalanceError } from "../../billing/ledger.js";
import { PaidCallsDisabledError } from "../../costs/paid-calls-guard.js";
import type { SpendGate } from "../../identity/edition.js";
import type { GlobalSettings } from "../../types.js";
import { rateLimiter, byIp, byAccount } from "../rate-limit.js";

export interface CampaignCollectionRouterDeps {
  pool: pg.Pool;
  campaign: CampaignManager;
  campaignsDir: string;
  objectStore?: ObjectStore;
  config: {
    rateLimitWindowMs: number;
    rateLimitCampaignCreatePerAccount: number;
    rateLimitCampaignCreatePerIp: number;
    rateLimitBackend?: "memory" | "db";
    deploymentMode: "self-host" | "hosted";
    maxCampaignsPerAccount: number;
    maxCampaignArchiveBytes: number;
  };
  requireAuthenticatedOwner: RequestHandler;
}

export function createCampaignCollectionRouter(deps: CampaignCollectionRouterDeps): Router {
  const router = Router();

  // GET /api/campaigns
  router.get("/", deps.requireAuthenticatedOwner, async (req: Request, res: Response) => {
    res.json(await listCampaigns(deps.pool, resolveAccountId(req.owner!.ownerId)));
  });

  // GET /api/campaigns/current
  router.get("/current", deps.requireAuthenticatedOwner, async (req: Request, res: Response) => {
    const campaignId = await deps.campaign.getCurrentCampaignId(resolveAccountId(req.owner!.ownerId));
    res.json({ campaignId: campaignId && (await getCampaignRole(deps.pool, campaignId, req.owner!.ownerId)) ? campaignId : undefined });
  });

  // POST /api/campaigns
  router.post(
    "/",
    deps.requireAuthenticatedOwner,
    rateLimiter(deps.pool, {
      windowMs: deps.config.rateLimitWindowMs,
      max: deps.config.rateLimitCampaignCreatePerAccount,
      keyFn: byAccount,
      label: "campaign-create-account",
      backend: deps.config.rateLimitBackend,
    }),
    rateLimiter(deps.pool, {
      windowMs: deps.config.rateLimitWindowMs,
      max: deps.config.rateLimitCampaignCreatePerIp,
      keyFn: byIp,
      label: "campaign-create-ip",
      backend: deps.config.rateLimitBackend,
    }),
    async (req: Request, res: Response) => {
      try {
        const name = String(req.body?.name ?? "").trim();
        if (!name) throw new Error("Campaign name is required");
        const gameMasterName = z.string().trim().optional().parse(req.body?.gameMasterName);
        const existing = await listCampaigns(deps.pool, resolveAccountId(req.owner!.ownerId));
        const ownedCount = existing.filter((c) => c.ownerId === req.owner!.ownerId).length;
        if (deps.config.deploymentMode !== "self-host" && ownedCount >= deps.config.maxCampaignsPerAccount) {
          res.status(429).json({ ok: false, error: `Campaign limit reached (${deps.config.maxCampaignsPerAccount} per account).` });
          return;
        }
        const created = await deps.campaign.createCampaign(name, gameMasterName, req.owner!.ownerId);
        res.json(created);
      } catch (err) {
        res.status(500).json({ ok: false, error: (err as Error).message });
      }
    },
  );

  // POST /api/campaigns/import
  router.post(
    "/import",
    deps.requireAuthenticatedOwner,
    async (req: Request, res: Response, next: NextFunction) => {
      if (deps.config.deploymentMode !== "self-host") {
        const existing = await listCampaigns(deps.pool, resolveAccountId(req.owner!.ownerId));
        const ownedCount = existing.filter((c) => c.ownerId === req.owner!.ownerId).length;
        if (ownedCount >= deps.config.maxCampaignsPerAccount) {
          res.status(429).json({ ok: false, error: `Campaign limit reached (${deps.config.maxCampaignsPerAccount} per account).` });
          return;
        }
      }

      const lengthHeader = req.headers["content-length"];
      if (lengthHeader && Number(lengthHeader) > deps.config.maxCampaignArchiveBytes) {
        return next(
          Object.assign(new Error("File is too large"), {
            status: 413,
            statusCode: 413,
            type: "entity.too.large",
          }),
        );
      }

      const tempFile = path.join(tmpdir(), `scenekiln-import-${randomUUID()}.gz`);
      try {
        if (Buffer.isBuffer(req.body)) {
          if (req.body.length > deps.config.maxCampaignArchiveBytes) {
            return next(
              Object.assign(new Error("File is too large"), {
                status: 413,
                statusCode: 413,
                type: "entity.too.large",
              }),
            );
          }
          await writeFile(tempFile, req.body);
        } else {
          let tooLarge = false;
          let bytesCount = 0;
          const limitTransform = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              bytesCount += chunk.length;
              if (bytesCount > deps.config.maxCampaignArchiveBytes) {
                tooLarge = true;
                callback(
                  Object.assign(new Error("File is too large"), {
                    status: 413,
                    statusCode: 413,
                    type: "entity.too.large",
                  }),
                );
                return;
              }
              callback(null, chunk);
            },
          });

          try {
            await pipeline(req, limitTransform, createWriteStream(tempFile));
          } catch (streamErr) {
            if (tooLarge || (streamErr as { status?: number })?.status === 413) {
              return next(
                Object.assign(new Error("File is too large"), {
                  status: 413,
                  statusCode: 413,
                  type: "entity.too.large",
                }),
              );
            }
            throw streamErr;
          }
        }

        const result = await importCampaignArchive(
          deps.pool,
          deps.objectStore ?? new DiskObjectStore(deps.campaignsDir),
          resolveAccountId(req.owner!.ownerId),
          tempFile,
        );
        res.status(result.imported ? 201 : 200).json(result);
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      } finally {
        await rm(tempFile, { force: true }).catch(() => undefined);
      }
    },
  );

  return router;
}

export interface CampaignDetailRouterDeps {
  pool: pg.Pool;
  campaign: CampaignManager;
  sessions: SessionRegistry;
  graph: CampaignGraphManager;
  objectStore?: ObjectStore;
  campaignsDir: string;
  getSettings?: () => GlobalSettings;
  generateCharacterSheet?: (campaignId: string, characterId: string, usePhoto: boolean, ownerId?: string) => Promise<unknown>;
  spendGate?: SpendGate;
  uploadCampaignPhoto: (campaignId: string, buffer: Buffer, contentType?: string) => Promise<unknown>;
  clearCampaignPhoto: (campaignId: string) => Promise<unknown>;
  queueVisualGeneration?: (campaignId: string) => void;
  retryVisualGeneration?: (campaignId: string) => Promise<void>;
  selectCampaign: (campaignId: string, accountId?: number) => Promise<void>;
  requireRole: (role: "owner" | "player" | "viewer") => RequestHandler;
  spendRateLimit: RequestHandler[];
  spendCap: RequestHandler;
  config: {
    generationReserveUsd?: number;
  };
}

export function createCampaignDetailRouter(deps: CampaignDetailRouterDeps): Router {
  const router = Router({ mergeParams: true });

  // GET /api/campaigns/:campaignId/consent
  router.get("/consent", async (req: Request, res: Response) => {
    const confirmed = await hasRecordingConsent(deps.pool, req.params.campaignId, resolveAccountId(req.owner!.ownerId));
    res.json({ confirmed, policyVersion: CONSENT_POLICY_VERSION });
  });

  // POST /api/campaigns/:campaignId/consent
  router.post("/consent", deps.requireRole("owner"), async (req: Request, res: Response) => {
    await recordConsent(deps.pool, req.params.campaignId, resolveAccountId(req.owner!.ownerId));
    res.json({ ok: true, policyVersion: CONSENT_POLICY_VERSION });
  });

  // GET /api/campaigns/:campaignId/export
  router.get("/export", deps.requireRole("owner"), async (req: Request, res: Response) => {
    const tempFile = path.join(tmpdir(), `scenekiln-export-${randomUUID()}.json.gz`);
    try {
      await deps.sessions.peek(req.params.campaignId)?.flush();
      await exportCampaignArchive(
        deps.pool,
        (deps.objectStore ?? new DiskObjectStore(deps.campaignsDir)) as ListableObjectStore,
        req.params.campaignId,
        deps.graph,
        tempFile,
        { includeImages: deps.getSettings?.().exportIncludeImages === true },
      );
      res.setHeader("Content-Type", "application/gzip");
      res.setHeader("Content-Disposition", `attachment; filename="campaign-${req.params.campaignId}.scenekiln.json.gz"`);
      await pipeline(createReadStream(tempFile), res);
    } catch (error) {
      if (!res.headersSent) {
        const msg = (error as Error).message;
        const status = msg === "Unknown campaign" ? 404 : 400;
        res.status(status).json({ ok: false, error: msg });
      }
    } finally {
      await rm(tempFile, { force: true }).catch(() => undefined);
    }
  });

  // GET /api/campaigns/:campaignId
  router.get("/", async (req: Request, res: Response) => {
    try {
      res.json(await deps.campaign.getCampaignWithReferenceStatus(req.params.campaignId));
    } catch (err) {
      res.status(404).json({ ok: false, error: (err as Error).message });
    }
  });

  // GET /api/campaigns/:campaignId/style-preview
  router.get("/style-preview", async (req: Request, res: Response) => {
    try {
      const query = z
        .object({
          stylePresetId: z.string().trim().optional(),
          styleCustomText: z.string().trim().max(500).optional(),
        })
        .parse(req.query);
      const referencesOutOfStyle = await deps.campaign.previewStyleChange(req.params.campaignId, query);
      res.json({ referencesOutOfStyle });
    } catch (err) {
      res.status(err instanceof z.ZodError ? 400 : 500).json({ ok: false, error: (err as Error).message });
    }
  });

  // PUT /api/campaigns/:campaignId
  router.put("/", deps.requireRole("owner"), async (req: Request, res: Response) => {
    try {
      const patch = z
        .object({
          name: z.string().trim().min(1).optional(),
          gameMasterName: z.string().trim().optional(),
          stylePresetId: z.string().trim().optional(),
          styleCustomText: z.string().trim().max(500).optional(),
          allowBlood: z.boolean().optional(),
          referenceMode: z.enum(["group", "crops+group", "crops"]).optional(),
          language: z
            .string()
            .trim()
            .regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/, "Language must be a BCP-47 tag, e.g. ru, en, or he")
            .optional(),
          journeyTheme: z.enum(["neutral", "fantasy", "cyberpunk"]).optional(),
        })
        .parse(req.body ?? {});
      res.json(await deps.campaign.updateCampaign(req.params.campaignId, patch));
    } catch (err) {
      res.status(err instanceof z.ZodError ? 400 : 500).json({ ok: false, error: (err as Error).message });
    }
  });

  // POST /api/campaigns/:campaignId/select
  router.post("/select", deps.requireRole("owner"), async (req: Request, res: Response) => {
    try {
      await deps.selectCampaign(req.params.campaignId, resolveAccountId(req.owner!.ownerId));
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  // POST /api/campaigns/:campaignId/characters
  router.post("/characters", deps.requireRole("owner"), ...deps.spendRateLimit, deps.spendCap, async (req: Request, res: Response) => {
    try {
      const name = String(req.body?.name ?? "").trim();
      const description = String(req.body?.description ?? "").trim();
      if (!name || !description) {
        res.status(400).json({ ok: false, error: "Character name and description are required" });
        return;
      }
      const playerName = z.string().trim().optional().parse(req.body?.playerName);
      const result = await deps.campaign.addCharacter(req.params.campaignId, name, description, playerName);
      deps.queueVisualGeneration?.(req.params.campaignId);
      res.json(result);
    } catch (err) {
      res.status(err instanceof z.ZodError ? 400 : 500).json({ ok: false, error: (err as Error).message });
    }
  });

  // GET /api/campaigns/:campaignId/readiness
  router.get("/readiness", async (req: Request, res: Response) => {
    try {
      res.json({ ...(await deps.campaign.getVisualReadiness(req.params.campaignId)), myRole: req.campaignRole });
    } catch (error) {
      res.status(404).json({ ok: false, error: (error as Error).message });
    }
  });

  // POST /api/campaigns/:campaignId/visuals/retry
  router.post("/visuals/retry", deps.requireRole("owner"), ...deps.spendRateLimit, deps.spendCap, async (req: Request, res: Response) => {
    try {
      const readiness = await deps.campaign.getVisualReadiness(req.params.campaignId);
      if (readiness.failedNames.length) await deps.retryVisualGeneration?.(req.params.campaignId);
      res.json(await deps.campaign.getVisualReadiness(req.params.campaignId));
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  });

  // PUT /api/campaigns/:campaignId/characters/:characterId
  router.put("/characters/:characterId", deps.requireRole("owner"), ...deps.spendRateLimit, deps.spendCap, async (req: Request, res: Response) => {
    try {
      const patch = z
        .object({
          name: z.string().trim().min(1).optional(),
          description: z.string().trim().min(1).optional(),
          playerName: z.string().trim().optional(),
          anchor: z.string().trim().max(200).optional(),
        })
        .parse(req.body ?? {});
      const result = await deps.campaign.updateCharacter(req.params.campaignId, req.params.characterId, patch);
      if (patch.name !== undefined || patch.description !== undefined) deps.queueVisualGeneration?.(req.params.campaignId);
      res.json(result);
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  // DELETE /api/campaigns/:campaignId/characters/:characterId
  router.delete("/characters/:characterId", deps.requireRole("owner"), async (req: Request, res: Response) => {
    try {
      const result = await deps.campaign.removeCharacter(req.params.campaignId, req.params.characterId);
      res.json(result);
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  // GET /api/campaigns/:campaignId/characters/:characterId/references
  router.get("/characters/:characterId/references", async (req: Request, res: Response) => {
    try {
      res.json(await deps.campaign.listCharacterReferences(req.params.campaignId, req.params.characterId));
    } catch (err) {
      res.status(404).json({ ok: false, error: (err as Error).message });
    }
  });

  // POST /api/campaigns/:campaignId/characters/:characterId/references/:imageId/activate
  router.post("/characters/:characterId/references/:imageId/activate", deps.requireRole("owner"), async (req: Request, res: Response) => {
    try {
      res.json(await deps.campaign.activateCharacterReference(req.params.campaignId, req.params.characterId, req.params.imageId));
    } catch (err) {
      res.status(404).json({ ok: false, error: (err as Error).message });
    }
  });

  // DELETE /api/campaigns/:campaignId/characters/:characterId/references/:imageId
  router.delete("/characters/:characterId/references/:imageId", deps.requireRole("owner"), async (req: Request, res: Response) => {
    try {
      await deps.campaign.deleteCharacterReference(req.params.campaignId, req.params.characterId, req.params.imageId);
      res.status(204).end();
    } catch (err) {
      res.status(err instanceof ActiveReferenceDeleteError ? 409 : 404).json({ ok: false, error: (err as Error).message });
    }
  });

  // POST /api/campaigns/:campaignId/characters/:characterId/reference
  router.post(
    "/characters/:characterId/reference",
    deps.requireRole("owner"),
    ...deps.spendRateLimit,
    deps.spendCap,
    express.raw({ type: ["image/jpeg", "image/png", "image/webp", "application/octet-stream"], limit: "5mb" }),
    async (req: Request, res: Response) => {
      try {
        const buffer = req.body as Buffer;
        if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error("No image data received");
        const updated = await deps.campaign.setCharacterReference(req.params.campaignId, req.params.characterId, buffer, req.headers["content-type"]);
        deps.queueVisualGeneration?.(req.params.campaignId);
        res.json(updated);
      } catch (err) {
        res.status(400).json({ ok: false, error: (err as Error).message });
      }
    },
  );

  // POST /api/campaigns/:campaignId/characters/:characterId/reference/from-campaign-photo
  router.post(
    "/characters/:characterId/reference/from-campaign-photo",
    deps.requireRole("owner"),
    ...deps.spendRateLimit,
    deps.spendCap,
    async (req: Request, res: Response) => {
      try {
        const rect = z
          .object({
            x: z.number().min(0),
            y: z.number().min(0),
            width: z.number().gt(0),
            height: z.number().gt(0),
          })
          .parse(req.body ?? {});
        const updated = await deps.campaign.setCharacterReferenceFromCampaignPhotoCrop(req.params.campaignId, req.params.characterId, rect);
        deps.queueVisualGeneration?.(req.params.campaignId);
        res.json(updated);
      } catch (err) {
        res.status(400).json({ ok: false, error: (err as Error).message });
      }
    },
  );

  // DELETE /api/campaigns/:campaignId/characters/:characterId/reference
  router.delete("/characters/:characterId/reference", deps.requireRole("owner"), async (req: Request, res: Response) => {
    try {
      const updated = await deps.campaign.clearCharacterReference(req.params.campaignId, req.params.characterId);
      deps.queueVisualGeneration?.(req.params.campaignId);
      res.json(updated);
    } catch (err) {
      res.status(err instanceof ActiveReferenceDeleteError ? 409 : 500).json({ ok: false, error: (err as Error).message });
    }
  });

  // POST /api/campaigns/:campaignId/characters/:characterId/reference/generate
  router.post(
    "/characters/:characterId/reference/generate",
    deps.requireRole("owner"),
    ...deps.spendRateLimit,
    deps.spendCap,
    async (req: Request, res: Response) => {
      if (!deps.generateCharacterSheet) {
        res.status(404).json({ ok: false, error: "Character sheet generation is not configured" });
        return;
      }
      try {
        const { usePhoto } = z.object({ usePhoto: z.boolean().optional().default(false) }).parse(req.body ?? {});
        const paid = await openPaidOperation(deps.spendGate, deps.pool, req.params.campaignId, "character_reference", deps.config.generationReserveUsd ?? 0.05);
        const result = await paid.run(() => deps.generateCharacterSheet!(req.params.campaignId, req.params.characterId, usePhoto, req.owner?.ownerId));
        res.json(result);
      } catch (err) {
        if (err instanceof InsufficientBalanceError) { res.status(402).json({ ok: false, error: err.message }); return; }
        if (err instanceof PaidCallsDisabledError) { res.status(409).json({ ok: false, error: "paid_calls_disabled", message: err.message }); return; }
        res.status(400).json({ ok: false, error: (err as Error).message });
      }
    },
  );

  // POST /api/campaigns/:campaignId/photo
  router.post(
    "/photo",
    deps.requireRole("owner"),
    ...deps.spendRateLimit,
    deps.spendCap,
    express.raw({ type: ["image/jpeg", "image/png", "image/webp", "application/octet-stream"], limit: "5mb" }),
    async (req: Request, res: Response) => {
      try {
        const buffer = req.body as Buffer;
        if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
          throw new Error("No image data received");
        }
        const result = await deps.uploadCampaignPhoto(req.params.campaignId, buffer, req.headers["content-type"]);
        res.json(result);
      } catch (err) {
        res.status(400).json({ ok: false, error: (err as Error).message });
      }
    },
  );

  // DELETE /api/campaigns/:campaignId/photo
  router.delete("/photo", deps.requireRole("owner"), async (req: Request, res: Response) => {
    try {
      res.json(await deps.clearCampaignPhoto(req.params.campaignId));
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  return router;
}
