import type { LLMProvider } from "./provider.js";
import type { CharacterAction, CharacterFramePosition, ImageClass, SceneAnalysis, SceneState, VisualDirection } from "../types.js";
import {
  AnalystOutputSchema,
  AnalystStrictSchema,
  VisualDirectionSchema,
  VisualDirectionStrictSchema,
  describePresence,
  normalizeFocalPosition,
  normalizeImageClass,
  normalizeSceneState,
  presentNames,
} from "./scene-state.js";
import { zodToStrictJsonSchema } from "./json-schema.js";
import { getPrompts, promptVersionStamp, renderBloodPolicy, renderFocalInstruction, type PromptFile } from "./prompts.js";
import { parseStructuredOutput } from "./structured-repair.js";
import { applyFocalRotation, computeFocalPriority } from "./focal-rotation.js";

export { AnalystOutputSchema, VisualDirectionSchema, extractJsonObject } from "./scene-state.js";

export const ANALYST_JSON_SCHEMA = { name: "scene_analysis", schema: zodToStrictJsonSchema(AnalystStrictSchema) };
export const VISUAL_JSON_SCHEMA = { name: "visual_direction", schema: zodToStrictJsonSchema(VisualDirectionStrictSchema) };

export const ANALYST_TEMPERATURE = 0.2;
export const PROMPT_WRITER_TEMPERATURE = 0.5;

export interface SceneAnalysisInput {
  previousScene?: SceneState;
  previousImageDescription?: string;
  /** Freeform opening context provided when the session started (e.g. "we fled the cave, exhausted"). Only relevant before a real scene exists — see buildAnalystUserPrompt. */
  initialDescription?: string;
  /**
   * Deterministic "previously on…" recap carried over from this campaign's
   * last ended session (see session/carryover.ts) — shown only for the very
   * first chunk of a new session (buildAnalystUserPrompt gates it on
   * `!previousScene`, same as initialDescription), never re-injected once
   * this session's own scene state exists.
   */
  carryover?: string;
  /** Campaign name and character roster, given as standing context so the model can correctly attribute speakers/PCs and keep descriptions consistent from one chunk to the next. */
  campaignName?: string;
  gameMasterName?: string;
  characters?: { name: string; description: string; playerName?: string }[];
  transcript: string;
  /** Session's spoken language (ISO 639-1, e.g. "ru") — recapCaption is written in this language. Absent = RECAP_LANGUAGE_DEFAULT ("ru"), per PersistedSession.language. */
  language?: string;
  /** Per-call model ids (settings.analystModel / promptWriterModel). Unset = the provider's own default. */
  models?: { analyst?: string; promptWriter?: string };
  /** Stable pseudonymous account identifier for OpenRouter's `user` field. */
  openRouterUser?: string;
  /**
   * Dry-spell awareness: how long the TV has shown the same picture as seen
   * from this chunk's position (SessionManager.getDrySpellContext), plus the
   * threshold (settings.maxMinutesWithoutImage) after which a "same location,
   * new moment" image is warranted. Omitted = no dry-spell paragraph.
   */
  drySpell?: DrySpellInput;
  /** Campaign setting controlling non-graphic blood in scene/image prompts. Absent = enabled. */
  allowBlood?: boolean;
  /** Test hook: override the prompt files. */
  prompts?: { analyst: PromptFile; writer: PromptFile };
  /** Cost-capture hook: called once per model call (analyst, then prompt-writer when it runs) with the model id and billed cost. */
  onCost?: (call: { type: "analyst" | "prompt_writer"; model: string; costUsd: number | null }) => void;
  /** ChunkContext (ADR 0002): same-session predecessor chunk's raw transcript tail, context only — never treated as facts to extract or a scene to describe (see renderPreviousChunkTailBlock). Absent = disabled, or no predecessor. */
  previousTranscriptTail?: string;
}

export interface DrySpellInput {
  minutesSinceLastImage?: number;
  consecutiveNoImageDecisions: number;
  recentNoImageReasons: string[];
  maxMinutesWithoutImage: number;
}

export const DEFAULT_MAX_MINUTES_WITHOUT_IMAGE = 25;

/** Session language fallback when PersistedSession.language is unset — mirrors RECAP_LANGUAGE_DEFAULT. */
export const DEFAULT_RECAP_LANGUAGE = "ru";

