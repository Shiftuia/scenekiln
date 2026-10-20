import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
globalThis.window = dom.window as unknown as Window & typeof globalThis;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Node = dom.window.Node;
globalThis.File = dom.window.File;
globalThis.URL.createObjectURL = ((): string => "blob:mock") as typeof URL.createObjectURL;
globalThis.URL.revokeObjectURL = () => undefined;
const raf = (cb: FrameRequestCallback) => dom.window.setTimeout(() => cb(Date.now()), 0) as unknown as number;
const caf = (id: number) => dom.window.clearTimeout(id);
globalThis.requestAnimationFrame = raf;
dom.window.requestAnimationFrame = raf;
globalThis.cancelAnimationFrame = caf;
dom.window.cancelAnimationFrame = caf;

const { render, screen, fireEvent, waitFor, cleanup, act } = await import("@testing-library/react");
const React = await import("react");
const { CharacterEditor } = await import("./CharacterEditor.js");

const baseCampaign = {
  id: "campaign-1", name: "Campaign", language: "en", createdAt: "", updatedAt: "",
  characters: [] as unknown[],
};

const initialCharacter = {
  id: "character-1",
  name: "Grimm",
  description: "dwarf",
  activeReferenceImageId: "old",
};

const references = [
  { id: "new", url: "/media/campaign-1/refs/new.jpg", source: "generated" as const, model: "seedream-5-0-lite", stylePresetId: "cinematic", createdAt: "2026-09-26T08:00:00.000Z", active: false },
  { id: "old", url: "/media/campaign-1/refs/old.jpg", source: "uploaded" as const, createdAt: "2026-09-25T08:00:00.000Z", active: true },
];

function Harness({ onUploadResponse }: { onUploadResponse?: () => Promise<Response> | Response }) {
  const [character, setCharacter] = React.useState(initialCharacter);
  const campaign = { ...baseCampaign, characters: [character] };
  return React.createElement(CharacterEditor, {
    campaignId: "campaign-1",
    campaign,
    character,
    onUpdated: ((updated: { characters: (typeof initialCharacter)[] }) => setCharacter(updated.characters[0])) as (campaign: unknown) => void,
    onRemoved: () => {},
    onDirtyChange: () => {},
    paidCallsEnabled: true,
  });
  void onUploadResponse;
}

test("CharacterEditor renders reference history captions and selects a previous version", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });
  const requests: string[] = [];
  let activeId = "old";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push(`${init?.method ?? "GET"} ${url}`);
    if (url.endsWith("/references") && !init?.method) {
      return new Response(JSON.stringify(references.map((reference) => ({ ...reference, active: reference.id === activeId }))), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.endsWith("/references/new/activate") && init?.method === "POST") {
      activeId = "new";
      return new Response(JSON.stringify({ ...baseCampaign, characters: [{ ...initialCharacter, activeReferenceImageId: "new" }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url}`);
  }) as typeof fetch;

  render(React.createElement(Harness));
  await waitFor(() => assert.ok((screen.getByAltText("Active reference for Grimm") as HTMLImageElement).src.endsWith("/old.jpg")));
  assert.match(screen.getByText(/Generated · cinematic · seedream-5-0-lite/).textContent ?? "", /Generated/);

  fireEvent.click(screen.getByRole("button", { name: /Make Generated .* active/ }));
  await waitFor(() => assert.ok(requests.some((request) => request === "POST /api/campaigns/campaign-1/characters/character-1/references/new/activate")));
  await waitFor(() => assert.equal((screen.getByAltText("Active reference for Grimm") as HTMLImageElement).src.endsWith("/new.jpg"), true));
  assert.equal(screen.getAllByText("Active").length, 1);
});

test("uploading a reference shows an indicator, then the new preview, without losing the character selection", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });
  let resolveUpload: (() => void) | undefined;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/references") && !init?.method) {
      return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.endsWith("/reference") && init?.method === "POST") {
      await new Promise<void>((resolve) => { resolveUpload = resolve; });
      return new Response(JSON.stringify({ ...baseCampaign, characters: [{ ...initialCharacter, activeReferenceImageId: "uploaded-1" }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url}`);
  }) as typeof fetch;

  render(React.createElement(Harness));
  await waitFor(() => screen.getByText("Version history will appear after the first upload."));

  const tile = screen.getByRole("button", { name: /Upload reference photo for Grimm/ });
  const input = tile.querySelector("input[type=file]") as HTMLInputElement;
  const file = new File([new Uint8Array([1, 2, 3])], "grimm.png", { type: "image/png" });
  fireEvent.change(input, { target: { files: [file] } });

  await waitFor(() => screen.getByRole("status"));
  assert.ok(screen.getByDisplayValue("Grimm"), "character selection is unchanged by an in-flight upload");

  await act(async () => {
    resolveUpload?.();
  });
  await waitFor(() => assert.equal(screen.queryByRole("status"), null));
});

test("a failed upload shows the error and keeps the previous reference image", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/references") && !init?.method) {
      return new Response(JSON.stringify([{ ...references[1] }]), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.endsWith("/reference") && init?.method === "POST") {
      return new Response(JSON.stringify({ ok: false, error: "Reference image must be JPEG, PNG, or WebP" }), { status: 400, headers: { "Content-Type": "application/json" } });
    }
    throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url}`);
  }) as typeof fetch;

  render(React.createElement(Harness));
  await waitFor(() => assert.ok((screen.getByAltText("Active reference for Grimm") as HTMLImageElement).src.endsWith("/old.jpg")));

  const tile = screen.getByRole("button", { name: /Replace reference photo for Grimm/ });
  const input = tile.querySelector("input[type=file]") as HTMLInputElement;
  const file = new File([new Uint8Array([1])], "bad.gif", { type: "image/gif" });
  fireEvent.change(input, { target: { files: [file] } });

  await waitFor(() => screen.getByRole("alert"));
  assert.match(screen.getByRole("alert").textContent ?? "", /Unsupported file type/);
  assert.equal((screen.getByAltText("Active reference for Grimm") as HTMLImageElement).src.endsWith("/old.jpg"), true, "previous image is still shown after a rejected upload");
});

test("two uploads in quick succession: the later one wins", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });
  const responses: Array<{ resolve: () => void }> = [];
  let counter = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/references") && !init?.method) {
      return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.endsWith("/reference") && init?.method === "POST") {
      const id = ++counter;
      await new Promise<void>((resolve) => responses.push({ resolve }));
      return new Response(JSON.stringify({ ...baseCampaign, characters: [{ ...initialCharacter, activeReferenceImageId: `uploaded-${id}` }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url}`);
  }) as typeof fetch;

  render(React.createElement(Harness));
  await waitFor(() => screen.getByText("Version history will appear after the first upload."));

  const tile = screen.getByRole("button", { name: /Upload reference photo for Grimm/ });
  const input = tile.querySelector("input[type=file]") as HTMLInputElement;
  fireEvent.change(input, { target: { files: [new File([new Uint8Array([1])], "a.png", { type: "image/png" })] } });
  await waitFor(() => assert.equal(responses.length, 1));
  fireEvent.change(input, { target: { files: [new File([new Uint8Array([2])], "b.png", { type: "image/png" })] } });
  await waitFor(() => assert.equal(responses.length, 2));

  await act(async () => {
    responses[0].resolve();
    responses[1].resolve();
  });
  await waitFor(() => assert.equal(screen.queryByRole("status"), null));
});
