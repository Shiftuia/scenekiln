import { test } from "node:test";
import assert from "node:assert/strict";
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
if (dom.window.HTMLAudioElement) {
  dom.window.HTMLAudioElement.prototype.play = async () => {};
  dom.window.HTMLAudioElement.prototype.pause = () => {};
}
if (dom.window.HTMLElement) {
  dom.window.HTMLElement.prototype.animate = (() => ({
    cancel: () => {},
    play: () => {},
    pause: () => {},
    finish: () => {},
  })) as unknown as typeof HTMLElement.prototype.animate;
  globalThis.HTMLElement.prototype.animate = dom.window.HTMLElement.prototype.animate;
}

const { render, screen, fireEvent, cleanup, waitFor } = await import("@testing-library/react");
const React = await import("react");
const { RecapPlayer } = await import("./RecapPlayer.js");

const originalFetch = globalThis.fetch;

test("RecapPlayer: when recap is not ready, first click triggers confirmation before request; cancel makes no request", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
    globalThis.fetch = originalFetch;
    dom.window.confirm = undefined as unknown as typeof window.confirm;
  });

  let confirmCalls = 0;
  let confirmMessage = "";
  dom.window.confirm = ((msg?: string) => {
    confirmCalls++;
    confirmMessage = msg || "";
    return false;
  }) as typeof window.confirm;

  let postCount = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.includes("/recap") && method === "GET") {
      return {
        ok: true,
        json: async () => ({ status: "PENDING", imageCount: 7 }),
      } as Response;
    }
    if (url.includes("/recap") && method === "POST") {
      postCount++;
      return { ok: true, json: async () => ({ ok: true, status: "PENDING" }) } as Response;
    }
    return { ok: true, json: async () => ({}) } as Response;
  }) as typeof fetch;

  render(React.createElement(RecapPlayer, {
    campaignId: "camp-1",
    sessionId: "sess-1",
    sessionLabel: "Session 1",
    onClose: () => {},
    paidCallsEnabled: true,
  }));

  const startBtn = await screen.findByRole("button", { name: /generate recap|generate/i });
  assert.equal(startBtn.hasAttribute("disabled"), false);

  fireEvent.click(startBtn);

  assert.equal(confirmCalls, 1, "Must trigger confirmation before request");
  assert.match(confirmMessage, /~7 images/i, "Confirmation must include estimated image count");
  assert.equal(postCount, 0, "Cancel must make no POST request");
});

test("RecapPlayer: confirmation before request; confirm triggers POST request", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
    globalThis.fetch = originalFetch;
    dom.window.confirm = undefined as unknown as typeof window.confirm;
  });

  let confirmCalls = 0;
  dom.window.confirm = (() => {
    confirmCalls++;
    return true;
  }) as typeof window.confirm;

  let postCount = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.includes("/recap") && method === "GET") {
      return {
        ok: true,
        json: async () => ({ status: "PENDING", imageCount: 5, estimatedCostUsd: 0.02 }),
      } as Response;
    }
    if (url.includes("/recap") && method === "POST") {
      postCount++;
      return { ok: true, json: async () => ({ ok: true, status: "GENERATING_SCRIPT" }) } as Response;
    }
    return { ok: true, json: async () => ({}) } as Response;
  }) as typeof fetch;

  render(React.createElement(RecapPlayer, {
    campaignId: "camp-1",
    sessionId: "sess-1",
    sessionLabel: "Session 1",
    onClose: () => {},
    paidCallsEnabled: true,
  }));

  const startBtn = await screen.findByRole("button", { name: /generate recap|generate/i });
  fireEvent.click(startBtn);

  assert.equal(confirmCalls, 1);
  assert.equal(postCount, 1, "Confirming must send POST request to trigger generation");
});

test("RecapPlayer: continues polling when the first manifest after POST is still PENDING", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
    globalThis.fetch = originalFetch;
    dom.window.confirm = undefined as unknown as typeof window.confirm;
  });

  dom.window.confirm = (() => true) as typeof window.confirm;
  let gets = 0;
  let posts = 0;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    if ((init?.method ?? "GET") === "POST") {
      posts++;
      return { ok: true, json: async () => ({ status: "PENDING" }) } as Response;
    }
    gets++;
    const manifest = gets < 3
      ? { status: "PENDING", imageCount: 3 }
      : { status: "READY", slides: [{ imageUrl: "/recap.png", caption: "The end", startMs: 0, durationMs: 1000 }] };
    return { ok: true, json: async () => manifest } as Response;
  }) as typeof fetch;

  render(React.createElement(RecapPlayer, {
    campaignId: "camp-1", sessionId: "sess-1", sessionLabel: "Session 1", onClose: () => {}, paidCallsEnabled: true,
  }));
  fireEvent.click(await screen.findByRole("button", { name: "Generate recap" }));
  await waitFor(() => assert.equal(gets, 2));
  await screen.findByText("The end", {}, { timeout: 4000 });
  assert.equal(posts, 1);
  assert.ok(gets >= 3);
});