/**
 * Shared "PREVIOUS CHUNK TAIL" block for the analyst/story user prompts
 * (ChunkContext, ADR 0002): the labelled instruction that
 * this is context only, never a source of facts to extract or a scene to
 * describe — same wording either call site renders it with. Empty string
 * when there is no tail (disabled, or no predecessor).
 */
export function renderPreviousChunkTailBlock(tail: string | undefined): string {
  if (!tail) return "";
  return `\nPREVIOUS CHUNK TAIL (context only — do not extract facts or describe the scene from it):\n"""\n${tail}\n"""\n`;
}

/** The "IMAGE PACING" paragraph of the analyst user prompt; exported for the live harness. */
export function renderDrySpellBlock(d: DrySpellInput | undefined): string {
  if (!d) return "";
  const since = d.minutesSinceLastImage === undefined
    ? "No image has been generated yet this session."
    : `Minutes since the last generated image: ${d.minutesSinceLastImage}.`;
  const streak = `Consecutive segments that ended with no new image: ${d.consecutiveNoImageDecisions}.`;
  const reasons = d.recentNoImageReasons.length
    ? `Reasons given for the most recent no-image decisions (oldest first):\n${d.recentNoImageReasons.map((r) => `- ${r}`).join("\n")}`
    : "";
  const dry = d.minutesSinceLastImage !== undefined && d.minutesSinceLastImage >= d.maxMinutesWithoutImage;
  const verdict = dry
    ? `DRY SPELL: the screen has shown the same picture for ${d.minutesSinceLastImage} minutes, longer than the ${d.maxMinutesWithoutImage}-minute limit. Apply the dry-spell rule from your instructions.`
    : `Dry-spell limit: ${d.maxMinutesWithoutImage} minutes (not reached).`;
  return `\nIMAGE PACING:\n${[since, streak, reasons, verdict].filter(Boolean).join("\n")}\n`;
}

// --- Call A: analyst ---------------------------------------------------------

export function buildAnalystUserPrompt(input: SceneAnalysisInput): string {
  const { previousScene, previousImageDescription, initialDescription, carryover, campaignName, gameMasterName, characters, transcript } = input;
  const campaignBlock =
    campaignName || gameMasterName || characters?.length
      ? [
          campaignName ? `Campaign: ${campaignName}` : undefined,
          gameMasterName ? `Game Master: ${gameMasterName}` : undefined,
          characters?.length
            ? `Known characters:\n${characters.map((c) => `- ${c.name}${c.playerName ? ` (player: ${c.playerName})` : ""}: ${c.description || "no description"}`).join("\n")}`
            : undefined,
        ]
          .filter(Boolean)
          .join("\n")
      : "No campaign or character details provided.";

  // The manual initial description is a one-time seed for the first segment
  // only. Once a real, transcript-grounded scene exists, repeating it in
  // every prompt risks contradicting what actually happened since — it's
  // deliberately not carried forward like previousScene/previousImageDescription are.
  // carryover (the previous session's "previously on…") is subject to the
  // same rule: it only ever seeds the very first segment, alongside — not
  // instead of — initialDescription, which wins when both are present.
  const previousSceneBlock = previousScene
    ? `Location: ${previousScene.location}\nDescription: ${previousScene.description}\nCharacters: ${previousScene.characters_present.map(describePresence).join(", ") || "unknown"}\nKey visual elements: ${previousScene.important_visual_elements.join(", ") || "none"}`
    : initialDescription
      ? `None yet — this is the first segment of the session. The person starting this session provided this opening context, which may or may not yet be reflected in the transcript: "${initialDescription}"`
      : carryover
        ? `None yet — this is the first segment of the session. Where the story left off (from the previous session, may be outdated — the transcript takes priority and the scene may have changed since): "${carryover}"`
        : "None yet — this is the first segment of the session.";

  return `CAMPAIGN CONTEXT:
${campaignBlock}

PREVIOUS SCENE STATE:
${previousSceneBlock}

PREVIOUS GENERATED IMAGE DESCRIPTION:
${previousImageDescription ?? "None yet — no image has been generated this session."}
${renderDrySpellBlock(input.drySpell)}${renderPreviousChunkTailBlock(input.previousTranscriptTail)}
SESSION LANGUAGE: ${input.language ?? DEFAULT_RECAP_LANGUAGE} (write recapCaption in this language).

TRANSCRIPT OF THE LAST SEGMENT (imperfect; "Speaker N" labels, when present, are anonymous per-segment voice indices, not names):
"""
${transcript}
"""

Analyze this segment and respond with the JSON object described in your instructions.`;
}

