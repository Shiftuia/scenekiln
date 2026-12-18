import { test } from "node:test";
import assert from "node:assert/strict";
import { buildVisualCardUserPrompt, generateVisualCards, VISUAL_CARD_MODEL, VISUAL_CARD_SYSTEM_PROMPT, type VisionCompletion } from "./visual-cards.js";

const ROSTER = [
  { id: "a", name: "Mira Thornfield", description: "Dwarf. Joker. In the centre of the reference photo." },
  { id: "b", name: "Game Master", description: "Game master. Not in the photo." },
];

test("generateVisualCards sends the vision model, both prompts, and the photo; maps the proposal back by roster id", async () => {
  let seen: Parameters<VisionCompletion>[0] | undefined;
  const vision: VisionCompletion = async (request) => {
    seen = request;
    return JSON.stringify({
      characters: [
        { id: "a", visual: "Dwarf man, braided auburn beard, fur mantle, greatsword.", photoLocation: "in the centre", anchor: "the stocky dwarf man" },
        { id: "b", visual: "Not depicted; no fixed appearance.", photoLocation: "", anchor: "the game master" },
      ],
    });
  };

  const cards = await generateVisualCards(vision, { roster: ROSTER, photo: { path: "/tmp/photo.png", mimeType: "image/png" } });

  assert.equal(seen?.model, VISUAL_CARD_MODEL);
  assert.equal(seen?.model, "google/gemini-3.5-flash");
  assert.equal(seen?.system, VISUAL_CARD_SYSTEM_PROMPT);
  assert.deepEqual(seen?.image, { path: "/tmp/photo.png", mimeType: "image/png" });
  assert.equal(seen?.user, buildVisualCardUserPrompt(ROSTER, true));
  assert.match(seen?.user ?? "", /The attached image is the party reference photo\./);
  assert.match(seen?.user ?? "", /- id: a\n {2}name: Mira Thornfield\n {2}description: Dwarf/);
  // Prompt guidance the task requires: visual only, English, no player names, mark absentees, forbid props/scene leakage.
  assert.match(VISUAL_CARD_SYSTEM_PROMPT, /ENGLISH/);
  assert.match(VISUAL_CARD_SYSTEM_PROMPT, /no personality/);
  assert.match(VISUAL_CARD_SYSTEM_PROMPT, /Never mention real player names/);
  assert.match(VISUAL_CARD_SYSTEM_PROMPT, /description wins over the photo for every\s+conflicting detail/);
  assert.match(VISUAL_CARD_SYSTEM_PROMPT, /PURELY\nIDENTIFYING AND LOCATIONAL/);
  assert.match(VISUAL_CARD_SYSTEM_PROMPT, /Do NOT include: actions or verbs of activity, held props,\nfurniture, background or setting details, lighting, or mood/);
  assert.match(VISUAL_CARD_SYSTEM_PROMPT, /Leave photoLocation as an empty string/);

  assert.deepEqual(cards, [
    { characterId: "a", name: "Mira Thornfield", visual: "Dwarf man, braided auburn beard, fur mantle, greatsword.", photoLocation: "in the centre", anchor: "the stocky dwarf man" },
    { characterId: "b", name: "Game Master", visual: "Not depicted; no fixed appearance.", photoLocation: "", anchor: "the game master" },
  ]);
});

test("without a photo the user prompt says so and every location hint is forced to empty; skipped characters get an empty card", async () => {
  const vision: VisionCompletion = async () => '```json\n{"characters":[{"id":"a","visual":"Dwarf man.","photoLocation":"in the centre","anchor":"the dwarf man"}]}\n```';
  const cards = await generateVisualCards(vision, { roster: ROSTER });
  assert.deepEqual(cards, [
    { characterId: "a", name: "Mira Thornfield", visual: "Dwarf man.", photoLocation: "", anchor: "the dwarf man" },
    { characterId: "b", name: "Game Master", visual: "", photoLocation: "", anchor: "" },
  ]);
  assert.match(buildVisualCardUserPrompt(ROSTER, false), /NO reference photo/);
});

test("empty roster short-circuits without calling the model", async () => {
  const vision: VisionCompletion = async () => { throw new Error("should not be called"); };
  assert.deepEqual(await generateVisualCards(vision, { roster: [] }), []);
});

test("generateVisualCards forwards onUsage to the vision call for generation_costs logging", async () => {
  let usage: { model: string; costUsd: number | null } | undefined;
  const vision: VisionCompletion = async (request) => {
    request.onUsage?.({ model: VISUAL_CARD_MODEL, costUsd: 0.002 });
    return JSON.stringify({ characters: [{ id: "a", visual: "Dwarf man.", photoLocation: "" }] });
  };
  await generateVisualCards(vision, {
    roster: ROSTER,
    onUsage: (info) => { usage = info; },
  });
  assert.deepEqual(usage, { model: VISUAL_CARD_MODEL, costUsd: 0.002 });
});
