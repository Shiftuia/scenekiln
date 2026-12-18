import express, { Router, type Request, type Response, type NextFunction, type RequestHandler } from "express";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { pipeline } from "node:stream/promises";
import { createWriteStream } from "node:fs";
import crypto from "node:crypto";
import type pg from "pg";
import type { CampaignManager } from "../../campaign/campaign-manager.js";
import type { RollcallManager } from "../../rollcall/rollcall-manager.js";
import { computeRollcallStatus, HOST_SLOT_ID, InvalidRollcallCharacterIdError } from "../../rollcall/rollcall-manager.js";
import { mixRollcallSamplesForVerification } from "../../rollcall/audio-mix.js";
import { validateRollcall, type RollcallSlot } from "../../rollcall/rollcall-validator.js";
import { buildRollcallPhrase } from "../../rollcall/phrase.js";
import { recordGenerationCost } from "../../costs/cost-recorder.js";
import { usdToMicros } from "../../costs/money.js";
import type { TranscriptionProvider } from "../../transcription/provider.js";
import type { SpendGate } from "../../identity/edition.js";
import type { ObjectStore } from "../../storage/object-store.js";
import { resolveAccountId } from "../../identity/identity.js";
import { DEFAULT_CAMPAIGN_LANGUAGE } from "../../types.js";
import { audioMimeType, hasExpectedAudioContainer } from "./route-helpers.js";

export interface RollcallRouterDeps {
  rollcall?: RollcallManager;
  pool: pg.Pool;
  campaign: CampaignManager;
  objectStore?: ObjectStore;
  transcription?: TranscriptionProvider;
  spendGate?: SpendGate;
  config: {
    paidCallsEnabled?: boolean;
    generationReserveUsd?: number;
    maxChunkUploadBytes: number;
  };
  requireRole: (role: "owner" | "player" | "viewer") => RequestHandler;
  spendRateLimit: RequestHandler[];
  spendCap: RequestHandler;
  mutation: (fn: (req: Request, res: Response, next?: NextFunction) => Promise<unknown>) => RequestHandler;
  validateSessionIds: (campaignId: string, sessionId: string) => void;
}