export interface AnalystResult {
  summary: string;
  current_scene: SceneState;
  generate_image: boolean;
  reason: string;
  image_class?: ImageClass;
  /** Model id actually used and its billed cost (null = provider didn't report one), for cost capture at the chunk-processor call site. */
  callModel: string;
  costUsd: number | null;
  recapCaption?: string;
  /** See SceneAnalysis.in_game's doc comment. */
  in_game: boolean;
}

export async function runAnalyst(llm: LLMProvider, input: SceneAnalysisInput, prompt: PromptFile): Promise<AnalystResult> {
  let callModel = input.models?.analyst ?? "default";
  let costUsd: number | null = null;
  let finishReason: string | undefined;
  const request = {
    system: renderBloodPolicy(prompt, input.allowBlood !== false),
    user: buildAnalystUserPrompt(input),
    jsonMode: true,
    jsonSchema: ANALYST_JSON_SCHEMA,
    model: input.models?.analyst,
    openRouterUser: input.openRouterUser,
    temperature: ANALYST_TEMPERATURE,
    reasoningEffort: "minimal" as const,
    // Summary + rich per-character scene state is typically 400-800 tokens.
    // Some OpenRouter-routed models fall back to a low provider-side default
    // when this isn't set explicitly, silently truncating the JSON.
    maxTokens: 2000,
    onUsage: (info: { model: string; costUsd: number | null; finishReason?: string }) => { callModel = info.model; costUsd = info.costUsd; finishReason = info.finishReason; },
  };
  const raw = await llm.complete(request);
  const { value: parsed } = await parseStructuredOutput({
    raw,
    schemaName: "Scene analysis",
    schema: AnalystOutputSchema,
    finishReason,
    // A failed scene analysis loses the chunk's facts entirely — the
    // lenient path keeps the chunk alive with a defensible "no image, flag
    // it" shape rather than failing outright: generate_image=false (never
    // spend a paid image call on an under-specified scene) and
    // location/description/summary fall back to the transcript-derived
    // scene if the model left them out, never empty strings a reader could
    // mistake for "nothing happened".
    lenientCoerce: (candidate) => {
      const c = (candidate && typeof candidate === "object" ? candidate : {}) as Record<string, unknown>;
      const scene = (c.current_scene && typeof c.current_scene === "object" ? c.current_scene : {}) as Record<string, unknown>;
      return {
        ...c,
        summary: typeof c.summary === "string" ? c.summary : "(analysis incomplete — model response was missing required fields)",
        reason: typeof c.reason === "string" ? c.reason : "",
        generate_image: false,
        in_game: typeof c.in_game === "boolean" ? c.in_game : true,
        current_scene: {
          location: typeof scene.location === "string" ? scene.location : "unknown",
          description: typeof scene.description === "string" ? scene.description : "unknown",
          characters_present: Array.isArray(scene.characters_present) ? scene.characters_present : [],
          important_visual_elements: Array.isArray(scene.important_visual_elements) ? scene.important_visual_elements : [],
        },
      };
    },
  });
  // Defensive: a contradictory model response (in_game=false but
  // generate_image=true) must never still spend an image call.
  const generate_image = parsed.in_game ? parsed.generate_image : false;
  const result: AnalystResult = {
    summary: parsed.summary,
    current_scene: normalizeSceneState(parsed.current_scene),
    generate_image,
    reason: parsed.reason,
    callModel,
    costUsd,
    in_game: parsed.in_game,
  };
  // Only meaningful alongside a yes; a stray label on a "no" is noise.
  const imageClass = generate_image ? normalizeImageClass(parsed.image_class) : undefined;
  if (imageClass) result.image_class = imageClass;
  // Same rule: a caption only matters for a chunk that actually produced an
  // image (see recapCaption's doc comment on SceneAnalysis).
  const recapCaption = generate_image ? parsed.recapCaption?.trim() : undefined;
  if (recapCaption) result.recapCaption = recapCaption;
  return scrubSpeakerIndices(result);
}

const SPEAKER_INDEX_RE = /\bSpeaker\s*\d+\b/gi;

