import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
globalThis.window = dom.window as unknown as Window & typeof globalThis;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Node = dom.window.Node;

const { render, screen, waitFor, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { ChunkDetail } = await import("./ChunkDetail.js");

/**
 * §3: defaultedFieldCount/defaultedFields ride the story
 * stage's own output (already saved to stage_results), so the GET
 * /chunks/:id payload already carries them on analysis.story — this proves
 * the chunk-detail view actually surfaces that line, not just that the data
 * exists server-side.
 */
test("ChunkDetail shows which fields were filled automatically when the story stage had to default some", async (t) => {
  t.after(() => { cleanup(); dom.window.document.body.innerHTML = ""; });
  globalThis.fetch = (async () => new Response(JSON.stringify({
    id: "chunk-003",
    status: "DONE",
    transcript: "They enter the cave.",
    analysis: {
      summary: "They enter the cave.",
      current_scene: { location: "Cave", description: "", characters_present: [] },
      generate_image: false,
      reason: "no new moment",
      image_prompt: "",
      story: { defaultedFieldCount: 2, defaultedFields: ["events.0.kind", "(truncated response)"], truncated: true },
    },
  }), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;

  render(React.createElement(ChunkDetail, { campaignId: "campaign-1", chunkId: "chunk-003" }));
  await waitFor(() => assert.match(screen.getByText(/Some fields were filled automatically/).textContent ?? "", /events\.0\.kind, \(truncated response\)/));
  assert.match(screen.getByText(/Some fields were filled automatically/).textContent ?? "", /cut off by the token limit/);
});

test("ChunkDetail says nothing extra when nothing had to be defaulted", async (t) => {
  t.after(() => { cleanup(); dom.window.document.body.innerHTML = ""; });
  globalThis.fetch = (async () => new Response(JSON.stringify({
    id: "chunk-004",
    status: "DONE",
    transcript: "A quiet moment.",
    analysis: {
      summary: "A quiet moment.",
      current_scene: { location: "Camp", description: "", characters_present: [] },
      generate_image: false,
      reason: "no new moment",
      image_prompt: "",
      story: { speakers: [], events: [], new_entities: [], meta_ignored: false },
    },
  }), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;

  render(React.createElement(ChunkDetail, { campaignId: "campaign-1", chunkId: "chunk-004" }));
  await waitFor(() => assert.match(screen.getByText(/Summary:/).textContent ?? "", /A quiet moment/));
  assert.equal(screen.queryByText(/Some fields were filled automatically/), null);
});
