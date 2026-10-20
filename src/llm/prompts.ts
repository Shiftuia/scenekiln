import { readFileSync } from "node:fs";
import path from "node:path";
import { ROOT_DIR } from "../config.js";

/**
 * System prompts live as plain-text files under prompts/ so they can be
 * edited and diffed without touching code. Each file starts with a
 * `version: N` line followed by a `---` separator; the version is stamped
 * onto every analysis (SceneAnalysis.promptVersion) so old outputs remain
 * attributable to the prompt that produced them.
 */
export interface PromptFile {
  name: string;
  version: string;
  text: string;
}

export const BLOOD_POLICY_TOKEN = "{{BLOOD_POLICY}}";

const BLOOD_POLICIES: Record<"analyst" | "prompt-writer", Record<"allow" | "disallow", string>> = {
  analyst: {
    disallow: `You do NOT write image prompts. A separate step turns your current_scene into an image
description, and it never sees the transcript — so current_scene must be complete on
its own: it is the only thing the image step knows about the moment. Write it in
English. Do not describe party members' looks (hair, face, clothing, weapons' looks);
their appearance is fixed elsewhere. Do describe enemies, NPCs, creatures, props,
weather, lighting and terrain. Keep current_scene free of gore: no blood, bloodstains,
wounds, corpses, severed parts — say "wounded"/"exhausted" in condition, "fallen foes
in shadow" or "combat debris" in the visual elements, and let the summary carry the
brutal details instead (the summary is never shown to the image step).`,
    allow: `You do NOT write image prompts. A separate step turns your current_scene into an image
description, and it never sees the transcript — so current_scene must be complete on
its own: it is the only thing the image step knows about the moment. Write it in
English. Do not describe party members' looks (hair, face, clothing, weapons' looks);
their appearance is fixed elsewhere. Do describe enemies, NPCs, creatures, props,
weather, lighting and terrain. Non-graphic blood is allowed in current_scene when the
moment calls for it: blood on blades and armour, a bloodied bandage, a dark pool of
blood, or a bleeding cut. Keep it concise. Dismemberment, gore, viscera, severed body parts,
torture, explicit cruelty and sexual content remain forbidden.`,
  },
  "prompt-writer": {
    disallow: `CONTENT SAFETY — the image model rejects the whole request if any field reads
as graphic violence, gore or adult content, and then no image is produced.
This is the most important part of the job:
- No blood, bleeding, gore, wounds, cuts, injuries, viscera, corpses, severed
  limbs, mutilation, decapitation, impaling, torture, dead bodies in detail.
  Never use "blood", "bloody", "gore", "wound", "corpse", "brutal", "savage",
  "gruesome", "slaughter", "massacre", "mangled" or synonyms.
- Convey danger through framing, motion, light instead: a weapon mid-swing, a
  charge, dust in the air, splintered wood, dramatic backlight, sparks, torn
  banners, tense stances, fear on a face, a foe falling back into shadow.
- Wounded: "exhausted, leaning on a weapon, armour dented and dusty".
  Unconscious: "lying still, allies rushing over". Defeated enemy: "collapsed
  in shadow" or "fleeing".
- No nudity, sexual content, erotic description; everyone stays clothed.
- Keep the drama: tension, peril, motion and intensity are encouraged.`,
    allow: `CONTENT SAFETY — non-graphic blood is allowed when it belongs in the frame:
blood on blades and armour, a bloodied bandage, a dark pool of blood, or a
bleeding cut. Keep it concise and cinematic, not anatomical or lingering.
- Dismemberment, viscera, severed body parts, mutilation, decapitation,
  impaling, torture, explicit cruelty, detailed corpses and gore remain forbidden.
- Convey the rest of the danger through framing, motion and light: a weapon
  mid-swing, a charge, dust, splintered wood, backlight, sparks and tense stances.
- No nudity, sexual content or erotic description; everyone stays clothed.
- Keep the drama: tension, peril, motion and intensity are encouraged.`,
  },
};

export function renderBloodPolicy(prompt: PromptFile, allowBlood: boolean): string {
  if (!prompt.text.includes(BLOOD_POLICY_TOKEN)) return prompt.text;
  const policies = BLOOD_POLICIES[prompt.name as "analyst" | "prompt-writer"];
  if (!policies) throw new Error(`Prompt ${prompt.name} uses ${BLOOD_POLICY_TOKEN} without a blood policy`);
  return prompt.text.replace(BLOOD_POLICY_TOKEN, policies[allowBlood ? "allow" : "disallow"]);
}

export const FOCAL_INSTRUCTION_TOKEN = "{{FOCAL_INSTRUCTION}}";

/**
 * Renders prompt-writer.md's `position` field instruction from the
 * focalCapEnabled flag — default OFF: every present
 * party member gets a face, "background" only for someone genuinely out of
 * shot. When on, the cap text is built from focalCapMax, not hand-written,
 * so a settings change (2-4) is reflected without a prompt edit.
 */
export function renderFocalInstruction(text: string, focalCapEnabled: boolean, focalCapMax = 2): string {
  if (!text.includes(FOCAL_INSTRUCTION_TOKEN)) return text;
  const instruction = focalCapEnabled
    ? `"left"/"right"/"center" for AT MOST ${focalCapMax} (the ones whose face matters now), "background" for the rest.`
    : `"left"/"right"/"center" for every party member whose face is actually in this shot, "background" only for someone genuinely not in the frame right now.`;
  return text.replace(FOCAL_INSTRUCTION_TOKEN, instruction);
}

export function parsePromptFile(name: string, raw: string): PromptFile {
  const normalized = raw.replace(/\r\n/g, "\n");
  const match = /^version:\s*(\S+)\s*\n---\s*\n/.exec(normalized);
  if (!match) {
    throw new Error(`Prompt file ${name} must start with a "version: N" line followed by "---"`);
  }
  return { name, version: match[1], text: normalized.slice(match[0].length).trim() };
}

export function loadPromptFile(name: string, dir = path.join(ROOT_DIR, "prompts")): PromptFile {
  return parsePromptFile(name, readFileSync(path.join(dir, `${name}.md`), "utf-8"));
}

let cached: { analyst: PromptFile; writer: PromptFile } | undefined;

/** Loaded once per process (startup / first use). */
export function getPrompts(): { analyst: PromptFile; writer: PromptFile } {
  if (!cached) {
    cached = { analyst: loadPromptFile("analyst"), writer: loadPromptFile("prompt-writer") };
  }
  return cached;
}

export function promptVersionStamp(p: { analyst: PromptFile; writer?: PromptFile }, includeWriter: boolean): string {
  const parts = [`analyst@${p.analyst.version}`];
  if (includeWriter && p.writer) parts.push(`writer@${p.writer.version}`);
  return parts.join(",");
}
