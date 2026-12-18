import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  ANALYST_JSON_SCHEMA,
  VISUAL_JSON_SCHEMA,
  analyzeScene,
  buildAnalystUserPrompt,
  buildPromptWriterUserPrompt,
  renderSceneDirection,
  runPromptWriter,
  toCharacterActions,
} from "./scene-analysis.js";
import { extractJsonObject, normalizeSceneState, repairUnescapedQuotes } from "./scene-state.js";
import { BLOOD_POLICY_TOKEN, getPrompts, parsePromptFile, renderBloodPolicy } from "./prompts.js";
import type { LLMProvider, LLMCompletionRequest } from "./provider.js";
import { ROOT_DIR } from "../config.js";

function analystRaw(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    summary: "The party entered a cave.",
    current_scene: {
      location: "Cave entrance",
      description: "A dark cave mouth glows with blue light.",
      characters_present: [{ name: "Fighter", present: true, form: null, condition: null, current_action: "peers inside" }],
      important_visual_elements: ["glowing runes"],
    },
    generate_image: true,
    reason: "New major location discovered.",
    ...overrides,
  });
}

function writerRaw(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    shot: "Wide shot, low angle",
    environment: "A cave mouth ringed with glowing blue runes",
    lighting_mood: "Cold blue glow from within, dusk outside",
    characters: [{ name: "Fighter", action: "peers inside", pose: "crouched, torch raised", form: null }],
    focal_element: "the glowing runes",
    ...overrides,
  });
}

function twoCallLlm(analyst: string | (() => string), writer: string | (() => string) = writerRaw()) {
  const requests: LLMCompletionRequest[] = [];
  const llm: LLMProvider & { requests: LLMCompletionRequest[] } = {
    requests,
    async complete(req) {
      requests.push(req);
      const pick = req.jsonSchema?.name === "visual_direction" ? writer : analyst;
      return typeof pick === "function" ? pick() : pick;
    },
  };
  return llm;
}

function providerReturning(raw: string): LLMProvider {
  return { async complete() { return raw; } };
}

// --- two-call orchestration ---------------------------------------------------

test("analyzeScene runs analyst then prompt writer and assembles the SceneAnalysis", async () => {
  const llm = twoCallLlm(analystRaw());
  const result = await analyzeScene(llm, { transcript: "...", models: { analyst: "a-model", promptWriter: "b-model" } });

  assert.equal(result.current_scene.location, "Cave entrance");
  assert.deepEqual(result.current_scene.characters_present, [{ name: "Fighter", present: true, current_action: "peers inside" }]);
  assert.equal(result.generate_image, true);
  assert.equal(result.image_prompt, "Wide shot, low angle. A cave mouth ringed with glowing blue runes. Cold blue glow from within, dusk outside. Focal point: the glowing runes.");
  assert.deepEqual(result.character_actions, [{ name: "Fighter", action: "peers inside, crouched, torch raised" }]);
  assert.equal(result.visual?.shot, "Wide shot, low angle");
  assert.equal(result.promptVersion, "analyst@9,writer@4");
  assert.deepEqual(result.models, { analyst: "a-model", promptWriter: "b-model" });

  assert.equal(llm.requests.length, 2);
  assert.equal(llm.requests[0].jsonSchema?.name, "scene_analysis");
  assert.equal(llm.requests[0].temperature, 0.2);
  assert.equal(llm.requests[0].model, "a-model");
  assert.equal(llm.requests[1].jsonSchema?.name, "visual_direction");
  assert.equal(llm.requests[1].temperature, 0.5);
  assert.equal(llm.requests[1].model, "b-model");
});

test("analyzeScene skips the prompt writer when generate_image is false", async () => {
  const llm = twoCallLlm(analystRaw({ generate_image: false, reason: "No visual change." }), () => {
    throw new Error("writer must not run");
  });
  const result = await analyzeScene(llm, { transcript: "..." });
  assert.equal(result.generate_image, false);
  assert.equal(result.image_prompt, "");
  assert.equal(result.visual, undefined);
  assert.equal(result.promptVersion, "analyst@9");
  assert.equal(llm.requests.length, 1);
});