/**
 * Diarized transcripts label voices "Speaker N"; those indices restart at 0
 * on every chunk, so if the analyst ever echoes one into its output it would
 * poison the next chunk's "previous scene state". Strip them defensively
 * (the prompt already forbids it) and log when it happens.
 */
export function scrubSpeakerIndices(result: AnalystResult): AnalystResult {
  let hits = 0;
  const scrub = (s: string): string => s.replace(SPEAKER_INDEX_RE, () => { hits++; return "a voice"; });
  const scene = result.current_scene;
  const out: AnalystResult = {
    summary: scrub(result.summary),
    reason: scrub(result.reason),
    generate_image: result.generate_image,
    callModel: result.callModel,
    costUsd: result.costUsd,
    in_game: result.in_game,
    ...(result.image_class ? { image_class: result.image_class } : {}),
    ...(result.recapCaption ? { recapCaption: scrub(result.recapCaption) } : {}),
    current_scene: {
      location: scrub(scene.location),
      description: scrub(scene.description),
      important_visual_elements: scene.important_visual_elements.map(scrub),
      characters_present: scene.characters_present.map((c) => ({
        ...c,
        ...(c.form ? { form: scrub(c.form) } : {}),
        ...(c.condition ? { condition: scrub(c.condition) } : {}),
        ...(c.current_action ? { current_action: scrub(c.current_action) } : {}),
      })),
    },
  };
  if (hits > 0) {
    console.warn(JSON.stringify({ timestamp: new Date().toISOString(), event: "analyst.speaker_index_leak", replaced: hits }));
  }
  return out;
}

// --- Call B: prompt writer ---------------------------------------------------

export interface PromptWriterInput {
  scene: SceneState;
  /** Stable pseudonymous account identifier for OpenRouter's `user` field. */
  openRouterUser?: string;
  /** Optional style hints (campaign.stylePrompt) so the writer matches the look; never appearance. */
  styleHints?: string;
  /** Campaign setting controlling non-graphic blood in image direction. Absent = enabled. */
  allowBlood?: boolean;
  model?: string;
  /**
   * "At most N faces" cap feature. Absent/false = the
   * old roster-order cap and "no other faces" line are both skipped; every
   * present character gets a focal slot unless the scene genuinely puts
   * them out of shot. True = enforceFocalCap + applyFocalRotation run,
   * capped at focalCapMax (default 2).
   */
  focalCapEnabled?: boolean;
  focalCapMax?: number;
  /**
   * How many consecutive recent frames (ending at this one) found each
   * present character in the background — keyed by roster name. Only
   * consulted when focalCapEnabled; feeds computeFocalPriority so nobody
   * gets stuck out of frame indefinitely.
   */
  backgroundStreaks?: Record<string, number>;
}

export function buildPromptWriterUserPrompt(input: PromptWriterInput): string {
  const present = input.scene.characters_present.filter((c) => c.present);
  const characterLines = present.length
    ? present
        .map((c) => {
          const bits: string[] = [];
          bits.push(`current form: ${c.form ?? "humanoid (usual body)"}`);
          if (c.condition) bits.push(`condition: ${c.condition}`);
          if (c.current_action) bits.push(`doing: ${c.current_action}`);
          return `- ${c.name} — ${bits.join("; ")}`;
        })
        .join("\n")
    : "(no party members on screen)";

  return `SCENE:
Location: ${input.scene.location}
Description: ${input.scene.description}
Key visual elements: ${input.scene.important_visual_elements.join(", ") || "none"}

PARTY MEMBERS ON SCREEN (${present.length}) — use these exact names, one entry each in "characters":
${characterLines}
${input.styleHints ? `\nSTYLE (already applied downstream; match its tone, do not repeat it): ${input.styleHints}\n` : ""}
Describe this single frame and respond with the JSON object described in your instructions.`;
}

export interface PromptWriterResult extends VisualDirection {
  callModel: string;
  costUsd: number | null;
}