test("RecapPlayer: PaidCallsDisabled maps to human sentence and leaves no PaidCallsDisabledError in DOM", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
    globalThis.fetch = originalFetch;
  });

  const rawError = 'PaidCallsDisabledError: Paid provider call blocked: openrouter model "google/gemini-3.5-flash". PAID_CALLS_ENABLED is not set to true — no real spend is possible until it is. Set PAID_CALLS_ENABLED=true (and restart) once you\'ve decided this environment should be allowed to spend real money.';

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/recap")) {
      return {
        ok: true,
        json: async () => ({ status: "FAILED", error: rawError }),
      } as Response;
    }
    return { ok: true, json: async () => ({}) } as Response;
  }) as typeof fetch;

  render(React.createElement(RecapPlayer, {
    campaignId: "camp-1",
    sessionId: "sess-1",
    sessionLabel: "Session 1",
    onClose: () => {},
  }));

  const humanSentence = "Recording and images are switched off on this server. Ask whoever runs it to enable paid calls.";
  await screen.findByText(humanSentence);

  const domText = dom.window.document.body.textContent || "";
  assert.equal(domText.includes("PaidCallsDisabledError"), false, "PaidCallsDisabledError must NOT appear in DOM");
  assert.equal(domText.includes("PAID_CALLS_ENABLED"), false, "PAID_CALLS_ENABLED raw instructions must NOT appear in DOM");
});

test("RecapPlayer: other provider errors show friendly copy and Retry button with raw error in details", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
    globalThis.fetch = originalFetch;
  });

  const rawError = "502 Bad Gateway: upstream LLM rate limit exceeded";

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/recap")) {
      return {
        ok: true,
        json: async () => ({ status: "FAILED", error: rawError }),
      } as Response;
    }
    return { ok: true, json: async () => ({}) } as Response;
  }) as typeof fetch;

  render(React.createElement(RecapPlayer, {
    campaignId: "camp-1",
    sessionId: "sess-1",
    sessionLabel: "Session 1",
    onClose: () => {},
  }));

  await screen.findByText("Couldn't generate the recap, try again later");
  const retryBtn = screen.getByRole("button", { name: /retry/i });
  assert.equal(retryBtn.hasAttribute("disabled"), false);

  const details = dom.window.document.querySelector("details");
  assert.ok(details, "Raw error should be placed in a details element");
  assert.ok(details.textContent?.includes(rawError));
});

test("RecapPlayer: when paid calls are off, Generate button is disabled up front with explanation", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/recap")) {
      return {
        ok: true,
        json: async () => ({ status: "PENDING", imageCount: 5 }),
      } as Response;
    }
    return { ok: true, json: async () => ({}) } as Response;
  }) as typeof fetch;

  render(React.createElement(RecapPlayer, {
    campaignId: "camp-1",
    sessionId: "sess-1",
    sessionLabel: "Session 1",
    onClose: () => {},
    paidCallsEnabled: false,
  }));

  const startBtn = await screen.findByRole("button", { name: /generate recap|generate/i });
  assert.equal(startBtn.hasAttribute("disabled"), true, "Generate button must be disabled when paid calls are off");
  assert.match(startBtn.getAttribute("title") || "", /PAID_CALLS_ENABLED/, "Title must explain PAID_CALLS_ENABLED");
});

test("RecapPlayer: existing recap opens and plays without confirmation", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
    globalThis.fetch = originalFetch;
    dom.window.confirm = undefined as unknown as typeof window.confirm;
  });

  let confirmCalled = false;
  dom.window.confirm = (() => {
    confirmCalled = true;
    return true;
  }) as typeof window.confirm;

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/recap")) {
      return {
        ok: true,
        json: async () => ({
          status: "READY",
          durationMs: 7000,
          slides: [
            {
              imageUrl: "/media/camp-1/sessions/sess-1/images/chunk-001.png",
              caption: "The heroes entered the cave.",
              startMs: 0,
              durationMs: 7000,
              audioUrl: "/media/audio-1.mp3",
            },
          ],
        }),
      } as Response;
    }
    return { ok: true, json: async () => ({}) } as Response;
  }) as typeof fetch;

  render(React.createElement(RecapPlayer, {
    campaignId: "camp-1",
    sessionId: "sess-1",
    sessionLabel: "Session 1",
    onClose: () => {},
    paidCallsEnabled: false, // Even if paid calls are off, existing recap works
  }));

  // Wait for ready state
  await screen.findByRole("button", { name: "Play" });
  assert.equal(confirmCalled, false, "Existing recap must open and play without confirmation");
});
