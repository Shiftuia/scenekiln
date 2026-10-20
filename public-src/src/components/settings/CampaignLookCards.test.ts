import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
globalThis.window = dom.window as unknown as Window & typeof globalThis;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Node = dom.window.Node;
const matchMediaStub = () =>
  ({ matches: false, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList;
dom.window.matchMedia = matchMediaStub;
globalThis.matchMedia = matchMediaStub;

const { render, screen, fireEvent, waitFor, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { CampaignLookCard } = await import("./CampaignLookCards.js");

const campaign = {
  id: "campaign-1",
  name: "Campaign",
  createdAt: "2026-09-26T00:00:00.000Z",
  updatedAt: "2026-09-26T00:00:00.000Z",
  language: "ru",
  characters: [],
  stylePresetId: "cinematic",
};

test("CampaignLookCard defaults Blood in scenes on and persists a toggle change", async () => {
  const writes: Record<string, unknown>[] = [];
  let updated = 0;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "PUT") {
      writes.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ ...campaign, ...writes.at(-1) }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify([{ id: "cinematic", label: "Cinematic", description: "" }]), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  render(React.createElement(CampaignLookCard, { campaignId: campaign.id, campaign, onUpdated: () => { updated++; } }));
  const toggle = screen.getByRole("checkbox", { name: "Blood in scenes" }) as HTMLInputElement;
  assert.equal(toggle.checked, true, "an absent legacy field renders as enabled");
  assert.match(screen.getByText(/Blood on weapons and armor/).textContent ?? "", /No dismemberment or gore/);

  fireEvent.click(toggle);
  await waitFor(() => assert.deepEqual(writes, [{ allowBlood: false }]));
  assert.equal(toggle.checked, false);
  assert.equal(updated, 1);
  cleanup();
});
