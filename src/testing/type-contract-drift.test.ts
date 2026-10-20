import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/**
 * Proves the frontend/backend type-contract gate (type-contract/contract.ts)
 * actually has teeth, without leaving the suite red.
 *
 * The gate itself is compile-time, so a green `npm run typecheck` only proves
 * the contract holds today — not that the helper would notice when it stops
 * holding. This test compiles type-contract/fixtures/drift-cases.ts (which is
 * deliberately broken and excluded from every tsconfig) and asserts that
 * exactly the lines marked `// drift-case:` produce an error while exactly the
 * lines marked `// aligned-case:` compile clean. Each drift class the gate
 * claims to catch therefore has a live negative proof, and a regression in the
 * helper (e.g. someone loosening Mirror to a one-way extends) fails here
 * instead of silently weakening CI.
 *
 * It also re-checks the real contract: tsconfig.type-contract.json must compile
 * type-contract/contract.ts with zero diagnostics.
 */

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const configPath = join(repoRoot, "tsconfig.type-contract.json");
const fixturePath = join(repoRoot, "type-contract/fixtures/drift-cases.ts");

function compilerOptions(): ts.CompilerOptions {
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  // The fixture is intentionally not in the config's `files`, so reuse the
  // exact same compiler options and add it as an extra root file.
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, repoRoot);
  if (parsed.errors.length > 0) {
    throw new Error(parsed.errors.map((e) => ts.flattenDiagnosticMessageText(e.messageText, "\n")).join("\n"));
  }
  return parsed.options;
}

/** Diagnostic errors in the fixture, keyed by 1-based line number. */
function fixtureErrors(): Map<number, string> {
  const program = ts.createProgram([fixturePath], compilerOptions());
  const diagnostics = [...program.getSyntacticDiagnostics(), ...program.getSemanticDiagnostics()];
  const byLine = new Map<number, string>();
  for (const diagnostic of diagnostics) {
    if (!diagnostic.file || diagnostic.file.fileName !== fixturePath) continue;
    const { line } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
    byLine.set(line + 1, ts.flattenDiagnosticMessageText(diagnostic.messageText, " "));
  }
  return byLine;
}

/** Line numbers of the comment markers that label each case, keyed by case name. */
function markedLines(marker: "// drift-case:" | "// aligned-case:"): Map<string, number> {
  const lines = readFileSync(fixturePath, "utf8").split("\n");
  const marked = new Map<string, number>();
  lines.forEach((text, index) => {
    // Markers only count at the start of a line, so prose in the file header
    // that quotes the marker syntax is not mistaken for a case. The assertion
    // is the next line containing Expect<...>, which is where the diagnostic
    // lands.
    if (!text.trimStart().startsWith(marker)) return;
    const assertionLine = lines.slice(index + 1).findIndex((line) => line.includes("Expect<"));
    assert.notEqual(assertionLine, -1, `marker "${text.trim()}" has no Expect<...> assertion after it`);
    marked.set(text.trim().slice(marker.length).trim(), index + 2 + assertionLine);
  });
  return marked;
}

test("real frontend/backend contract compiles clean (type-contract/contract.ts)", () => {
  const program = ts.createProgram(
    [join(repoRoot, "type-contract/contract.ts")],
    compilerOptions(),
  );
  const diagnostics = [...program.getSyntacticDiagnostics(), ...program.getSemanticDiagnostics()];
  assert.deepEqual(
    diagnostics.map((d) => `${d.file?.fileName ?? "?"}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`),
    [],
    "the enforced contract must compile — a backend/frontend drift is in type-contract/contract.ts",
  );
});

test("every drift fixture fails the gate, and every aligned fixture passes", () => {
  const errors = fixtureErrors();
  const drift = markedLines("// drift-case:");
  const aligned = markedLines("// aligned-case:");

  assert.ok(drift.size >= 10, `expected the drift fixture to cover the gate's classes, found ${drift.size}`);
  assert.ok(aligned.size >= 5, `expected positive examples alongside the drift cases, found ${aligned.size}`);

  for (const [name, line] of drift) {
    assert.ok(errors.has(line), `drift case "${name}" (line ${line}) compiled clean — the gate no longer catches it`);
  }
  for (const [name, line] of aligned) {
    assert.equal(
      errors.get(line),
      undefined,
      `aligned case "${name}" (line ${line}) failed to compile: ${errors.get(line) ?? ""}`,
    );
  }
  // No stray errors: every diagnostic must belong to a labelled drift case,
  // otherwise a fixture is silently mislabelled.
  for (const [line, message] of errors) {
    assert.ok(
      [...drift.values()].includes(line),
      `line ${line} produced "${message}" but is not labelled "// drift-case:"`,
    );
  }
});