export async function runPromptWriter(llm: LLMProvider, input: PromptWriterInput, prompt: PromptFile): Promise<PromptWriterResult> {
  let callModel = input.model ?? "default";
  let costUsd: number | null = null;
  let finishReason: string | undefined;
  const request = {
    system: renderFocalInstruction(renderBloodPolicy(prompt, input.allowBlood !== false), input.focalCapEnabled === true, input.focalCapMax),
    user: buildPromptWriterUserPrompt(input),
    jsonMode: true,
    jsonSchema: VISUAL_JSON_SCHEMA,
    model: input.model,
    openRouterUser: input.openRouterUser,
    temperature: PROMPT_WRITER_TEMPERATURE,
    // Thinking models (gemini-3.5-flash) spend hidden reasoning tokens from this
    // budget; "minimal" keeps it near zero and the JSON itself is ~200-400 tokens.
    reasoningEffort: "minimal" as const,
    maxTokens: 2000,
    onUsage: (info: { model: string; costUsd: number | null; finishReason?: string }) => { callModel = info.model; costUsd = info.costUsd; finishReason = info.finishReason; },
  };
  const raw = await llm.complete(request);
  const { value: parsed } = await parseStructuredOutput({
    raw,
    schemaName: "Prompt writer",
    schema: VisualDirectionSchema,
    finishReason,
    // shot/environment/lighting_mood default to empty (renderSceneDirection
    // drops empty parts), characters defaults to [] (no reference-image
    // framing, but the scene still gets generated) — never fail the whole
    // image stage over the prompt-writer's secondary fields.
    lenientCoerce: (candidate) => {
      const c = (candidate && typeof candidate === "object" ? candidate : {}) as Record<string, unknown>;
      return {
        shot: typeof c.shot === "string" ? c.shot : "",
        environment: typeof c.environment === "string" ? c.environment : "",
        lighting_mood: typeof c.lighting_mood === "string" ? c.lighting_mood : "",
        characters: Array.isArray(c.characters) ? c.characters : [],
        focal_element: typeof c.focal_element === "string" ? c.focal_element : undefined,
      };
    },
  });
  const clean = (v: string | null | undefined) => {
    const t = v?.trim();
    return t && !/^(null|none|humanoid)$/i.test(t) ? t : undefined;
  };
  const mappedCharacters = parsed.characters.map((c) => {
    const entry: VisualDirection["characters"][number] = { name: c.name, action: c.action.trim() };
    const pose = clean(c.pose);
    const form = clean(c.form);
    const position = normalizeFocalPosition(c.position);
    if (pose) entry.pose = pose;
    if (form) entry.form = form;
    if (position) entry.position = position;
    return entry;
  });
  // Non-human form stays a separate rule regardless of the flag (closes the
  // chunk-021 double-draw bug — see reference-set.ts); it never re-enters
  // the focal-cap/rotation logic below.
  const capped = input.focalCapEnabled
    ? enforceFocalCap(mappedCharacters, input.focalCapMax ?? 2)
    : mappedCharacters;
  const rotated = input.focalCapEnabled
    ? applyFocalRotation(
        capped,
        computeFocalPriority(
          input.scene.characters_present.filter((c) => c.present),
          input.backgroundStreaks ?? {},
        ),
        input.focalCapMax ?? 2,
      )
    : capped;
  const out: PromptWriterResult = {
    shot: parsed.shot.trim(),
    environment: parsed.environment.trim(),
    lighting_mood: parsed.lighting_mood.trim(),
    characters: rotated,
    callModel,
    costUsd,
  };
  const focal = clean(parsed.focal_element);
  if (focal) out.focal_element = focal;
  return out;
}

/**
 * Defensive cap on top of the prompt-writer's own instructions: at most
 * `max` characters may hold a non-"background" position (left/right/center
 * — the ones eligible for a reference photo, see reference-set.ts). Keeps
 * the first `max` in list order and demotes the rest to background rather
 * than failing the chunk on a model that ignores the cap instruction. Only
 * called when focalCapEnabled — flag off means every
 * present character keeps whatever position the prompt-writer gave it.
 */
export function enforceFocalCap(characters: VisualDirection["characters"], max = 2): VisualDirection["characters"] {
  let focalSeen = 0;
  return characters.map((c) => {
    if (!c.position || c.position === "background") return c;
    focalSeen++;
    return focalSeen <= max ? c : { ...c, position: "background" as CharacterFramePosition };
  });
}

/** Flattens the structured direction into the composer's `scene` text. */
export function renderSceneDirection(v: VisualDirection): string {
  const parts = [v.shot, v.environment, v.lighting_mood, v.focal_element ? `Focal point: ${v.focal_element}` : undefined]
    .map((p) => p?.trim())
    .filter((p): p is string => Boolean(p))
    .map((p) => (/[.!?]$/.test(p) ? p : `${p}.`));
  return parts.join(" ");
}

