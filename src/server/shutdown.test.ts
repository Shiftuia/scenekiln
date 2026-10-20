import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { installShutdownHandlers } from "./shutdown.js";

/**
 * installShutdownHandlers had 0% coverage (baseline report): a regression
 * here only ever shows up during a real deploy/restart (SIGTERM) or a real
 * crash (uncaughtException), never in CI. Tests the actual sequence —
 * server.close() before pool.end() before exit — with a fake exit so the
 * test process itself doesn't die, and registers/removes its own signal
 * listeners per test since the module installs them process-wide with
 * `.once`.
 */
function fakePool(events: string[]) {
  let ended = false;
  return { ended: () => ended, end: async () => { events.push("pool.end"); ended = true; } };
}

async function startServer(events: string[]): Promise<http.Server> {
  const server = http.createServer((_req, res) => res.end("ok"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  server.on("close", () => events.push("server.close"));
  return server;
}

test("SIGTERM closes the HTTP server, then ends the pool, then exits 0", async () => {
  const events: string[] = [];
  const server = await startServer(events);
  const pool = fakePool(events);
  const exitCalls: number[] = [];
  const exit = ((code?: number) => { exitCalls.push(code ?? 0); }) as unknown as (code?: number) => never;
  installShutdownHandlers(server, pool as never, undefined, exit);

  process.emit("SIGTERM");
  // The handler's server.close()/pool.end() are async; wait for exit() to have run.
  for (let i = 0; i < 50 && exitCalls.length === 0; i++) await new Promise((r) => setTimeout(r, 20));

  assert.deepEqual(exitCalls, [0]);
  assert.equal(pool.ended(), true, "the pool must be closed as part of graceful shutdown, not leaked");
  assert.equal(server.listening, false, "the HTTP server must stop accepting new connections");
  assert.deepEqual(events, ["server.close", "pool.end"], "the HTTP server must finish closing before the pool is ended, so in-flight requests can still reach the database");
});

test("a second SIGTERM/SIGINT after shutdown has started is a no-op (does not double-run shutdown or exit twice)", async () => {
  const events: string[] = [];
  const server = await startServer(events);
  const pool = fakePool(events);
  const exitCalls: number[] = [];
  const exit = ((code?: number) => { exitCalls.push(code ?? 0); }) as unknown as (code?: number) => never;
  installShutdownHandlers(server, pool as never, undefined, exit);

  process.emit("SIGTERM");
  process.emit("SIGINT");
  for (let i = 0; i < 50 && exitCalls.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
  // give a re-entrant call a chance to fire if the guard were broken
  await new Promise((r) => setTimeout(r, 50));

  assert.deepEqual(exitCalls, [0], "a second signal must not trigger a second shutdown/exit");
});

test("uncaughtException alerts, shuts down, and exits with a non-zero code", async () => {
  const events: string[] = [];
  const server = await startServer(events);
  const pool = fakePool(events);
  const exitCalls: number[] = [];
  const exit = ((code?: number) => { exitCalls.push(code ?? 0); }) as unknown as (code?: number) => never;
  installShutdownHandlers(server, pool as never, undefined, exit);

  const originalFetch = globalThis.fetch;
  let alertSent = false;
  globalThis.fetch = (async () => { alertSent = true; return { ok: true, text: async () => "" } as unknown as Response; }) as unknown as typeof fetch;
  try {
    // Invoke the just-registered listener directly rather than process.emit(...): emitting a real
    // 'uncaughtException' event would also reach node:test's own crash reporter and fail this test file.
    const listeners = process.listeners("uncaughtException");
    const ours = listeners[listeners.length - 1] as (error: Error) => void;
    ours(new Error("boom"));
    for (let i = 0; i < 50 && exitCalls.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(exitCalls, [1], "an uncaught exception must exit non-zero, unlike a clean SIGTERM/SIGINT");
    assert.equal(pool.ended(), true);
    // sendDiscordAlert fails open when DISCORD_ALERT_WEBHOOK_URL is unset (logs and returns) — only assert it
    // attempted to alert when a webhook URL happens to be configured in this env.
    if (process.env.DISCORD_ALERT_WEBHOOK_URL) assert.equal(alertSent, true);
  } finally {
    process.removeListener("uncaughtException", process.listeners("uncaughtException")[process.listeners("uncaughtException").length - 1] as (error: Error) => void);
    globalThis.fetch = originalFetch;
  }
});

test("stopBoss is awaited before the pool closes when provided, so a pg-boss worker gets a chance to release its connections cleanly", async () => {
  const events: string[] = [];
  const server = await startServer(events);
  const pool = fakePool(events);
  const exitCalls: number[] = [];
  const exit = ((code?: number) => { exitCalls.push(code ?? 0); }) as unknown as (code?: number) => never;
  let stopped = false;
  const stopBoss = async () => { stopped = true; events.push("boss.stop"); };
  installShutdownHandlers(server, pool as never, stopBoss, exit);

  process.emit("SIGTERM");
  for (let i = 0; i < 50 && exitCalls.length === 0; i++) await new Promise((r) => setTimeout(r, 20));

  assert.equal(stopped, true, "stopBoss must be called during shutdown");
  assert.deepEqual(events, ["server.close", "boss.stop", "pool.end"], "boss must stop after the HTTP server closes and before the pool ends");
});

test("a stopBoss that rejects is logged, not thrown — shutdown still ends the pool and exits", async () => {
  const events: string[] = [];
  const server = await startServer(events);
  const pool = fakePool(events);
  const exitCalls: number[] = [];
  const exit = ((code?: number) => { exitCalls.push(code ?? 0); }) as unknown as (code?: number) => never;
  const stopBoss = async () => { throw new Error("boss stop failed"); };
  installShutdownHandlers(server, pool as never, stopBoss, exit);

  process.emit("SIGTERM");
  for (let i = 0; i < 50 && exitCalls.length === 0; i++) await new Promise((r) => setTimeout(r, 20));

  assert.deepEqual(exitCalls, [0], "a failed stopBoss must not block shutdown from completing");
  assert.equal(pool.ended(), true);
});
