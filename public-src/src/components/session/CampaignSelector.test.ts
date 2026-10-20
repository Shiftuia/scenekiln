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
const matchMediaStub = () =>
  ({ matches: false, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList;
dom.window.matchMedia = matchMediaStub;
globalThis.matchMedia = matchMediaStub;

const { render, screen, fireEvent, cleanup, act } = await import("@testing-library/react");
const React = await import("react");
const { CampaignSelector } = await import("./CampaignSelector.js");
import type { CampaignSummary } from "../../lib/types.js";

const sampleCampaigns: CampaignSummary[] = [
  { id: "camp-1", name: "Curse of Strahd", characterCount: 4, createdAt: "", updatedAt: "" },
  { id: "camp-2", name: "Tomb of Annihilation", characterCount: 5, createdAt: "", updatedAt: "" },
];

test("CampaignSelector shows empty state prompt when no campaigns exist", (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  render(React.createElement(CampaignSelector, {
    campaigns: [],
    currentCampaignId: null,
    onSelect: () => {},
    onCreate: async () => {},
  }));

  assert.ok(screen.getByText("No campaigns yet — create one"));
  assert.equal(screen.queryByRole("combobox"), null);
});

test("CampaignSelector renders options with character counts and notifies selection change", (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  const selected: string[] = [];
  render(React.createElement(CampaignSelector, {
    campaigns: sampleCampaigns,
    currentCampaignId: "camp-1",
    onSelect: (id) => selected.push(id),
    onCreate: async () => {},
  }));

  const select = screen.getByRole("combobox") as HTMLSelectElement;
  assert.equal(select.value, "camp-1");
  assert.ok(screen.getByText("Curse of Strahd (4 characters)"));
  assert.ok(screen.getByText("Tomb of Annihilation (5 characters)"));

  fireEvent.change(select, { target: { value: "camp-2" } });
  assert.deepEqual(selected, ["camp-2"]);
});

test("CampaignSelector inline creation form trims input, submits, and cancels", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  const created: string[] = [];
  render(React.createElement(CampaignSelector, {
    campaigns: sampleCampaigns,
    currentCampaignId: "camp-1",
    onSelect: () => {},
    onCreate: async (name) => { created.push(name); },
  }));

  fireEvent.click(screen.getByRole("button", { name: /Campaign/ }));
  const input = screen.getByPlaceholderText("Campaign name") as HTMLInputElement;
  assert.ok(input);

  // Submitting empty or whitespace does not invoke onCreate
  fireEvent.change(input, { target: { value: "   " } });
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  assert.equal(created.length, 0);

  // Submitting valid name trims and invokes onCreate
  fireEvent.change(input, { target: { value: "  Spelljammer Odyssey  " } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
  });
  assert.deepEqual(created, ["Spelljammer Odyssey"]);

  // Form closes back to "+ Campaign" button after submit
  assert.equal(screen.queryByPlaceholderText("Campaign name"), null);
});

test("CampaignSelector disables Create button and prevents duplicate calls while submitting", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  let calls = 0;
  let resolveCreate: (() => void) | null = null;
  render(React.createElement(CampaignSelector, {
    campaigns: sampleCampaigns,
    currentCampaignId: "camp-1",
    onSelect: () => {},
    onCreate: () => new Promise<void>((resolve) => {
      calls++;
      resolveCreate = resolve;
    }),
  }));

  fireEvent.click(screen.getByRole("button", { name: /Campaign/ }));
  const input = screen.getByPlaceholderText("Campaign name") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "New World" } });
  const createBtn = screen.getByRole("button", { name: "Create" });

  fireEvent.click(createBtn);
  assert.equal(calls, 1);
  assert.equal(createBtn.hasAttribute("disabled"), true, "Create button must be disabled during submit");

  fireEvent.click(createBtn);
  assert.equal(calls, 1, "Duplicate click must not trigger onCreate again");

  await act(async () => {
    resolveCreate?.();
  });
});


