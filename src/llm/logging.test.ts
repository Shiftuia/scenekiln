import { test } from "node:test";
import assert from "node:assert/strict";
import { config } from "../config.js";
import { logLlmCompletion } from "./logging.js";

/** Captures console.info/error output for one call and restores originals afterward. */
async function captureConsole(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const originalInfo = console.info;
  const originalError = console.error;
  console.info = (line: string) => lines.push(line);
  console.error = (line: string) => lines.push(line);
  try {
    await fn();
  } finally {
    console.info = originalInfo;
    console.error = originalError;
  }
  return lines;
}

test("logLlmCompletion truncates long system/user/response fields by default (DEBUG_LLM_LOGGING off)", async () => {
  const originalDebug = config.debugLlmLogging;
  config.debugLlmLogging = false;
  try {
    const longSystem = "S".repeat(500);
    const longUser = "transcript with real player names ".repeat(20);
    const longResponse = "R".repeat(500);

    const lines = await captureConsole(async () => {
      await logLlmCompletion("openrouter", "some-model", { system: longSystem, user: longUser }, async () => longResponse);
    });

    const requestEntry = JSON.parse(lines[0]);
    const responseEntry = JSON.parse(lines[1]);

    assert.ok(requestEntry.system.length < longSystem.length);
    assert.ok(requestEntry.system.includes("truncated"));
    assert.ok(requestEntry.user.length < longUser.length);
    assert.ok(responseEntry.response.length < longResponse.length);
  } finally {
    config.debugLlmLogging = originalDebug;
  }
});

test("logLlmCompletion logs full payloads when DEBUG_LLM_LOGGING is on", async () => {
  const originalDebug = config.debugLlmLogging;
  config.debugLlmLogging = true;
  try {
    const longSystem = "S".repeat(500);
    const longResponse = "R".repeat(500);

    const lines = await captureConsole(async () => {
      await logLlmCompletion("openrouter", "some-model", { system: longSystem, user: "short" }, async () => longResponse);
    });

    const requestEntry = JSON.parse(lines[0]);
    const responseEntry = JSON.parse(lines[1]);

    assert.equal(requestEntry.system, longSystem);
    assert.equal(responseEntry.response, longResponse);
  } finally {
    config.debugLlmLogging = originalDebug;
  }
});