export function createRollcallRouter(deps: RollcallRouterDeps): Router {
  const router = Router({ mergeParams: true });

  // 1. GET /api/campaigns/:campaignId/sessions/:id/rollcall
  router.get("/", async (req: Request, res: Response) => {
    if (!deps.rollcall) {
      res.status(404).json({ ok: false, error: "Rollcall is not enabled" });
      return;
    }
    try {
      deps.validateSessionIds(req.params.campaignId, req.params.id);
      const sessionRes = await deps.pool.query<{ id: number }>(
        `SELECT id FROM game_sessions WHERE campaign_id = $1 AND slug = $2 AND deleted_at IS NULL`,
        [req.params.campaignId, req.params.id],
      );
      const dbSessionId = sessionRes.rows[0]?.id;
      if (dbSessionId === undefined) {
        res.status(404).json({ ok: false, error: "Session not found" });
        return;
      }
      const campaignData = await deps.campaign.getCampaign(req.params.campaignId);
      const samples = await deps.rollcall.listForSession(dbSessionId);
      const language = campaignData.language ?? DEFAULT_CAMPAIGN_LANGUAGE;
      const sampleFor = async (characterId: string) => {
        const s = samples.find((x) => x.characterId === characterId);
        if (!s) return undefined;
        const url = deps.objectStore ? await deps.objectStore.getObjectUrl(s.storageKey).catch(() => undefined) : undefined;
        return { durationSeconds: s.durationSeconds, createdAt: s.createdAt, deviceLabel: s.deviceLabel ?? null, url };
      };
      // Host slot is first (§3)
      const hostCharacter = {
        id: HOST_SLOT_ID,
        name: campaignData.gameMasterName ? `Host (${campaignData.gameMasterName})` : "Host",
        isHost: true,
        playerName: campaignData.gameMasterName,
        recorded: samples.some((s) => s.characterId === HOST_SLOT_ID),
        phrase: buildRollcallPhrase({ characterName: "", isHost: true }, language),
        sample: await sampleFor(HOST_SLOT_ID),
      };
      const characters = [
        hostCharacter,
        ...await Promise.all(campaignData.characters.map(async (c) => ({
          id: c.id,
          name: c.name,
          playerName: c.playerName,
          recorded: samples.some((s) => s.characterId === c.id),
          phrase: buildRollcallPhrase({ characterName: c.name, playerName: c.playerName }, language),
          sample: await sampleFor(c.id),
        }))),
      ];
      const rosterIds = characters.map((c) => c.id);
      const status = computeRollcallStatus(samples, rosterIds);
      // Device info and verification state (card §4/§5a)
      const sessionMeta = await deps.rollcall.getSessionRollcall(dbSessionId);
      // Previous session that has a complete rollcall (for "reuse" button)
      const previousSession = await deps.rollcall.findLatestSessionRollcallInfo(req.params.campaignId, dbSessionId);
      res.json({
        ok: true,
        status,
        characters,
        previousSessionId: previousSession?.sessionId ?? null,
        previousSessionDeviceId: previousSession?.deviceId ?? null,
        previousSessionDeviceLabel: previousSession?.deviceLabel ?? null,
        // Device tracking fields (null when no device recorded yet)
        deviceId: sessionMeta?.deviceId ?? null,
        deviceLabel: sessionMeta?.deviceLabel ?? null,
        // Post-rollcall verification (card §5a) — null when not yet verified
        verified: sessionMeta?.verified ?? null,
        verificationProblems: sessionMeta?.verificationProblems ?? null,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  // 2. POST /api/campaigns/:campaignId/sessions/:id/rollcall/reuse
  router.post("/reuse", deps.requireRole("owner"), deps.mutation(async (req: Request, res: Response) => {
    if (!deps.rollcall) {
      res.status(404).json({ ok: false, error: "Rollcall is not enabled" });
      return;
    }
    try {
      deps.validateSessionIds(req.params.campaignId, req.params.id);
      const fromSessionId = Number(req.body?.fromSessionId);
      if (!Number.isFinite(fromSessionId)) {
        res.status(400).json({ ok: false, error: "fromSessionId is required" });
        return;
      }
      const sessionRes = await deps.pool.query<{ id: number }>(
        `SELECT id FROM game_sessions WHERE campaign_id = $1 AND slug = $2 AND deleted_at IS NULL`,
        [req.params.campaignId, req.params.id],
      );
      const toSessionId = sessionRes.rows[0]?.id;
      if (toSessionId === undefined) {
        res.status(404).json({ ok: false, error: "Session not found" });
        return;
      }
      const count = await deps.rollcall.reuseFromSession({ campaignId: req.params.campaignId, fromSessionId, toSessionId });
      res.json({ ok: true, count });
    } catch (err) {
      const status = (err as { status?: number }).status ?? 500;
      res.status(status).json({ ok: false, error: (err as Error).message });
    }
  }));

  // 3. POST /api/campaigns/:campaignId/sessions/:id/rollcall/verify
  router.post(
    "/verify",
    deps.requireRole("owner"),
    ...deps.spendRateLimit,
    deps.spendCap,
    deps.mutation(async (req: Request, res: Response) => {
      if (!deps.rollcall) {
        res.status(404).json({ ok: false, error: "Rollcall is not enabled" });
        return;
      }
      try {
        deps.validateSessionIds(req.params.campaignId, req.params.id);
        const sessionRes = await deps.pool.query<{ id: number }>(
          `SELECT id FROM game_sessions WHERE campaign_id = $1 AND slug = $2 AND deleted_at IS NULL`,
          [req.params.campaignId, req.params.id],
        );
        const dbSessionId = sessionRes.rows[0]?.id;
        if (dbSessionId === undefined) {
          res.status(404).json({ ok: false, error: "Session not found" });
          return;
        }

        // "Continue anyway" sets verified: partial
        if (req.body?.action === "accept_partial" || req.body?.action === "continue_partial") {
          await deps.rollcall.setSessionVerification(dbSessionId, "partial");
          res.json({ ok: true, verified: "partial" });
          return;
        }

        // Without paid calls enabled, skip with explanation
        if (!deps.config.paidCallsEnabled) {
          await deps.rollcall.setSessionVerification(dbSessionId, "unverified", []);
          res.json({ ok: true, verified: "unverified", message: "Voice check-in verification unavailable" });
          return;
        }

        const campaignData = await deps.campaign.getCampaign(req.params.campaignId);
        const samples = await deps.rollcall.listForSession(dbSessionId);
        if (samples.length === 0) {
          res.status(400).json({ ok: false, error: "No rollcall samples recorded to verify" });
          return;
        }

        const hostSample = samples.find((s) => s.characterId === HOST_SLOT_ID);
        const orderedSamples: typeof samples = [];
        if (hostSample) orderedSamples.push(hostSample);
        for (const char of campaignData.characters) {
          const sample = samples.find((s) => s.characterId === char.id);
          if (sample) orderedSamples.push(sample);
        }

        const workDir = await mkdtemp(path.join(tmpdir(), "rollcall-verify-files-"));
        try {
          const localSamples: { characterId: string; audioPath: string }[] = [];
          for (let i = 0; i < orderedSamples.length; i++) {
            const s = orderedSamples[i]!;
            const ext = s.storageKey.split(".").pop() ?? "webm";
            const localPath = path.join(workDir, `sample_${i}_${s.characterId}.${ext}`);
            const stream = await deps.objectStore!.getObjectStream(s.storageKey);
            await pipeline(stream, createWriteStream(localPath));
            localSamples.push({ characterId: s.characterId, audioPath: localPath });
          }

          const { mixedAudioPath, slots: slotTimings, cleanup: cleanupMixed } = await mixRollcallSamplesForVerification(localSamples);

          let transcribeResult: { text: string; segments?: { text: string; start: number; end: number; speaker?: number }[]; model?: string; costUsd?: number | null };
          try {
            if (!deps.transcription) {
              throw new Error("Transcription provider is not configured");
            }
            const ownerId = campaignData.ownerId;
            const accountId = resolveAccountId(ownerId ?? "default");
            const ref = `rollcall-verify:${req.params.id}:${crypto.randomUUID()}`;
            const reserveMicros = Math.max(1, usdToMicros(deps.config.generationReserveUsd ?? 0.05));
            if (deps.spendGate) {
              const { allowed } = await deps.spendGate.reserve(accountId, reserveMicros, ref);
              if (!allowed) {
                res.status(402).json({ ok: false, error: "Insufficient balance for verification" });
                return;
              }
            }
            try {
              transcribeResult = await deps.transcription.transcribe({
                audioPath: mixedAudioPath,
                format: "mp3",
                language: campaignData.language ?? DEFAULT_CAMPAIGN_LANGUAGE,
              });
              if (deps.spendGate) {
                const actualMicros = transcribeResult.costUsd == null ? reserveMicros : usdToMicros(transcribeResult.costUsd);
                await deps.spendGate.settle(accountId, ref, actualMicros).catch(() => undefined);
              }
            } catch (err) {
              if (deps.spendGate) {
                await deps.spendGate.settle(accountId, ref, 0).catch(() => undefined);
              }
              throw err;
            }
          } finally {
            await cleanupMixed();
          }

          if (deps.pool && transcribeResult.costUsd != null) {
            await recordGenerationCost(deps.pool, {
              campaignId: req.params.campaignId,
              sessionId: dbSessionId,
              callType: "rollcall_validation",
              model: transcribeResult.model ?? "stt",
              costUsd: transcribeResult.costUsd,
              succeeded: true,
            }).catch(() => undefined);
          }

          const validationSlots: RollcallSlot[] = slotTimings.map((timing) => {
            if (timing.characterId === HOST_SLOT_ID) {
              return {
                characterId: HOST_SLOT_ID,
                characterName: "Host",
                playerName: campaignData.gameMasterName,
                isHost: true,
                startTime: timing.startTime,
                endTime: timing.endTime,
                durationSeconds: timing.durationSeconds,
              };
            }
            const char = campaignData.characters.find((c) => c.id === timing.characterId);
            return {
              characterId: timing.characterId,
              characterName: char?.name ?? "Character",
              playerName: char?.playerName,
              isHost: false,
              startTime: timing.startTime,
              endTime: timing.endTime,
              durationSeconds: timing.durationSeconds,
            };
          });

          const validation = validateRollcall(validationSlots, transcribeResult.segments ?? []);
          await deps.rollcall.setSessionVerification(dbSessionId, validation.verified, validation.problems);

          res.json({
            ok: true,
            verified: validation.verified,
            problems: validation.problems,
            summary: validation.summary,
            recognizedCount: validation.recognizedCount,
            totalCount: validation.totalCount,
          });
        } finally {
          await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
        }
      } catch (err) {
        res.status(500).json({ ok: false, error: (err as Error).message });
      }
    }),
  );

  // 4. POST /api/campaigns/:campaignId/sessions/:id/rollcall/:characterId
  router.post(
    "/:characterId",
    deps.requireRole("owner"),
    (req: Request, res: Response, next) => {
      if (!audioMimeType(req.get("content-type"))) {
        res.status(415).json({ ok: false, error: "Content-Type must be audio/webm or audio/ogg" });
        return;
      }
      next();
    },
    express.raw({ type: (req) => Boolean(audioMimeType(req.headers["content-type"])), limit: deps.config.maxChunkUploadBytes }),
    deps.mutation(async (req: Request, res: Response) => {
      if (!deps.rollcall) {
        res.status(404).json({ ok: false, error: "Rollcall is not enabled" });
        return;
      }
      try {
        deps.validateSessionIds(req.params.campaignId, req.params.id);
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
        const sessionRes = await deps.pool.query<{ id: number }>(
          `SELECT id FROM game_sessions WHERE campaign_id = $1 AND slug = $2 AND deleted_at IS NULL`,
          [req.params.campaignId, req.params.id],
        );
        const dbSessionId = sessionRes.rows[0]?.id;
        if (dbSessionId === undefined) {
          res.status(404).json({ ok: false, error: "Session not found" });
          return;
        }
        const durationSeconds = Number(req.query.durationSeconds ?? 0);
        const deviceId = typeof req.query.deviceId === "string" ? req.query.deviceId.slice(0, 256) : undefined;
        const deviceLabel = typeof req.query.deviceLabel === "string" ? req.query.deviceLabel.slice(0, 256) : undefined;
        await deps.rollcall.saveSample({
          campaignId: req.params.campaignId,
          sessionId: dbSessionId,
          characterId: req.params.characterId,
          audio: buffer,
          mime: contentType,
          ext: contentType === "audio/webm" ? "webm" : "ogg",
          durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : 0,
          source: "recorded",
          deviceId,
          deviceLabel,
        });
        res.status(202).json({ ok: true });
      } catch (err) {
        const status = err instanceof InvalidRollcallCharacterIdError ? 400 : 500;
        res.status(status).json({ ok: false, error: (err as Error).message });
      }
    }),
  );

  // 5. DELETE /api/campaigns/:campaignId/sessions/:id/rollcall/:characterId
  router.delete("/:characterId", deps.requireRole("owner"), deps.mutation(async (req: Request, res: Response) => {
    if (!deps.rollcall) {
      res.status(404).json({ ok: false, error: "Rollcall is not enabled" });
      return;
    }
    try {
      deps.validateSessionIds(req.params.campaignId, req.params.id);
      const sessionRes = await deps.pool.query<{ id: number }>(
        `SELECT id FROM game_sessions WHERE campaign_id = $1 AND slug = $2 AND deleted_at IS NULL`,
        [req.params.campaignId, req.params.id],
      );
      const dbSessionId = sessionRes.rows[0]?.id;
      if (dbSessionId === undefined) {
        res.status(404).json({ ok: false, error: "Session not found" });
        return;
      }
      await deps.rollcall.deleteSample(dbSessionId, req.params.characterId);
      await deps.rollcall.setSessionVerification(dbSessionId, "unverified");
      res.json({ ok: true });
    } catch (err) {
      const status = err instanceof InvalidRollcallCharacterIdError ? 400 : 500;
      res.status(status).json({ ok: false, error: (err as Error).message });
    }
  }));

  // 6. DELETE /api/campaigns/:campaignId/sessions/:id/rollcall
  router.delete("/", deps.requireRole("owner"), deps.mutation(async (req: Request, res: Response) => {
    if (!deps.rollcall) {
      res.status(404).json({ ok: false, error: "Rollcall is not enabled" });
      return;
    }
    try {
      deps.validateSessionIds(req.params.campaignId, req.params.id);
      const sessionRes = await deps.pool.query<{ id: number }>(
        `SELECT id FROM game_sessions WHERE campaign_id = $1 AND slug = $2 AND deleted_at IS NULL`,
        [req.params.campaignId, req.params.id],
      );
      const dbSessionId = sessionRes.rows[0]?.id;
      if (dbSessionId === undefined) {
        res.status(404).json({ ok: false, error: "Session not found" });
        return;
      }
      const count = await deps.rollcall.deleteAllSamples(dbSessionId);
      await deps.rollcall.setSessionVerification(dbSessionId, "unverified");
      res.json({ ok: true, count });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  }));

  return router;
}
