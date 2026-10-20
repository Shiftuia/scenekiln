import { Router } from "express";
import type { Request, Response } from "express";
import { z } from "zod";
import { requireAuthenticatedOwner } from "../../identity/membership.js";
import { TestModeLockedError } from "../../settings/settings-store.js";
import type { GlobalSettings } from "../../types.js";

export const SettingsPatchSchema = z.object({
  analystModel: z.string().optional(),
  promptWriterModel: z.string().optional(),
  openrouterModel: z.string().optional(),
  transcriptionModel: z.string().optional(),
  imageModel: z.string().optional(),
  factExtractionModel: z.string().optional(),
  storyModel: z.string().optional(),
  testStoryModel: z.string().optional(),
  graphQaModel: z.string().optional(),
  visualCardModel: z.string().optional(),
  testMode: z.boolean().optional(),
  imageMotionEnabled: z.boolean().optional(),
  testSttModel: z.string().optional(),
  testAnalystModel: z.string().optional(),
  testPromptWriterModel: z.string().optional(),
  testFactExtractionModel: z.string().optional(),
  testGraphQaModel: z.string().optional(),
  testImageModel: z.string().optional(),
  testVisualCardModel: z.string().optional(),
  audioChunkDurationSeconds: z.number().finite().optional(),
  maxMinutesWithoutImage: z.number().finite().optional(),
  minChunkSeconds: z.number().finite().optional(),
  previousTranscriptTailEnabled: z.boolean().optional(),
  previousTranscriptTailChars: z.number().finite().optional(),
  rollcallMinCoverage: z.number().finite().optional(),
  rollcallMaxExtraSpeakers: z.number().finite().optional(),
  rollcallConsecutiveFailuresBanner: z.number().finite().optional(),
  focalCapEnabled: z.boolean().optional(),
  exportIncludeImages: z.boolean().optional(),
  focalCapMax: z.number().finite().optional(),
  knowledgeGraphEnabled: z.boolean().optional(),
  journeyEnabled: z.boolean().optional(),
  knowledgeCardsEnabled: z.boolean().optional(),
  knowledgeNotesEnabled: z.boolean().optional(),
}).strict();

export interface SettingsRouteDeps {
  getDeploymentMode: () => "self-host" | "hosted";
  getSettings: () => GlobalSettings;
  updateSettings: (patch: z.infer<typeof SettingsPatchSchema>) => Promise<GlobalSettings>;
}

export function createSettingsRouter(deps: SettingsRouteDeps): Router {
  const router = Router();

  router.get("/", requireAuthenticatedOwner, (req: Request, res: Response) => {
    if (deps.getDeploymentMode() === "hosted") {
      res.status(403).json({ ok: false, error: "Global settings are operator-only" });
      return;
    }
    res.json(deps.getSettings());
  });

  router.patch("/", requireAuthenticatedOwner, async (req: Request, res: Response) => {
    try {
      if (deps.getDeploymentMode() === "hosted") {
        res.status(403).json({ ok: false, error: "Global settings are operator-only" });
        return;
      }
      res.json(await deps.updateSettings(SettingsPatchSchema.parse(req.body ?? {})));
    } catch (err) {
      const status = err instanceof z.ZodError ? 400 : err instanceof TestModeLockedError ? 409 : 500;
      res.status(status).json({
        ok: false,
        error: err instanceof z.ZodError
          ? err.issues.map(issue => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ")
          : (err as Error).message,
      });
    }
  });

  return router;
}
