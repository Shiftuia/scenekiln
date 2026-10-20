#!/usr/bin/env node
// public/app/ is gitignored (build output). On a cold worktree it doesn't
// exist until `npm run build` runs once, so frontend-e2e.test.ts's
// `page.goto('/app/session')` 404s and `waitForSelector('nav')` times out
// after 30s instead of failing fast — looked like flakiness, was actually a
// missing build step. Run via npm's pretest/pretest:e2e lifecycle hooks so
// `npm test` / `npm run test:e2e` build the UI first when it's missing.
//
// Existence alone isn't enough: a worktree whose
// public-src/ changed since public/app was last built — e.g. after merging
// another branch's frontend changes — still has an index.html, so the old
// check skipped the rebuild and every e2e test silently ran against stale
// JS. Rebuild is ~1-2s; always paying it here is cheaper than chasing a
// "flaky" e2e failure that's actually a stale bundle.
import { spawnSync } from "node:child_process";

const result = spawnSync("npm", ["run", "ui:build"], { stdio: "inherit" });
process.exit(result.status ?? 1);
