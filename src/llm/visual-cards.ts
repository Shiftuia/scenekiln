import { readFile } from "node:fs/promises";
import { z } from "zod";
import { openRouterClient } from "../openrouter/client.js";
import { completeChat } from "./chat-body.js";
import { extractJsonObject } from "./scene-state.js";
import { zodToStrictJsonSchema } from "./json-schema.js";

/**
 * Vision-capable chat model used for one-off card generation; independent of
 * the scene-analysis model setting because it must accept image input.
 * The spec named google/gemini-3.1-flash, which OpenRouter does not serve
 * (only the -lite variant exists); 3.5-flash is the nearest non-lite model.
 * Overridable via VISUAL_CARD_MODEL.
 */
export const VISUAL_CARD_MODEL = "google/gemini-3.5-flash";

export interface VisualCardRosterEntry {
  id: string;
  name: string;
  description: string;
}

export interface VisualCardProposal {
  characterId: string;
  name: string;
  visual: string;
  /** Short free-text hint of where this character is in the photo; empty when absent from (or there is no) photo. */
  photoLocation: string;
  /** Short generic noun phrase identifying the character without their roster name (see CampaignCharacter.anchor doc comment). */
  anchor: string;
}

/** Minimal seam for the vision call so the request shape can be unit-tested without the network. */
export interface VisionCompletion {
  (request: { model: string; system: string; user: string; image?: { path: string; mimeType: string }; openRouterUser?: string; onUsage?: (info: { model: string; costUsd: number | null }) => void }): Promise<string>;
}

const ProposalSchema = z.object({
  characters: z.array(
    z.object({
      id: z.string(),
      visual: z.string(),
      photoLocation: z.string().default(""),
      anchor: z.string().default(""),
    }),
  ),
});

const PROPOSAL_JSON_SCHEMA = { name: "visual_cards", schema: zodToStrictJsonSchema(ProposalSchema) };

export const VISUAL_CARD_SYSTEM_PROMPT = `You write canonical appearance cards for a tabletop RPG party. The cards are pasted
verbatim into every image-generation prompt for the campaign, so they must be stable,
concrete and purely visual.

You get: (1) a reference photo of the party, if one exists, and (2) the roster — each
character's id, name and a free-text description (any language; it may mention where the
character stands in the photo, e.g. "in the centre" / "on the right" / "not in the photo").

For EVERY roster character write one "visual" card in ENGLISH, 2-4 short lines, covering:
species and sex; age impression and build; hair colour/length/style and facial hair; face
(notable features only); signature gear and weapon; costume — materials and colours;
headwear/hood/cloak. Use concrete visual vocabulary ("waist-length braided auburn beard",
"dark green hooded wool cloak"), no personality, no backstory, no adjectives about mood.
Never mention real player names. Describe only what is visible in the photo plus what the
character description explicitly states. The description wins over the photo for every
conflicting detail, including physical appearance; treat the text as the authoritative
source of truth. Do not invent details that are neither visible nor stated.

photoLocation: for a character you can locate in the photo, a SHORT phrase (under 12 words)
that identifies WHERE they are and lets someone tell them apart from other people in the
photo — ordinal/relative position (e.g. "second from the left", "far right"), clothing
colour, hair, or position relative to another named character. It must be PURELY
IDENTIFYING AND LOCATIONAL. Do NOT include: actions or verbs of activity, held props,
furniture, background or setting details, lighting, or mood — this text is later pasted
into instructions for generating a DIFFERENT scene, and anything beyond identity/location
will leak into that new scene. "second from the left, red cloak" is good; "standing behind
the table holding a torch" is not. Leave photoLocation as an empty string "" for characters
absent from the photo (e.g. a game master), when no photo is given, or when you cannot
locate the character. For those characters, still write a card from the description alone,
keeping it brief and noting nothing about a photo; if the description gives no visual facts
at all, write "Not depicted; no fixed appearance." as the card.

anchor: a short generic noun phrase (3-6 words) identifying the character WITHOUT using their
name — species/sex/build plus one distinguishing feature, e.g. "the stocky dwarf man", "the
tall half-elf woman with a longbow", "the elf woman in a hooded cloak". This replaces the
character's name in image-generation prompts (names carry no visual information for an image
model, and non-English names are noise tokens), so it must be recognisable on its own and
never repeat the roster name. Always write one, even for a character with no photo.

Respond with STRICT JSON only, no markdown fences:
{ "characters": [ { "id": "<roster id>", "visual": "<card>", "photoLocation": "<short phrase or empty string>", "anchor": "<short generic noun phrase>" } ] }`;

