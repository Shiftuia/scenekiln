import { test } from "node:test";
import assert from "node:assert/strict";
import { ConsoleMagicLinkMailer } from "./mailer.js";

/**
 * mailer.ts had 0% coverage (no test exercised the send path at all — see
 * coverage baseline). This isn't much logic, but it's the only real
 * production MagicLinkMailer implementation until a real provider is
 * plugged in: every hosted-mode login/registration/password-reset link
 * flows through this until then, so a broken console.log call here would
 * mean nobody can operate the flow by hand either.
 */
test("ConsoleMagicLinkMailer.sendLoginLink logs the exact email and URL, and resolves without throwing", async () => {
  const originalLog = console.log;
  const calls: unknown[][] = [];
  console.log = (...args: unknown[]) => { calls.push(args); };
  try {
    const mailer = new ConsoleMagicLinkMailer();
    await mailer.sendLoginLink("player@example.test", "https://scenekiln.example.com/api/auth/magic-link/consume?token=abc123");
    assert.equal(calls.length, 1);
    const [line] = calls[0] as [string];
    assert.match(line, /player@example\.test/);
    assert.match(line, /https:\/\/scenekiln\.example\.com\/api\/auth\/magic-link\/consume\?token=abc1\.\.\.\[REDACTED\]/);
  } finally {
    console.log = originalLog;
  }
});
