import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
globalThis.window = dom.window as unknown as Window & typeof globalThis;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Node = dom.window.Node;
globalThis.Element = dom.window.Element;
const raf = (cb: FrameRequestCallback) => dom.window.setTimeout(() => cb(Date.now()), 0) as unknown as number;
const caf = (id: number) => dom.window.clearTimeout(id);
globalThis.requestAnimationFrame = raf;
dom.window.requestAnimationFrame = raf;
globalThis.cancelAnimationFrame = caf;
dom.window.cancelAnimationFrame = caf;

const { render, screen, fireEvent, cleanup, waitFor, act } = await import("@testing-library/react");
const React = await import("react");
const { AppearanceRosterCard } = await import("./AppearanceRosterCard.js");
import type { Campaign } from "../../lib/types.js";

const sampleCampaign: Campaign = {
  id: "campaign-1",
  name: "Underdark Campaign",
  language: "en",
  createdAt: "2026-09-01T00:00:00.000Z",
  updatedAt: "2026-09-01T00:00:00.000Z",
  characters: [
    {
      id: "char-1",
      name: "Drizzt",
      playerName: "Zak",
      description: "Drow ranger with scimitars",
      anchor: "slender drow with twin blades",
      activeReferenceImageId: undefined,
    },
    {
      id: "char-2",
      name: "Bruenor",
      playerName: "Bob",
      description: "Dwarf warrior with battleaxe",
      anchor: "stout red-bearded dwarf in plate",
      activeReferenceImageId: undefined,
    },
  ],
};

test("AppearanceRosterCard switches tabs and tracks unsaved changes per character tab", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/references")) {
      return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;

  render(React.createElement(AppearanceRosterCard, {
    campaignId: "campaign-1",
    campaign: sampleCampaign,
    onUpdated: () => {},
    paidCallsEnabled: true,
  }));

  // Both character tabs exist
  const drizztTab = screen.getByRole("tab", { name: /Drizzt/ });
  const bruenorTab = screen.getByRole("tab", { name: /Bruenor/ });
  assert.ok(drizztTab);
  assert.ok(bruenorTab);

  // Initially Drizzt is selected and no unsaved badges exist
  assert.equal(drizztTab.getAttribute("aria-selected"), "true");
  assert.equal(screen.queryByText("unsaved"), null);

  // Edit Drizzt description to make it dirty
  const descTextarea = dom.window.document.querySelector("textarea") as HTMLTextAreaElement;
  fireEvent.change(descTextarea, { target: { value: "Drow ranger fighting for peace" } });

  // Unsaved badge appears on Drizzt's tab
  await waitFor(() => {
    assert.ok(screen.getByText("unsaved"));
  });

  // Switch to Bruenor tab
  fireEvent.click(bruenorTab);
  assert.equal(bruenorTab.getAttribute("aria-selected"), "true");

  // Drizzt's tab still retains the unsaved badge
  assert.ok(screen.getByText("unsaved"));
});

test("CharacterEditor validates required name and description on save", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/references")) {
      return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;

  render(React.createElement(AppearanceRosterCard, {
    campaignId: "campaign-1",
    campaign: sampleCampaign,
    onUpdated: () => {},
    paidCallsEnabled: true,
  }));

  // Clear description
  const descTextarea = dom.window.document.querySelector("textarea") as HTMLTextAreaElement;
  fireEvent.change(descTextarea, { target: { value: "   " } });

  const saveBtn = screen.getByRole("button", { name: "Save Drizzt" });
  await act(async () => {
    fireEvent.click(saveBtn);
  });

  await waitFor(() => {
    assert.ok(screen.getByText("Name and description are required to save."));
  });
});
