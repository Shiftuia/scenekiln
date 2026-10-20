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
const { ModelSettingsCard } = await import("./ModelSettingsCard.js");
import type { GlobalSettings } from "../../lib/types.js";

const baseSettings: GlobalSettings = {
  analystModel: "anthropic/claude-3-haiku",
  openrouterModel: "anthropic/claude-3-haiku",
  promptWriterModel: "openai/gpt-4o-mini",
  storyModel: "google/gemini-3.1-flash-lite",
  transcriptionModel: "groq/whisper-large-v3",
  imageModel: "seedream-5-0-lite",
  audioChunkDurationSeconds: 600,
  maxMinutesWithoutImage: 25,
  minChunkSeconds: 8,
  previousTranscriptTailEnabled: false,
  previousTranscriptTailChars: 1500,
  paidCallsEnabled: true,
  deploymentMode: "self-host",
  testMode: false,
};

test("ModelSettingsCard saves form modifications and displays success status", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  const savedPatches: Partial<GlobalSettings>[] = [];
  render(React.createElement(ModelSettingsCard, {
    settings: baseSettings,
    onSave: async (patch) => {
      savedPatches.push(patch);
    },
  }));

  const analystInput = screen.getByDisplayValue("anthropic/claude-3-haiku");
  fireEvent.change(analystInput, { target: { value: "anthropic/claude-3.5-sonnet" } });

  const saveBtn = screen.getByRole("button", { name: "Save settings" });
  await act(async () => {
    fireEvent.click(saveBtn);
  });

  await waitFor(() => {
    assert.ok(screen.getByText("Saved."));
  });

  assert.equal(savedPatches.length, 1);
  assert.equal(savedPatches[0].analystModel, "anthropic/claude-3.5-sonnet");
});

test("ModelSettingsCard surfaces error status when save fails", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  render(React.createElement(ModelSettingsCard, {
    settings: baseSettings,
    onSave: async () => {
      throw new Error("Invalid model identifier");
    },
  }));

  const saveBtn = screen.getByRole("button", { name: "Save settings" });
  await act(async () => {
    fireEvent.click(saveBtn);
  });

  await waitFor(() => {
    assert.ok(screen.getByText("Error: Invalid model identifier"));
  });
});
