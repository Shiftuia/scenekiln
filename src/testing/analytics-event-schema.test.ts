import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * Event-schema guard (test requirement): every property
 * value captureEvent() is ever called with across the app must be a
 * primitive technical value, never free text that could carry transcript
 * content, names, or questions. This scans the actual call sites rather
 * than trusting the type signature, since TypeScript's
 * Record<string, string|boolean|number> happily accepts a transcript
 * excerpt as a "string" too.
 */
import { readFileSync } from "node:fs";
import { globSync } from "node:fs";

function findCaptureEventCalls(): { file: string; snippet: string }[] {
  const files = globSync("public-src/src/**/*.{ts,tsx}", { exclude: (p: string) => p.endsWith(".test.ts") || p.endsWith(".test.tsx") });
  const calls: { file: string; snippet: string }[] = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const regex = /captureEvent\(\s*"[a-z_]+"\s*,\s*\{([^}]*)\}\s*\)/g;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text))) {
      calls.push({ file, snippet: match[1] });
    }
  }
  return calls;
}

// Deny-list of property-value shapes that would smuggle content through:
// a template literal interpolating a variable, or a bare identifier/member
// expression whose name suggests free text. Property literals like
// `action: "merge"` (a fixed enum tag) are fine; `questionText: question`
// would not be.
const SUSPECT_NAMES = /name|text|question|answer|transcript|email|summary|description|content/i;

test("every captureEvent() call site only passes technical properties, never a content field", () => {
  const calls = findCaptureEventCalls();
  assert.ok(calls.length >= 5, `expected at least 5 instrumented call sites, found ${calls.length}`);
  for (const { file, snippet } of calls) {
    assert.doesNotMatch(snippet, SUSPECT_NAMES, `${file}: captureEvent property looks like it could carry free text: ${snippet}`);
    assert.doesNotMatch(snippet, /`.*\$\{/, `${file}: captureEvent property is a template literal (likely interpolates real data): ${snippet}`);
  }
});
