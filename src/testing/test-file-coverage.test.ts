import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Regression guard for the shell-glob bug that silently dropped test files
 * (`sh` expands `src/**` to one directory level without `globstar`, so a
 * nested *.test.ts never ran, locally or in CI). This walks the same two
 * roots npm test globs (src, public-src/src) and asserts the result matches
 * `git ls-files`, so a future npm-script/runner change can't quietly
 * regress test-file discovery again without failing the suite it's part of.
 */
function findTestFiles(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.test\.tsx?$/.test(entry.name))
    .map((entry) => join(entry.parentPath ?? entry.path, entry.name).replace(/\\/g, "/"));
}

test("every git-tracked *.test.ts(x) file lives under a root npm test actually scans", () => {
  const tracked = execFileSync("git", ["ls-files", "*.test.ts", "*.test.tsx"], { encoding: "utf8" })
    .trim()
    .split("\n")
    .filter(Boolean)
    .sort();
  const discovered = [...findTestFiles("src"), ...findTestFiles("public-src/src")].sort();
  assert.deepEqual(discovered, tracked, "npm test's src/public-src/src roots must contain exactly the git-tracked test files");
});
