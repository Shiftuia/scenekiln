/**
 * One-off verification harness for the analyst / prompt-writer split (the analyst/prompt-writer split).
 *
 *   npx tsx scripts/verify-analyst-split.ts [chunk numbers...]
 *   DRY_SPELL_MINUTES=30 npx tsx scripts/verify-analyst-split.ts 003   # simulate a dry spell
 *
 * For each chunk of the 2026-09-08 session: diarize the webm live (cached in
 * /tmp/dnd-verify/<chunk>.diarized.txt), run the analyst with the scene state
 * carried forward from the previous chunk, run the prompt writer when the
 * analyst asked for an image, then check the writer output against the
 * sanitizer's gore vocabulary (sanitizeImagePrompt must be a no-op). LLM calls
 * only — no image generation.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "../src/config.js";
import { OpenRouterDiarizedTranscriptionProvider } from "../src/transcription/openrouter-diarized.js";
import { OpenRouterProvider } from "../src/llm/openrouter.js";
import { analyzeScene, renderSceneDirection, runPromptWriter, toCharacterActions } from "../src/llm/scene-analysis.js";
import { getPrompts } from "../src/llm/prompts.js";
import { sanitizeImagePrompt } from "../src/image/prompt-sanitizer.js";
import { composeImagePrompt } from "../src/image/compose-prompt.js";
import { presentNames } from "../src/llm/scene-state.js";
import type { SceneState } from "../src/types.js";

const SESSION = "data/campaigns/001-campaign/sessions/2026-01-01_120000-demo";
const CACHE = "/tmp/dnd-verify";
const nums = (process.argv.slice(2).length ? process.argv.slice(2) : ["001", "002", "003", "004", "005"])
  // Accept "3" / "c3" / "chunk-003" as well as "003".
  .map((a) => a.replace(/\D/g, "").padStart(3, "0"));
const models = { analyst: process.env.ANALYST_MODEL ?? "google/gemini-3.1-flash-lite", promptWriter: process.env.PROMPT_WRITER_MODEL ?? "google/gemini-3.5-flash" };
// DRY_SPELL_MINUTES=30: simulate "the TV has shown the same picture for N
// minutes" for every chunk (the dry-spell pacing requirement requirement 5). Unset = no IMAGE
// PACING block, i.e. the pre-dry-spell behaviour.
const drySpellMinutes = process.env.DRY_SPELL_MINUTES ? Number(process.env.DRY_SPELL_MINUTES) : undefined;
const maxMinutesWithoutImage = Number(process.env.MAX_MINUTES_WITHOUT_IMAGE ?? 25);

await mkdir(CACHE, { recursive: true });
const stt = new OpenRouterDiarizedTranscriptionProvider(config.openrouterApiKey, () => "microsoft/mai-transcribe-2", { log: (m) => console.error("  " + m) });
const llm = new OpenRouterProvider(config.openrouterApiKey, () => models.analyst);
const campaign = JSON.parse(await readFile("data/campaigns/001-campaign/campaign.json", "utf-8"));

let previousScene: SceneState | undefined;
let previousImageDescription: string | undefined;
const report: Record<string, unknown>[] = [];

for (const n of nums) {
  const cachePath = path.join(CACHE, `chunk-${n}.diarized.txt`);
  let transcript: string;
  try {
    transcript = await readFile(cachePath, "utf-8");
  } catch {
    const r = await stt.transcribe({ audioPath: `${SESSION}/audio/chunk-${n}.webm`, format: "webm" });
    transcript = r.text;
    await writeFile(cachePath, transcript);
  }
  console.log(`\n=== chunk-${n} (${transcript.length} chars, ${transcript.split("\n").length} turns)`);
  const t0 = Date.now();
  const a = await analyzeScene(llm, {
    previousScene,
    previousImageDescription,
    campaignName: campaign.name,
    gameMasterName: campaign.gameMasterName,
    characters: campaign.characters,
    transcript,
    styleHints: campaign.stylePrompt,
    models,
    drySpell: drySpellMinutes === undefined
      ? undefined
      : {
          minutesSinceLastImage: drySpellMinutes,
          consecutiveNoImageDecisions: Math.max(0, Math.floor(drySpellMinutes / 10) - 1),
          recentNoImageReasons: drySpellMinutes >= 20 ? ["Ordinary conversation, no visual change", "Combat continuing without a big visual change"] : [],
          maxMinutesWithoutImage,
        },
  });
  const ms = Date.now() - t0;
  // FORCE_WRITER=1: run the prompt writer even when the analyst skipped the
  // image, so the safety path can be exercised on recap chunks like 004.
  if (!a.generate_image && process.env.FORCE_WRITER) {
    const visual = await runPromptWriter(llm, { scene: a.current_scene, styleHints: campaign.stylePrompt, model: models.promptWriter }, getPrompts().writer);
    a.visual = visual;
    a.image_prompt = renderSceneDirection(visual);
    a.character_actions = toCharacterActions(visual);
    a.generate_image = true;
    a.reason += " [writer forced by FORCE_WRITER]";
  }
  const flatAnalysis = JSON.stringify(a);
  const speakerLeak = /Speaker\s*\d/i.test(flatAnalysis);
  const playerLeak = (campaign.characters as { playerName?: string }[]).some((c) => c.playerName && flatAnalysis.includes(c.playerName));
  let writerCheck: Record<string, unknown> | undefined;
  if (a.generate_image) {
    const writerText = JSON.stringify(a.visual);
    // sanitizeImagePrompt also collapses whitespace; compare against the
    // normalised original so only real vocabulary replacements count.
    const norm = (s: string) => s.replace(/\s+/g, " ").trim();
    const sanitized = sanitizeImagePrompt(writerText);
    const composed = composeImagePrompt({
      stylePrompt: campaign.stylePrompt,
      scene: a.image_prompt,
      roster: campaign.characters,
      presentNames: presentNames(a.current_scene),
      characterActions: a.character_actions,
      hasReferencePhoto: true,
    });
    writerCheck = {
      gore_vocabulary_hit: sanitized !== norm(writerText),
      sanitized_diff: sanitized !== norm(writerText) ? sanitized : undefined,
      composed_prompt_gore_hit: sanitizeImagePrompt(composed) !== norm(composed),
    };
    previousImageDescription = a.image_prompt;
  }
  previousScene = a.current_scene;
  const entry = {
    chunk: `chunk-${n}`,
    ms,
    promptVersion: a.promptVersion,
    models: a.models,
    summary: a.summary,
    generate_image: a.generate_image,
    image_class: a.image_class,
    reason: a.reason,
    dry_spell_minutes: drySpellMinutes,
    current_scene: a.current_scene,
    visual: a.visual,
    image_prompt: a.image_prompt,
    checks: { speakerLeak, playerLeak, ...writerCheck },
  };
  report.push(entry);
  console.log(JSON.stringify(entry, null, 1));
}
await writeFile(path.join(CACHE, "report.json"), JSON.stringify(report, null, 2));
console.log(`\nreport: ${path.join(CACHE, "report.json")}`);
