import type pg from "pg";
import type { CampaignManager } from "../campaign/campaign-manager.js";
import type { ImageProvider } from "./provider.js";
import { resolveStyle, type StyleSelection } from "./style-presets.js";
import { composeCharacterSheetPrompt, CHARACTER_SHEET_ASPECT_RATIO } from "./character-sheet-prompt.js";
import { hashStyleFragment } from "./image-recorder.js";
import { recordGenerationCost } from "../costs/cost-recorder.js";
import type { CharacterReferenceImage } from "../types.js";

export interface GenerateCharacterSheetInput {
  campaignId: string;
  characterId: string;
  /** True: feed the character's own active reference photo in as image 1 ("this exact person..."), source becomes `stylized`. False: text-only from anchor/visual, source `generated`. */
  usePhoto: boolean;
  openRouterUser?: string;
  ownerId?: string;
}

const inFlightGenerations = new Map<string, Promise<CharacterReferenceImage>>();
const CHARACTER_SHEET_LOCK_CLASSID = 84212;

/**
 * One paid "character sheet" reference generation (research note point 3):
 * resolves the campaign's style, composes the dedicated reference prompt
 * (never the scene prompt), optionally attaches the character's own photo
 * as a reference, generates, records spend/provenance, and stores the
 * result as a new inactive version — the caller must still confirm it via
 * CampaignManager.activateCharacterReference before it affects scenes.
 *
 * Guarded by an in-process singleflight promise map and a Postgres advisory
 * lock so double-clicks and concurrent pod requests do not generate/bill twice.
 */
export async function generateCharacterSheet(
  deps: { pool: pg.Pool; campaign: CampaignManager; image: ImageProvider },
  input: GenerateCharacterSheetInput,
): Promise<CharacterReferenceImage> {
  const { campaignId, characterId, usePhoto, openRouterUser, ownerId } = input;
  const key = `${campaignId}:${characterId}`;
  const running = inFlightGenerations.get(key);
  if (running) return running;

  const runGeneration = async () => {
    const client = await deps.pool.connect();
    try {
      await client.query("SELECT pg_advisory_lock($1, hashtext($2))", [CHARACTER_SHEET_LOCK_CLASSID, key]);
      try {
        const campaign = await deps.campaign.getCampaign(campaignId);
        const character = campaign.characters.find((c) => c.id === characterId);
        if (!character) throw new Error(`Unknown character: ${characterId}`);

        const styleSelection: StyleSelection = { stylePresetId: campaign.stylePresetId, styleCustomText: campaign.styleCustomText };
        const style = resolveStyle(undefined, styleSelection, (w) => console.warn(`[character-sheet] ${w}`));

        const photoReference = usePhoto ? await deps.campaign.getCharacterReferenceFile(campaignId, characterId) : undefined;
        if (usePhoto && !photoReference) throw new Error("This character has no reference photo to stylize");

        const prompt = composeCharacterSheetPrompt({ anchor: character.anchor, visual: character.visual, style, photoReference: Boolean(photoReference) });

        let succeeded = false;
        let costUsd: number | null = null;
        let model = "";
        try {
          const result = await deps.image.generateImage({
            prompt,
            aspectRatio: CHARACTER_SHEET_ASPECT_RATIO,
            referenceImages: photoReference ? [photoReference] : undefined,
            openRouterUser,
            ownerId,
          });
          succeeded = true;
          costUsd = result.costUsd ?? null;
          model = result.model ?? "";
          const generationCostId = await recordGenerationCost(deps.pool, { campaignId, callType: "character_reference", model, costUsd, succeeded: true });
          return await deps.campaign.proposeGeneratedReference(campaignId, characterId, result.imageBuffer, result.mimeType, {
            source: photoReference ? "stylized" : "generated",
            model,
            stylePresetId: style.presetId,
            styleFragmentHash: hashStyleFragment(style.styleBlock),
            costUsd,
            generationCostId,
          });
        } catch (error) {
          if (!succeeded) {
            // Awaited: a bare `void` here raced the insert against this function's
            // own throw (and thus the caller's cleanup) — same "pool.end() right
            // after" class of bug recordGenerationCost's callers must avoid.
            await recordGenerationCost(deps.pool, { campaignId, callType: "character_reference", model: model || "unknown", costUsd, succeeded: false });
          }
          throw error;
        }
      } finally {
        await client.query("SELECT pg_advisory_unlock($1, hashtext($2))", [CHARACTER_SHEET_LOCK_CLASSID, key]);
      }
    } finally {
      client.release();
    }
  };

  const promise = runGeneration().finally(() => {
    inFlightGenerations.delete(key);
  });
  inFlightGenerations.set(key, promise);
  return promise;
}