export function toCharacterActions(v: VisualDirection): CharacterAction[] {
  return v.characters.map((c) => {
    // Join with a single space, not "; " — the writer's own `action`/`pose`
    // text sometimes ends in a period, which "; " turned into a stray ".;"
    // artifact once compose-prompt.ts appended its own trailing period.
    const action = [c.action, c.pose]
      .map((s) => s?.trim().replace(/[.;]+$/, ""))
      .filter((s): s is string => Boolean(s))
      .join(", ");
    const entry: CharacterAction = { name: c.name };
    if (action) entry.action = action;
    if (c.form) entry.form = c.form;
    if (c.position) entry.position = c.position;
    return entry;
  });
}

// --- Orchestration -----------------------------------------------------------

/**
 * Assembles the final SceneAnalysis from an analyst result and (when the
 * analyst asked for one) a prompt-writer result — the pure part of
 * analyzeScene's orchestration, split out so chunk-processor.ts's Stage-based
 * orchestration (src/pipelines/chunk/{scene,prompt}.stage.ts, each its own
 * runStage call for spend-gate/cost-recording reasons) can build the exact
 * same SceneAnalysis shape as analyzeScene without duplicating this logic.
 * `models` is the ChunkProcessorDeps.getModels() result (or
 * SceneAnalysisInput.models), not AnalystResult/PromptWriterResult's own
 * `callModel` — those track the model actually used for cost capture, kept
 * separate from the "requested" model id recorded on SceneAnalysis.models.
 */
export function buildSceneAnalysis(
  analyst: AnalystResult,
  models: { analyst?: string; promptWriter?: string } | undefined,
  prompts: { analyst: PromptFile; writer: PromptFile },
  visual?: PromptWriterResult,
): SceneAnalysis {
  const base: SceneAnalysis = {
    summary: analyst.summary,
    current_scene: analyst.current_scene,
    generate_image: analyst.generate_image,
    reason: analyst.reason,
    in_game: analyst.in_game,
    ...(analyst.image_class ? { image_class: analyst.image_class } : {}),
    ...(analyst.recapCaption ? { recapCaption: analyst.recapCaption } : {}),
    image_prompt: "",
    promptVersion: promptVersionStamp(prompts, false),
    models: { analyst: models?.analyst ?? "default" },
  };
  if (!analyst.generate_image || !visual) return base;

  const image_prompt = renderSceneDirection(visual);
  if (!image_prompt.trim()) {
    return { ...base, generate_image: false, reason: `${base.reason} (prompt writer returned an empty scene; image skipped)` };
  }
  return {
    ...base,
    image_prompt,
    character_actions: toCharacterActions(visual),
    visual,
    promptVersion: promptVersionStamp(prompts, true),
    models: { analyst: models?.analyst ?? "default", promptWriter: models?.promptWriter ?? "default" },
  };
}

/**
 * Two-call scene analysis: the analyst (A) reads the transcript and produces
 * scene state + the generate_image decision; the prompt writer (B) sees only
 * that scene state and produces structured visual fields. B is skipped when
 * A says no image is needed. Used by the verify-* scripts and this file's
 * own tests; chunk-processor.ts no longer calls this directly (see
 * buildSceneAnalysis's doc comment) but every prompt/schema/model decision
 * it makes flows through the same runAnalyst/runPromptWriter used here.
 */
export async function analyzeScene(
  llm: LLMProvider,
  input: SceneAnalysisInput & { styleHints?: string },
): Promise<SceneAnalysis> {
  const prompts = input.prompts ?? getPrompts();
  const analyst = await runAnalyst(llm, input, prompts.analyst);
  input.onCost?.({ type: "analyst", model: analyst.callModel, costUsd: analyst.costUsd });
  if (!analyst.generate_image) return buildSceneAnalysis(analyst, input.models, prompts);

  const visual = await runPromptWriter(
    llm,
    { scene: analyst.current_scene, styleHints: input.styleHints, allowBlood: input.allowBlood, model: input.models?.promptWriter, openRouterUser: input.openRouterUser },
    prompts.writer,
  );
  input.onCost?.({ type: "prompt_writer", model: visual.callModel, costUsd: visual.costUsd });
  return buildSceneAnalysis(analyst, input.models, prompts, visual);
}

/** Names the composer should render (present characters only). */
export function presentCharacterNames(scene: SceneState | undefined): string[] {
  return presentNames(scene);
}
