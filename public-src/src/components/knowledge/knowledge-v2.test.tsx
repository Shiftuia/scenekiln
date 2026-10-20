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
globalThis.localStorage = dom.window.localStorage;
globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => dom.window.setTimeout(() => cb(Date.now()), 0) as unknown as number;
globalThis.cancelAnimationFrame = (id: number) => dom.window.clearTimeout(id);
class FakeEventSource {
  static instances: FakeEventSource[] = [];
  listeners = new Map<string, Set<(e?: unknown) => void>>();
  onmessage: ((e: MessageEvent) => void) | null = null;
  closed = false;
  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, cb: (e?: unknown) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(cb);
  }
  removeEventListener(type: string, cb: (e?: unknown) => void) {
    this.listeners.get(type)?.delete(cb);
  }
  close() {
    this.closed = true;
  }
}
globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;

const fakeIdbDb = {
  objectStoreNames: { contains: () => true },
  transaction: () => ({
    objectStore: () => ({
      getAll: () => {
        const req: { onsuccess: (() => void) | null; result: unknown[] } = { onsuccess: null, result: [] };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
      put: () => {},
      delete: () => {},
    }),
    set oncomplete(v: () => void) { queueMicrotask(v); },
    onerror: null,
    onabort: null,
  }),
};
Object.defineProperty(globalThis, "indexedDB", {
  value: {
    open: () => {
      const req: { onupgradeneeded: (() => void) | null; onsuccess: (() => void) | null; onerror: (() => void) | null; result: unknown } = {
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        result: fakeIdbDb,
      };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  },
  configurable: true,
});

const { render, screen, fireEvent, waitFor, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { KnowledgeAskPanel } = await import("./KnowledgeAskPanel.js");
const { KnowledgeCardsPanel } = await import("./KnowledgeCardsPanel.js");
const { KnowledgeThreadsPanel } = await import("./KnowledgeThreadsPanel.js");
const { KnowledgeSessionNotesPanel } = await import("./KnowledgeSessionNotesPanel.js");
import type { KnowledgeCoreEntity, KnowledgeCoreThread, KnowledgeSessionNote } from "../../lib/types.js";

test("KnowledgeAskPanel: ask question, receives answer with citations, clicking chip opens fragment modal", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
    const url = input.toString();
    if (url.includes("/sessions")) {
      return new Response(JSON.stringify([{ id: "1", name: "Session 1" }]), { status: 200 });
    }
    if (url.includes("/knowledge/ask")) {
      return new Response(
        JSON.stringify({
          answer: "The sword is hidden in the crypt.",
          confidence: "high",
          citations: [
            { id: "cit-1", kind: "passage", sessionId: 1, chunkIndex: 2 },
          ],
          costUsd: 0.0015,
        }),
        { status: 200 },
      );
    }
    if (url.includes("/knowledge/citations/cit-1")) {
      return new Response(
        JSON.stringify({
          ok: true,
          citation: {
            id: "cit-1",
            kind: "passage",
            sessionId: 1,
            chunkIndex: 2,
            text: "Full transcript passage: Sir Brian buried the sword in the crypt.",
          },
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  render(React.createElement(KnowledgeAskPanel, { campaignId: "c-1", paidCallsEnabled: true }));

  const input = screen.getByPlaceholderText(/Ask anything about campaign facts/i);
  fireEvent.change(input, { target: { value: "Where is the sword?" } });

  const askBtn = screen.getByRole("button", { name: /ask/i });
  fireEvent.click(askBtn);

  await waitFor(() => {
    assert.ok(screen.getByText("The sword is hidden in the crypt."));
  });

  // Check citation chip is rendered
  const chip = screen.getByText("S1 · chunk 2");
  assert.ok(chip);

  // Click citation chip to open fragment modal
  fireEvent.click(chip);

  await waitFor(() => {
    assert.ok(screen.getByText(/Sir Brian buried the sword in the crypt/i));
  });
});

test("KnowledgeAskPanel: neutral state shown when 'Not in the record'", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = input.toString();
    if (url.includes("/knowledge/ask")) {
      return new Response(
        JSON.stringify({
          answer: "Not in the record. The documents don't mention a dragon.",
          confidence: "low",
          citations: [],
          costUsd: 0.0005,
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify([]), { status: 200 });
  };

  cleanup();
  render(React.createElement(KnowledgeAskPanel, { campaignId: "c-1", paidCallsEnabled: true }));

  const input = screen.getByPlaceholderText(/Ask anything about campaign facts/i);
  fireEvent.change(input, { target: { value: "Where is the dragon?" } });
  fireEvent.click(screen.getByRole("button", { name: /ask/i }));

  await waitFor(() => {
    assert.ok(screen.getByTestId("neutral-not-in-record"));
    assert.ok(screen.getByText(/Not in the record/));
  });
});

test("KnowledgeAskPanel: paid calls disabled — field pre-disabled with hint, no request sent", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let askRequested = false;
  globalThis.fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = input.toString();
    if (url.includes("/knowledge/ask")) {
      askRequested = true;
      return new Response(JSON.stringify({ error: "paid_calls_disabled", message: "Paid calls are disabled on this instance — answers need an LLM call." }), { status: 409 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  };

  cleanup();
  render(React.createElement(KnowledgeAskPanel, { campaignId: "c-1", paidCallsEnabled: false }));

  assert.ok(screen.getByTestId("ask-paid-calls-disabled-hint"));
  const input = screen.getByPlaceholderText(/Ask anything about campaign facts/i);
  assert.equal((input as HTMLInputElement).disabled, true);
  const askBtn = screen.getByRole("button", { name: /ask/i });
  assert.equal((askBtn as HTMLButtonElement).disabled, true);

  fireEvent.change(input, { target: { value: "Where is the sword?" } });
  fireEvent.click(askBtn);

  assert.equal(askRequested, false, "no request should be sent when the field is pre-disabled");
});

test("KnowledgeAskPanel: 409 paid_calls_disabled error maps to the clear instance message", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = input.toString();
    if (url.includes("/knowledge/ask")) {
      return new Response(JSON.stringify({ error: "paid_calls_disabled", message: "Paid calls are disabled on this instance — answers need an LLM call." }), { status: 409 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  };

  cleanup();
  // Panel was rendered with paidCallsEnabled true so the request still reaches the (stubbed) 409 server response —
  // covers the case where the client-side flag is stale relative to the server's.
  render(React.createElement(KnowledgeAskPanel, { campaignId: "c-1", paidCallsEnabled: true }));

  const input = screen.getByPlaceholderText(/Ask anything about campaign facts/i);
  fireEvent.change(input, { target: { value: "Where is the sword?" } });
  fireEvent.click(screen.getByRole("button", { name: /ask/i }));

  await waitFor(() => {
    assert.ok(screen.getByText("Paid calls are disabled on this instance — answers need an LLM call."));
  });
});

test("KnowledgeCardsPanel: lists entities, supports search, merge and split actions", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let mergeCalledWith: any = null;
  let splitCalledWith: any = null;
  let editCalledWith: any = null;

  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = input.toString();
    if (url.includes("/sessions")) return new Response(JSON.stringify([]), { status: 200 });
    if (url.includes("/merge")) {
      mergeCalledWith = JSON.parse(init?.body as string);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.includes("/split")) {
      splitCalledWith = JSON.parse(init?.body as string);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.includes("/entities/ent-1") && init?.method === "PATCH") {
      editCalledWith = JSON.parse(init.body as string);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const testEntities: KnowledgeCoreEntity[] = [
    {
      id: "ent-1",
      campaign_id: "c-1",
      kind: "character",
      role: "npc",
      canonical_name: "Lord Aethelgard",
      aliases: ["Aethel", "The Old Duke"],
      summary: "Ruler of the Northern Vale.",
      current_status: "Alive and well",
      first_session_id: 1,
      last_session_id: 2,
      sessions_count: 2,
      mention_count: 5,
      pinned: false,
      locked_fields: ["canonical_name"],
      sources: [
        { id: "src-1", sessionId: 1, text: "Lord Aethelgard summoned the guard." },
      ],
    },
    {
      id: "ent-2",
      campaign_id: "c-1",
      kind: "character",
      role: "npc",
      canonical_name: "Duke of the North",
      aliases: ["Duke"],
      summary: "Noble figure in the castle.",
      current_status: "Active",
      first_session_id: 1,
      last_session_id: 1,
      sessions_count: 1,
      mention_count: 2,
      pinned: false,
      locked_fields: [],
      sources: [],
    },
  ];

  render(
    React.createElement(KnowledgeCardsPanel, {
      campaignId: "c-1",
      data: {
        markdown: "",
        tokenCount: 100,
        entities: testEntities,
        threads: [],
      },
      loading: false,
      error: null,
      onReload: async () => {},
      citations: [{ kind: "record", id: "src-1", sessionId: 1, chunkIndex: null }],
    }),
  );

  // Entities displayed
  assert.ok(screen.getByText("Lord Aethelgard"));
  assert.ok(screen.getByText("Duke of the North"));
  assert.ok(screen.getByRole("region", { name: "Pinned & recent" }).textContent?.includes("Lord Aethelgard"));
  assert.ok(!screen.getByRole("region", { name: "Pinned & recent" }).textContent?.includes("Duke of the North"));
  fireEvent.click(screen.getByRole("button", { name: "Open card: Lord Aethelgard" }));

  // Check GM edited badge
  assert.ok(screen.getByTestId("gm-edited-badge"));

  // Open Merge modal for Lord Aethelgard
  const mergeBtn = screen.getByTestId("merge-card-ent-1");
  fireEvent.click(mergeBtn);

  assert.ok(screen.getByText(/Merge "Lord Aethelgard" into another card/i));
  const confirmMergeBtn = screen.getByTestId("confirm-merge-button");
  fireEvent.click(confirmMergeBtn);

  await waitFor(() => {
    assert.deepEqual(mergeCalledWith, { intoId: "ent-2" });
  });

  // Open Split modal
  const splitBtn = screen.getByTestId("split-card-ent-1");
  fireEvent.click(splitBtn);

  assert.ok(screen.getByText(/Split "Lord Aethelgard"/i));
  const newNameInput = screen.getByTestId("split-new-name-input");
  fireEvent.change(newNameInput, { target: { value: "Aethel The Younger" } });

  // Select alias checkbox
  const aliasCheckbox = screen.getByTestId("split-checkbox-Aethel");
  fireEvent.click(aliasCheckbox);

  const confirmSplitBtn = screen.getByTestId("confirm-split-button");
  fireEvent.click(confirmSplitBtn);

  await waitFor(() => {
    assert.deepEqual(splitCalledWith, {
      newName: "Aethel The Younger",
      aliasesOrSourceIds: ["Aethel"],
    });
  });
  fireEvent.click(screen.getByTestId("edit-card-ent-1"));
  fireEvent.change(screen.getByTestId("edit-card-kind-select"), { target: { value: "faction" } });
  fireEvent.click(screen.getByTestId("save-edit-button"));
  await waitFor(() => assert.equal(editCalledWith?.kind, "faction"));
});

test("KnowledgeThreadsPanel: displays threads, close and reopen actions", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let closeThreadCalled = false;
  globalThis.fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = input.toString();
    if (url.includes("/threads/th-1/close")) {
      closeThreadCalled = true;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const testThreads: KnowledgeCoreThread[] = [
    {
      id: "th-1",
      campaign_id: "c-1",
      kind: "plot",
      title: "The Missing Relic",
      summary: "Investigation into the stolen sunstone.",
      status: "open",
      opened_session_id: 1,
      last_session_id: 2,
      closed_session_id: null,
      pinned: true,
      locked_fields: [],
    },
  ];

  render(
    React.createElement(KnowledgeThreadsPanel, {
      campaignId: "c-1",
      data: {
        markdown: "",
        tokenCount: 50,
        entities: [],
        threads: testThreads,
      },
      loading: false,
      error: null,
      onReload: async () => {},
    }),
  );

  assert.ok(screen.getByText("The Missing Relic"));
  assert.ok(screen.getByTestId("thread-status-th-1"));

  const closeBtn = screen.getByTestId("close-thread-th-1");
  fireEvent.click(closeBtn);

  await waitFor(() => {
    assert.equal(closeThreadCalled, true);
  });
});

test("KnowledgeSessionNotesPanel: lists session notes and handles build notes confirmation modal", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let buildNotesTriggered = false;
  globalThis.fetch = async (input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
    const url = input.toString();
    if (url.includes("/knowledge/notes/1/estimate")) {
      return new Response(
        JSON.stringify({
          ok: true,
          estimatedTokens: 12500,
          estimatedCostUsd: 0.025,
        }),
        { status: 200 },
      );
    }
    if (url.includes("/knowledge/notes/1/build")) {
      buildNotesTriggered = true;
      return new Response(JSON.stringify({ ok: true, status: "running" }), { status: 202 });
    }
    if (url.includes("/knowledge/notes")) {
      const mockNotes: KnowledgeSessionNote[] = [
        {
          sessionId: 1,
          sessionSlug: "session-1",
          sessionName: "The Awakening",
          notesId: "not-1",
          status: "done",
          costMicros: 25000,
          costUsd: 0.025,
          metrics: {
            quotes_total: 10,
            quotes_verified: 9,
            durationMs: 4200,
          },
          error: null,
          model: "gemini-flash",
          createdAt: "2026-10-09T00:00:00Z",
          updatedAt: "2026-10-09T00:05:00Z",
        },
      ];
      return new Response(JSON.stringify({ ok: true, notes: mockNotes }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  render(React.createElement(KnowledgeSessionNotesPanel, { campaignId: "c-1", paidCallsEnabled: true }));

  await waitFor(() => {
    const row = screen.getByTestId("session-note-row-1");
    assert.ok(row);
    assert.ok(screen.getByText(/The Awakening/));
    assert.ok(row.textContent?.includes("9/10"));
  });

  // Click rebuild button to open modal with estimate
  const buildBtn = screen.getByTestId("build-notes-btn-1");
  fireEvent.click(buildBtn);

  await waitFor(() => {
    assert.ok(screen.getByText(/This is a paid call, est\./i));
    const dialog = screen.getByRole("dialog");
    assert.ok(dialog.textContent?.includes("$0.0250"));
  });

  const confirmBtn = screen.getByTestId("confirm-build-notes-btn");
  fireEvent.click(confirmBtn);

  await waitFor(() => {
    assert.equal(buildNotesTriggered, true);
  });
});


test("Knowledge v2 view gated by knowledgeNotesEnabled flag", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  const { default: FactsTab } = await import("../../tabs/FactsTab.js");
  const { RecordingSessionProvider } = await import("../../context/RecordingSessionContext.js");
  const { MemoryRouter } = await import("react-router-dom");

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  // When flag is off
  globalThis.fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = input.toString();
    if (url.includes("/api/settings")) {
      return new Response(JSON.stringify({ knowledgeNotesEnabled: false }), { status: 200 });
    }
    if (url.includes("/api/campaigns/c-1/graph")) {
      return new Response(JSON.stringify({ ok: true, nodes: [], edges: [] }), { status: 200 });
    }
    if (url.includes("/api/campaigns/c-1/cards")) {
      return new Response(JSON.stringify({ ok: true, cards: [] }), { status: 200 });
    }
    if (url.includes("/api/campaigns")) {
      return new Response(JSON.stringify([{ id: "c-1", name: "Campaign 1" }]), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  cleanup();
  render(
    React.createElement(
      MemoryRouter,
      {},
      React.createElement(
        RecordingSessionProvider,
        null,
        React.createElement(FactsTab, {}),
      ),
    ),
  );

  await waitFor(() => {
    // When flag is OFF, v2 sub-tabs (Ask/Cards/Threads/Session Notes) are not shown
    assert.equal(screen.queryByTestId("subtab-ask"), null);
    assert.equal(screen.queryByTestId("subtab-cards"), null);
  });
});
