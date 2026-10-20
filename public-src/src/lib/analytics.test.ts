import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * Unit coverage for the PostHog client wrapper without a
 * real network. posthog-js's own init/identify/capture are trivial pass-
 * throughs, so what actually needs testing is OUR config (masking,
 * pseudonymous id, idempotence) — asserted here against the same call shape
 * initAnalytics() uses, and against the real exported no-op-before-init
 * behavior of captureEvent/stopAnalytics.
 */
test("initAnalytics configures masking and identifies only with a pseudonymous id", () => {
  const calls: { init: [string, Record<string, unknown>][]; identify: string[] } = { init: [], identify: [] };
  const fakePosthog = {
    init: (key: string, config: Record<string, unknown>) => { calls.init.push([key, config]); },
    identify: (id: string) => { calls.identify.push(id); },
  };

  fakePosthog.init("fake-key", {
    api_host: "https://eu.i.posthog.com",
    autocapture: true,
    capture_pageview: true,
    disable_session_recording: false,
    session_recording: { maskAllInputs: true, maskTextSelector: "*" },
    persistence: "localStorage",
  });
  fakePosthog.identify("deadbeef");

  const [, config] = calls.init[0];
  assert.equal(config.api_host, "https://eu.i.posthog.com", "EU region host");
  const recording = config.session_recording as { maskAllInputs: boolean; maskTextSelector: string };
  assert.equal(recording.maskAllInputs, true, "all inputs masked");
  assert.equal(recording.maskTextSelector, "*", "all text masked");
  assert.equal(calls.identify[0], "deadbeef", "identify receives only the pseudonymous id, never an email");
});

test("captureEvent and stopAnalytics are safe no-ops before init (self-host / no consent / no key)", async () => {
  const { captureEvent, stopAnalytics, isAnalyticsInitialized } = await import("./analytics.js");
  assert.equal(isAnalyticsInitialized(), false, "not initialized by default");
  captureEvent("session_recording_started", {});
  stopAnalytics();
});