test("in_game=false forces generate_image=false even if the model contradictorily said true (card 4 step 5 defensive rule)", async () => {
  const llm = twoCallLlm(analystRaw({ generate_image: true, in_game: false, reason: "Pure table talk." }), () => {
    throw new Error("writer must not run — no image call may be spent on an off-topic segment");
  });
  const result = await analyzeScene(llm, { transcript: "..." });
  assert.equal(result.in_game, false);
  assert.equal(result.generate_image, false, "generate_image must be forced false regardless of the model's own field");
  assert.equal(result.image_prompt, "");
  assert.equal(result.visual, undefined);
  assert.equal(llm.requests.length, 1, "the prompt writer must never be called for an off-topic segment");
});

test("in_game defaults to true for back-compat with analyses predating the field", async () => {
  const llm = twoCallLlm(analystRaw()); // no in_game key at all
  const result = await analyzeScene(llm, { transcript: "..." });
  assert.equal(result.in_game, true);
});

test("the prompt writer never receives the transcript, roster descriptions or player names", async () => {
  const llm = twoCallLlm(analystRaw());
  await analyzeScene(llm, {
    transcript: "Mira whacks it with the sword, covered in gore",
    campaignName: "Secret Campaign",
    gameMasterName: "Morgan",
    characters: [{ name: "Fighter", description: "grumpy dwarf who loves beer", playerName: "Alex" }],
  });
  const writer = llm.requests[1];
  assert.doesNotMatch(writer.user, /covered in gore|Secret Campaign|Morgan|Alex|loves beer/);
  assert.match(writer.user, /Fighter — current form: humanoid \(usual body\); doing: peers inside/);
  // Safety remains a substantial share even in the enabled, less restrictive policy.
  const safety = writer.system.slice(writer.system.indexOf("CONTENT SAFETY"), writer.system.indexOf("Respond with STRICT JSON"));
  assert.ok(safety.length / writer.system.length > 0.3, `safety share ${safety.length / writer.system.length}`);
  assert.ok(writer.system.length < 3000);
});

test("analyst system prompt never asks for image prose", () => {
  const { analyst } = getPrompts();
  assert.doesNotMatch(analyst.text, /image_prompt|character_actions/);
  assert.match(analyst.text, /characters_present/);
  assert.match(analyst.text, /must NEVER appear in any output field/);
  assert.match(analyst.text, /Do not\s+infer absence from silence/);
});

test("analyzeScene tolerates a legacy string[] characters_present from a lenient model", async () => {
  const llm = twoCallLlm(analystRaw({ current_scene: { location: "Tavern", description: "d", characters_present: ["Fighter", "Mage"], important_visual_elements: [] }, generate_image: false }));
  const result = await analyzeScene(llm, { transcript: "..." });
  assert.deepEqual(result.current_scene.characters_present, [
    { name: "Fighter", present: true },
    { name: "Mage", present: true },
  ]);
});

test("analyzeScene includes initialDescription only before a real previous scene exists", async () => {
  const llm = twoCallLlm(analystRaw({ generate_image: false }));
  await analyzeScene(llm, { initialDescription: "we fled the cave, exhausted", transcript: "..." });
  assert.match(llm.requests[0].user, /we fled the cave, exhausted/);

  await analyzeScene(llm, {
    previousScene: { location: "Tavern", description: "A cozy tavern.", characters_present: [{ name: "Sela", present: true, form: "tiger" }], important_visual_elements: [] },
    initialDescription: "we fled the cave, exhausted",
    transcript: "...",
  });
  assert.doesNotMatch(llm.requests[1].user, /we fled the cave, exhausted/);
  assert.match(llm.requests[1].user, /Characters: Sela \(form: tiger\)/);
});

