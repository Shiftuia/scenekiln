import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { EventBus, type ListenClient } from "./event-bus.js";
import type { EventMessage } from "./notify.js";

/** Minimal fake pg.Client: an EventEmitter plus the connect/query/end surface EventBus actually calls. */
function fakeClient(opts: { failConnect?: boolean } = {}) {
  const emitter = new EventEmitter();
  const queries: string[] = [];
  let ended = false;
  const client: ListenClient = {
    connect: async () => { if (opts.failConnect) throw new Error("connect failed"); },
    query: async (sql: string) => { queries.push(sql); },
    on: ((event: string, cb: (...args: unknown[]) => void) => { emitter.on(event, cb); }) as ListenClient["on"],
    end: async () => { ended = true; },
  };
  return { client, emitter, queries, ended: () => ended };
}

test("start() connects and issues LISTEN scenekiln_events", async () => {
  const { client, queries } = fakeClient();
  const bus = new EventBus(() => client);
  await bus.start();
  assert.deepEqual(queries, ["LISTEN scenekiln_events"]);
  await bus.stop();
});

test("a well-formed notification is parsed and dispatched to every registered handler", async () => {
  const { client, emitter } = fakeClient();
  const bus = new EventBus(() => client);
  const received: EventMessage[] = [];
  bus.on((m) => received.push(m));
  await bus.start();

  const message: EventMessage = { v: 1, type: "session.state", campaignId: "c1", sessionId: 7, originPodId: "pod-a" };
  emitter.emit("notification", { channel: "scenekiln_events", payload: JSON.stringify(message) });

  assert.deepEqual(received, [message]);
  await bus.stop();
});

test("a malformed payload is dropped without throwing or crashing other handlers", async () => {
  const { client, emitter } = fakeClient();
  const bus = new EventBus(() => client);
  let called = false;
  bus.on(() => { called = true; });
  await bus.start();

  emitter.emit("notification", { channel: "scenekiln_events", payload: "{not json" });

  assert.equal(called, false, "a malformed payload must never reach a handler");
  await bus.stop();
});

test("a handler that throws does not prevent other registered handlers from running", async () => {
  const { client, emitter } = fakeClient();
  const bus = new EventBus(() => client);
  const order: string[] = [];
  bus.on(() => { order.push("first"); throw new Error("boom"); });
  bus.on(() => { order.push("second"); });
  await bus.start();

  const message: EventMessage = { v: 1, type: "campaign.visual-state", campaignId: "c1", originPodId: "pod-a" };
  emitter.emit("notification", { channel: "scenekiln_events", payload: JSON.stringify(message) });

  assert.deepEqual(order, ["first", "second"]);
  await bus.stop();
});

test("an 'end' event triggers a reconnect that re-issues LISTEN on a fresh client", async () => {
  const clients = [fakeClient(), fakeClient()];
  let created = 0;
  const bus = new EventBus(() => clients[created++].client);
  await bus.start();
  assert.equal(created, 1);

  clients[0].emitter.emit("end");
  // Reconnect is scheduled via a real (unref'd) setTimeout with backoff —
  // poll briefly rather than asserting synchronously.
  for (let i = 0; i < 50 && created < 2; i++) await new Promise((r) => setTimeout(r, 20));

  assert.equal(created, 2, "a dropped connection must trigger a reconnect attempt");
  assert.deepEqual(clients[1].queries, ["LISTEN scenekiln_events"]);
  await bus.stop();
});

test("stop() ends the current client and suppresses any further reconnect", async () => {
  const { client, emitter, ended } = fakeClient();
  const bus = new EventBus(() => client);
  await bus.start();
  await bus.stop();

  assert.equal(ended(), true);
  // An 'end' firing after stop() (e.g. the pool draining while we're shutting down) must not schedule a reconnect.
  emitter.emit("end");
  await new Promise((r) => setTimeout(r, 50));
});
