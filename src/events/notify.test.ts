import { test } from "node:test";
import assert from "node:assert/strict";
import { notify, EVENTS_CHANNEL, NOTIFY_PAYLOAD_LIMIT_BYTES, dispatchEventMessage, type EventMessageHandlers } from "./notify.js";

function fakeHandlers(): EventMessageHandlers & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    onSessionState: (campaignId, sessionId) => calls.push(`session.state:${campaignId}:${sessionId}`),
    onCampaignVisualState: (campaignId) => calls.push(`campaign.visual-state:${campaignId}`),
    onSettingsChanged: () => calls.push("settings.changed"),
  };
}

function fakePool() {
  const calls: [string, unknown[] | undefined][] = [];
  const pool = { query: async (sql: string, params?: unknown[]) => { calls.push([sql, params]); return { rows: [] }; } };
  return { pool: pool as never, calls };
}

test("notify() sends pg_notify on the shared channel with v/type/campaignId/sessionId/originPodId only", async () => {
  const { pool, calls } = fakePool();
  await notify(pool, { type: "session.state", campaignId: "c1", sessionId: 42, originPodId: "pod-a" });

  assert.equal(calls.length, 1);
  assert.match(calls[0][0], /pg_notify/);
  const [channel, payload] = calls[0][1] as [string, string];
  assert.equal(channel, EVENTS_CHANNEL);
  assert.deepEqual(JSON.parse(payload), { v: 1, type: "session.state", campaignId: "c1", sessionId: 42, originPodId: "pod-a" });
});

test("notify() throws before querying if the encoded payload would exceed the 8000-byte Postgres NOTIFY limit", async () => {
  const { pool, calls } = fakePool();
  const hugeCampaignId = "c".repeat(NOTIFY_PAYLOAD_LIMIT_BYTES);

  await assert.rejects(
    () => notify(pool, { type: "session.state", campaignId: hugeCampaignId, sessionId: 1, originPodId: "pod-a" }),
    /exceeds 8000 bytes/,
  );
  assert.equal(calls.length, 0, "an oversized payload must never reach pg_notify");
});

test("notify() logs and swallows a query failure rather than throwing into the caller's fire-and-forget emitState()", async () => {
  const pool = { query: async () => { throw new Error("connection reset"); } } as never;
  const originalError = console.error;
  let logged: unknown[] | undefined;
  console.error = (...args: unknown[]) => { logged = args; };
  try {
    await notify(pool, { type: "campaign.visual-state", campaignId: "c1", originPodId: "pod-a" });
  } finally {
    console.error = originalError;
  }
  assert.ok(logged, "a failed pg_notify must be logged, not silently dropped");
});

/**
 * F6/M12 (code review mutate.log): mutation-tested survivor —
 * dropping the self-origin check (`message.originPodId === podId`) left
 * every existing test green; none of them exercised dispatch with a
 * message whose originPodId matches the receiving pod's own id.
 */
test("dispatchEventMessage ignores a message whose originPodId matches this pod's own id, for every message type", () => {
  const handlers = fakeHandlers();
  dispatchEventMessage({ v: 1, type: "session.state", campaignId: "c1", sessionId: 1, originPodId: "pod-a" }, "pod-a", handlers);
  dispatchEventMessage({ v: 1, type: "campaign.visual-state", campaignId: "c1", originPodId: "pod-a" }, "pod-a", handlers);
  dispatchEventMessage({ v: 1, type: "settings.changed", originPodId: "pod-a" }, "pod-a", handlers);
  assert.deepEqual(handlers.calls, [], "a pod must never re-apply its own write from its own NOTIFY");
});

test("dispatchEventMessage routes each message type to its own handler when it originates from a different pod", () => {
  const handlers = fakeHandlers();
  dispatchEventMessage({ v: 1, type: "session.state", campaignId: "c1", sessionId: 42, originPodId: "pod-b" }, "pod-a", handlers);
  dispatchEventMessage({ v: 1, type: "campaign.visual-state", campaignId: "c2", originPodId: "pod-b" }, "pod-a", handlers);
  dispatchEventMessage({ v: 1, type: "settings.changed", originPodId: "pod-b" }, "pod-a", handlers);
  assert.deepEqual(handlers.calls, ["session.state:c1:42", "campaign.visual-state:c2", "settings.changed"]);
});

test("dispatchEventMessage ignores a session.state message missing campaignId or sessionId", () => {
  const handlers = fakeHandlers();
  dispatchEventMessage({ v: 1, type: "session.state", sessionId: 1, originPodId: "pod-b" }, "pod-a", handlers);
  dispatchEventMessage({ v: 1, type: "session.state", campaignId: "c1", originPodId: "pod-b" }, "pod-a", handlers);
  assert.deepEqual(handlers.calls, []);
});