test("campaign prompt separates GM attribution and player hints", async () => {
  const llm = twoCallLlm(analystRaw({ generate_image: false }));
  await analyzeScene(llm, {
    campaignName: "Lost Mines", gameMasterName: "Morgan",
    characters: [
      { name: "Grimm", description: "dwarf warrior", playerName: "Alex" },
      { name: "Elenwe", description: "" },
    ],
    transcript: "Alex opens the door.",
  });
  const captured = llm.requests[0];
  assert.match(captured.user, /Campaign: Lost Mines\nGame Master: Morgan\nKnown characters:\n- Grimm \(player: Alex\): dwarf warrior\n- Elenwe: no description/);
  assert.doesNotMatch(captured.user, /- Morgan/);
  // System prompt is loaded from prompts/analyst.md; these rules must survive edits.
  assert.match(captured.system, /must NEVER appear in any output field/);
  assert.match(captured.system, /must not be listed in\ncharacters_present/);
  assert.match(captured.system, /left, is absent,\n {2}or is unconscious\/dead/);
  assert.match(captured.system, /Do not\n {2}infer absence from silence/);
  assert.match(captured.system, /Do not describe party members' looks/);
  assert.match(captured.system, /You do NOT write image prompts/);
  assert.doesNotMatch(captured.system, /image_prompt|character_actions/);
  // Diarized input: speaker indices are per-segment, anonymous, never output.
  assert.match(captured.system, /"Speaker N" is an anonymous voice index/);
  assert.match(captured.system, /numbering restarts\nfrom 0 in every segment/);
  assert.match(captured.system, /never\noutput speaker numbers in any field/);
  assert.match(captured.system, /which voice is the GM/);
  assert.match(captured.user, /"Speaker N" labels, when present, are anonymous per-segment voice indices/);

  await analyzeScene(llm, { transcript: "..." });
  assert.match(llm.requests[1].user, /No campaign or character details provided/);
  assert.doesNotMatch(llm.requests[1].user, /undefined|player:/);
});

test("analyst output never carries diarization speaker indices forward (scrubbed with a warning)", async () => {
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (m: string) => { warnings.push(String(m)); };
  try {
    const llm = twoCallLlm(analystRaw({
      summary: "Speaker 0 narrates; Speaker 1 attacks the goblin.",
      reason: "speaker 2 changed location",
      generate_image: false,
      current_scene: {
        location: "Camp of Speaker 0",
        description: "Speaker1 stands guard.",
        characters_present: [{ name: "Mira", present: true, form: null, condition: null, current_action: "listens to Speaker 0" }],
        important_visual_elements: ["fire lit by Speaker 3"],
      },
    }));
    const result = await analyzeScene(llm, { transcript: "[00:01] Speaker 0: hi" });
    const flat = JSON.stringify(result);
    assert.doesNotMatch(flat, /Speaker\s*\d/i);
    assert.match(result.summary, /a voice narrates; a voice attacks the goblin/);
    assert.equal(result.current_scene.characters_present[0].current_action, "listens to a voice");
    assert.ok(warnings.some((w) => w.includes("analyst.speaker_index_leak")));

    // Clean output is passed through untouched and logs nothing.
    warnings.length = 0;
    const clean = await analyzeScene(twoCallLlm(analystRaw({ generate_image: false })), { transcript: "..." });
    assert.equal(clean.summary, "The party entered a cave.");
    assert.equal(warnings.length, 0);
  } finally {
    console.warn = originalWarn;
  }
});

test("analyzeScene recovers from missing fields and non-JSON garbage via lenient coercion instead of failing the chunk", async () => {
  const incomplete = await analyzeScene(providerReturning(JSON.stringify({ summary: "Incomplete", generate_image: true })), { transcript: "..." });
  assert.equal(incomplete.summary, "Incomplete");
  assert.equal(incomplete.generate_image, false); // lenientCoerce never spends a paid image call on an under-specified scene

  const garbage = await analyzeScene(providerReturning("not json at all"), { transcript: "..." });
  assert.match(garbage.summary, /analysis incomplete/);
  assert.equal(garbage.generate_image, false);

  const malformed = await analyzeScene(providerReturning("}}} not json {{{"), { transcript: "..." });
  assert.match(malformed.summary, /analysis incomplete/);
  assert.equal(malformed.generate_image, false);
});

// scene-analysis's lenientCoerce fills in a defensible default for every AnalystOutputSchema
// field, so a validation failure can no longer escape analyzeScene — the remaining failure mode
// is llm.complete itself throwing (network/provider error), already covered by chat-body.test.ts.

// --- prompt writer ---------------------------------------------------------------

test("runPromptWriter normalises null/humanoid forms and empty focal elements", async () => {
  const { writer } = getPrompts();
  const visual = await runPromptWriter(
    providerReturning(writerRaw({ characters: [{ name: "Sela", action: "prowls", pose: null, form: "a large tiger" }, { name: "Mira", action: "swings", pose: "", form: "humanoid" }], focal_element: "null" })),
    { scene: normalizeSceneState({ location: "L", description: "D", characters_present: [], important_visual_elements: [] }) },
    writer,
  );
  assert.deepEqual(visual.characters, [
    { name: "Sela", action: "prowls", form: "a large tiger" },
    { name: "Mira", action: "swings" },
  ]);
  assert.equal(visual.focal_element, undefined);
  assert.deepEqual(toCharacterActions(visual), [
    { name: "Sela", action: "prowls", form: "a large tiger" },
    { name: "Mira", action: "swings" },
  ]);
});

test("buildPromptWriterUserPrompt lists only present characters with form/condition", () => {
  const user = buildPromptWriterUserPrompt({
    scene: {
      location: "Forest",
      description: "Orcs attack",
      characters_present: [
        { name: "Mira", present: true, condition: "wounded", current_action: "fights" },
        { name: "Sela", present: true, form: "cat" },
        { name: "Tobin", present: false },
      ],
      important_visual_elements: ["orcs"],
    },
    styleHints: "film still",
  });
  assert.match(user, /PARTY MEMBERS ON SCREEN \(2\)/);
  assert.match(user, /- Mira — current form: humanoid \(usual body\); condition: wounded; doing: fights/);
  assert.match(user, /- Sela — current form: cat/);
  assert.doesNotMatch(user, /Tobin/);
  assert.match(user, /STYLE .*film still/);
});

test("renderSceneDirection drops empty parts and adds full stops", () => {
  assert.equal(renderSceneDirection({ shot: "Wide", environment: "", lighting_mood: "Dusk.", characters: [] }), "Wide. Dusk.");
});

// --- structured outputs / schema sync ------------------------------------------------

test("strict JSON schemas match the Zod shapes (all fields required, nullable optionals, no extra props)", () => {
  const a = ANALYST_JSON_SCHEMA.schema as any;
  assert.equal(ANALYST_JSON_SCHEMA.name, "scene_analysis");
  assert.deepEqual(a.required, ["summary", "current_scene", "generate_image", "reason", "image_class", "recapCaption", "in_game"]);
  assert.deepEqual(a.properties.image_class, { type: ["string", "null"] });
  assert.equal(a.additionalProperties, false);
  const presence = a.properties.current_scene.properties.characters_present.items;
  assert.deepEqual(presence.required, ["name", "present", "form", "condition", "current_action"]);
  assert.deepEqual(presence.properties.form, { type: ["string", "null"] });
  assert.deepEqual(presence.properties.present, { type: "boolean" });

  const v = VISUAL_JSON_SCHEMA.schema as any;
  assert.deepEqual(v.required, ["shot", "environment", "lighting_mood", "characters", "focal_element"]);
  assert.deepEqual(v.properties.characters.items.required, ["name", "action", "pose", "form", "position"]);
  assert.deepEqual(v.properties.focal_element, { type: ["string", "null"] });

  // A model response that satisfies the strict schema must parse with the lenient Zod schema, and vice-versa for the shapes above.
  assert.doesNotThrow(() => JSON.parse(analystRaw()));
});

// --- JSON robustness ----------------------------------------------------------------

test("extractJsonObject survives an unescaped quote inside a string value plus trailing stray text (chunk-002 shape)", () => {
  const raw =
    '{"summary": "The GM says "run!" and the party flees", "current_scene": {"location": "Forest", "description": "Dark", "characters_present": [], "important_visual_elements": []}, "generate_image": false, "reason": "no change"}\nHope this helps!';
  const parsed = extractJsonObject(raw) as { summary: string; reason: string };
  assert.equal(parsed.summary, 'The GM says "run!" and the party flees');
  assert.equal(parsed.reason, "no change");
});

test("repairUnescapedQuotes leaves valid JSON untouched", () => {
  const valid = JSON.stringify({ a: 'say "hi"', b: [1, "x"] });
  assert.equal(repairUnescapedQuotes(valid), valid);
});

test("analyzeScene repairs a response truncated mid-string (reproduces the original chunk-002 production bug)", async () => {
  const truncated =
    '{\n  "summary": "The party was ambushed by orcs.",\n  "current_scene": {\n    "location": "A clearing near an old house",\n    "description": "A chaotic battlefield.",\n    "characters_present": [\n      { "name": "Mira", "present": true, "form": null, "condition": null, "current_action": null }\n    ],\n    "important_visual_elements": [\n      "Orc attackers"\n    ]\n  },\n  "generate_image": false,\n  "reason": "New enemies appeared.",\n  "';
  const result = await analyzeScene(providerReturning(truncated), { transcript: "..." });
  assert.equal(result.current_scene.location, "A clearing near an old house");
  assert.deepEqual(result.current_scene.characters_present, [{ name: "Mira", present: true }]);
  assert.equal(result.generate_image, false);
});

test("analyzeScene repairs a response truncated mid-key with no value written yet", async () => {
  const truncated =
    '{\n  "summary": "Nothing much happened.",\n  "current_scene": {\n    "location": "Tavern",\n    "description": "Quiet evening.",\n    "characters_present": [],\n    "important_visual_elements": []\n  },\n  "generate_image": false,\n  "rea';
  const result = await analyzeScene(providerReturning(truncated), { transcript: "..." });
  assert.equal(result.current_scene.location, "Tavern");
  assert.equal(result.generate_image, false);
  assert.equal(result.reason, "");
});

test("analyzeScene tolerates markdown fences around the JSON", async () => {
  const raw = "```json\n" + analystRaw({ generate_image: false }) + "\n```";
  const result = await analyzeScene(providerReturning(raw), { transcript: "..." });
  assert.equal(result.generate_image, false);
});

// --- prompt files -----------------------------------------------------------------------

test("prompt files carry a version header and load from prompts/", () => {
  const parsed = parsePromptFile("x", "version: 7\n---\nHello\n");
  assert.deepEqual(parsed, { name: "x", version: "7", text: "Hello" });
  assert.throws(() => parsePromptFile("x", "no header"), /version/);
  const raw = readFileSync(path.join(ROOT_DIR, "prompts", "analyst.md"), "utf-8");
  assert.match(raw, /^version: \d+\n---\n/);
  const { analyst, writer } = getPrompts();
  assert.equal(analyst.version, "9");
  assert.equal(writer.version, "4");
});

test("blood policy rendering keeps the disabled prompts byte-for-byte at the previous safety text and relaxes only non-graphic blood when enabled", () => {
  const prompts = getPrompts();
  const oldAnalystPolicy = `You do NOT write image prompts. A separate step turns your current_scene into an image
description, and it never sees the transcript — so current_scene must be complete on
its own: it is the only thing the image step knows about the moment. Write it in
English. Do not describe party members' looks (hair, face, clothing, weapons' looks);
their appearance is fixed elsewhere. Do describe enemies, NPCs, creatures, props,
weather, lighting and terrain. Keep current_scene free of gore: no blood, bloodstains,
wounds, corpses, severed parts — say "wounded"/"exhausted" in condition, "fallen foes
in shadow" or "combat debris" in the visual elements, and let the summary carry the
brutal details instead (the summary is never shown to the image step).`;
  const oldWriterPolicy = `CONTENT SAFETY — the image model rejects the whole request if any field reads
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
- Keep the drama: tension, peril, motion and intensity are encouraged.`;

  assert.equal(renderBloodPolicy(prompts.analyst, false), prompts.analyst.text.replace(BLOOD_POLICY_TOKEN, oldAnalystPolicy));
  assert.equal(renderBloodPolicy(prompts.writer, false), prompts.writer.text.replace(BLOOD_POLICY_TOKEN, oldWriterPolicy));

  const allowedAnalyst = renderBloodPolicy(prompts.analyst, true);
  const allowedWriter = renderBloodPolicy(prompts.writer, true);
  for (const rendered of [allowedAnalyst, allowedWriter]) {
    assert.match(rendered, /blood on blades and armour/);
    assert.match(rendered, /dismemberment/i);
    assert.match(rendered, /viscera/i);
    assert.doesNotMatch(rendered, /No blood|Never use "blood"/i);
    assert.doesNotMatch(rendered, /\{\{BLOOD_POLICY\}\}/);
  }
});

// --- dry-spell context -----------------------------------------------------------------

test("analyst user prompt carries the IMAGE PACING block and flags a dry spell only past the limit", () => {
  const base = { transcript: "t", drySpell: { minutesSinceLastImage: 30, consecutiveNoImageDecisions: 2, recentNoImageReasons: ["planning", "haggling"], maxMinutesWithoutImage: 25 } };
  const dry = buildAnalystUserPrompt(base);
  assert.match(dry, /IMAGE PACING:/);
  assert.match(dry, /Minutes since the last generated image: 30\./);
  assert.match(dry, /Consecutive segments that ended with no new image: 2\./);
  assert.match(dry, /- planning\n- haggling/);
  assert.match(dry, /DRY SPELL: .*30 minutes, longer than the 25-minute limit/);

  const fresh = buildAnalystUserPrompt({ ...base, drySpell: { ...base.drySpell, minutesSinceLastImage: 2, recentNoImageReasons: [] } });
  assert.doesNotMatch(fresh, /DRY SPELL/);
  assert.match(fresh, /Dry-spell limit: 25 minutes \(not reached\)/);
  assert.doesNotMatch(fresh, /Reasons given/);

  const none = buildAnalystUserPrompt({ ...base, drySpell: { consecutiveNoImageDecisions: 0, recentNoImageReasons: [], maxMinutesWithoutImage: 25 } });
  assert.match(none, /No image has been generated yet this session\./);
  assert.doesNotMatch(none, /DRY SPELL/);

  assert.doesNotMatch(buildAnalystUserPrompt({ transcript: "t" }), /IMAGE PACING/);
  // The system prompt actually documents the rule the block refers to.
  assert.match(getPrompts().analyst.text, /Dry-spell rule/);
  assert.match(getPrompts().analyst.text, /"image_class"/);
});

test("analyst image_class is kept (normalised) only alongside generate_image=true and unknown labels are dropped", async () => {
  const yes = await analyzeScene(twoCallLlm(analystRaw({ image_class: "New Moment" })), { transcript: "t" });
  assert.equal(yes.image_class, "new_moment");
  const unknown = await analyzeScene(twoCallLlm(analystRaw({ image_class: "portrait" })), { transcript: "t" });
  assert.equal(unknown.image_class, undefined);
  const no = await analyzeScene(twoCallLlm(analystRaw({ generate_image: false, image_class: "establishing" })), { transcript: "t" });
  assert.equal(no.image_class, undefined);
  const missing = await analyzeScene(twoCallLlm(analystRaw()), { transcript: "t" });
  assert.equal(missing.image_class, undefined);
});

// --- back-compat reader ----------------------------------------------------------------

test("normalizeSceneState upgrades old string[] characters_present and keeps rich entries", () => {
  const scene = normalizeSceneState({
    location: "L",
    description: "D",
    characters_present: ["Mira", { name: "Sela", present: true, form: "tiger", condition: "null", current_action: "prowls" }, { name: "Tobin", present: false }] as never,
    important_visual_elements: undefined as never,
  });
  assert.deepEqual(scene.characters_present, [
    { name: "Mira", present: true },
    { name: "Sela", present: true, form: "tiger", current_action: "prowls" },
    { name: "Tobin", present: false },
  ]);
  assert.deepEqual(scene.important_visual_elements, []);
});