export function buildVisualCardUserPrompt(roster: VisualCardRosterEntry[], hasPhoto: boolean): string {
  const lines = roster.map((c) => `- id: ${c.id}\n  name: ${c.name}\n  description: ${c.description || "(none)"}`);
  return `${hasPhoto ? "The attached image is the party reference photo." : "There is NO reference photo for this campaign; work from the descriptions only and leave every photoLocation empty."}

ROSTER:
${lines.join("\n")}

Write the visual cards JSON for all ${roster.length} characters.`;
}

/** Real OpenRouter vision call: system + user text, plus an image_url content part when a photo is given. Routes through the shared structured-output mechanism (strict json_schema, one-shot json_object fallback). */
export function createOpenRouterVisionCompletion(apiKey: string): VisionCompletion {
  return async ({ model, system, user, image, openRouterUser, onUsage }) => {
    const content: unknown[] = [{ type: "text", text: user }];
    if (image) {
      const data = await readFile(image.path, { encoding: "base64" });
      content.push({ type: "image_url", image_url: { url: `data:${image.mimeType};base64,${data}` } });
    }
    return completeChat(
      "openrouter",
      model,
      {
        system,
        user: `${user}${image ? "\n[+ image attached]" : ""}`,
        userContent: content,
        jsonMode: true,
        jsonSchema: PROPOSAL_JSON_SCHEMA,
        temperature: 0.2,
        maxTokens: 2000,
        openRouterUser,
        onUsage,
      },
      (body) => openRouterClient.chatCompletion(apiKey, body),
      [apiKey],
    );
  };
}

function extractJson(raw: string): unknown {
  return extractJsonObject(raw, "Visual card");
}

/**
 * Proposes a visual card for every roster character. Pure proposal — the
 * caller (admin UI) decides what to persist. Characters the model skipped
 * come back with an empty card so the UI can show them as "not generated".
 */
export async function generateVisualCards(
  vision: VisionCompletion,
  input: { roster: VisualCardRosterEntry[]; photo?: { path: string; mimeType: string }; model?: string; openRouterUser?: string; onUsage?: (info: { model: string; costUsd: number | null }) => void | Promise<void> },
): Promise<VisualCardProposal[]> {
  if (input.roster.length === 0) return [];
  let pendingCost: void | Promise<void> = undefined;
  const raw = await vision({
    model: input.model ?? VISUAL_CARD_MODEL,
    system: VISUAL_CARD_SYSTEM_PROMPT,
    user: buildVisualCardUserPrompt(input.roster, Boolean(input.photo)),
    image: input.photo,
    openRouterUser: input.openRouterUser,
    onUsage: (info) => { pendingCost = input.onUsage?.(info); },
  });
  // Awaited before returning — a fire-and-forget onUsage here is the same
  // "pool.end() right after" race runner.ts was fixed for: index.ts's
  // generateVisual is itself called fire-and-forget from VisualWorkflow's
  // background queue, so the insert must finish before this resolves.
  await pendingCost;
  const parsed = ProposalSchema.parse(extractJson(raw));
  return input.roster.map((c) => {
    const hit = parsed.characters.find((p) => p.id === c.id);
    return {
      characterId: c.id,
      name: c.name,
      visual: hit?.visual.trim() ?? "",
      photoLocation: input.photo ? (hit?.photoLocation.trim() ?? "") : "",
      anchor: hit?.anchor.trim() ?? "",
    };
  });
}
