import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import {
  applyWaivers,
  parseGitleaksReport,
  renderReport,
  scanPath,
  scanText,
  type Finding,
  type FindingKind,
  type Waiver,
} from "./publish-hygiene.js";
import { PUBLISH_HYGIENE_WAIVERS } from "./publish-hygiene-waivers.js";

/**
 * Publish-hygiene guard (task: make the repo safe to publish).
 *
 * `publish-hygiene.ts` is the one owner of "what may not ship"; the waiver
 * list is the one place an exception lives. The last tests run the rules over
 * every tracked file, so the tree stays clean after the cleanup.
 *
 * This file must itself stay clean: Cyrillic is written as \u escapes and
 * home-network hosts/IPs are assembled with join(), so it needs no waiver.
 */

const host = (...labels: string[]) => labels.join(".");

function kinds(findings: Finding[]): FindingKind[] {
  return findings.map((f) => f.kind);
}

function trackedFiles(): string[] {
  return execFileSync("git", ["ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0")
    .filter(Boolean)
    .sort();
}

function readTracked(path: string): string | null {
  if (!existsSync(path) || !statSync(path).isFile()) return null;
  return readFileSync(path, "utf8");
}

function isBinary(text: string): boolean {
  return text.slice(0, 8192).includes("\u0000");
}

function formatFinding(f: Finding): string {
  return `${f.kind} ${f.path}${f.line === undefined ? "" : `:${f.line}`}${f.commit ? ` @${f.commit}` : ""} ${f.detail}`;
}

// ---------------------------------------------------------------------------
// AC-2 (c): Cyrillic in code, comments, docs, prompts, fixtures
// ---------------------------------------------------------------------------

test("AC-2c scanText: Cyrillic is one finding per file with its first line", () => {
  const text = ["// English header", "const a = 1;", "// \u043f\u0440\u0438\u0432\u0435\u0442", "const b = '\u043c\u0438\u0440';"].join("\n");
  const findings = scanText("src/example.ts", text);
  assert.deepEqual(kinds(findings), ["cyrillic"]);
  assert.equal(findings[0]!.path, "src/example.ts");
  assert.equal(findings[0]!.line, 3, "first line holding Cyrillic is reported");
  assert.equal(findings[0]!.commit, undefined);
  assert.ok(findings[0]!.detail.length > 0);
});

test("AC-2c scanText: a Latin/Cyrillic homoglyph word is caught", () => {
  // "K" (Latin) followed by Cyrillic letters, the kind of name that reads as English.
  const findings = scanText("src/image/style.ts", "const name = 'K\u0430\u0439\u043b';");
  assert.deepEqual(kinds(findings), ["cyrillic"]);
  // A single Cyrillic homoglyph inside a section mark is caught too.
  assert.deepEqual(kinds(scanText("docs/spec.md", "see \u00a75\u0430")), ["cyrillic"]);
});

test("AC-2c scanText: clean English text yields no findings", () => {
  const text = "export const greeting = 'Hello, Mira Thornfield of the Lantern Guild';\n// café naïve über — non-Cyrillic Unicode is fine\n";
  assert.deepEqual(scanText("src/clean.ts", text), []);
});

test("AC-2 scanText: binary blobs (NUL in the first 8 KB) are skipped", () => {
  const blob = "\u0000PNG" + "\u043f\u0440\u0438\u0432\u0435\u0442 " + host("homeserver", "local");
  assert.deepEqual(scanText("public/landing/x.png", blob), []);
});

// ---------------------------------------------------------------------------
// AC-2 (a): private hostnames and LAN addresses of the owner's home network
// ---------------------------------------------------------------------------

test("AC-2a scanText: home-network hostnames and private IPv4 literals are flagged", () => {
  const flagged = [
    `curl -H 'Host: ${host("scenekiln", "homeserver", "local")}' http://localhost/health`,
    `ssh ${host("thinkcentre", "local")}`,
    `NAS=${host("nas", "lan")}`,
    `https://${host("box", "tail1234", "ts", "net")}/`,
    `DB_HOST=${host("10", "0", "0", "5")}`,
    `gateway ${host("172", "16", "4", "2")}`,
    `gateway ${host("172", "31", "255", "1")}`,
    `http://${host("192", "168", "1", "20")}:3000`,
    `tailscale ${host("100", "64", "0", "7")}`,
    `tailscale ${host("100", "127", "1", "1")}`,
  ];
  for (const line of flagged) {
    const findings = scanText("scripts/deploy.sh", `#!/bin/sh\n${line}\n`);
    assert.deepEqual(kinds(findings), ["home-network"], `expected a home-network finding for: ${line}`);
    assert.equal(findings[0]!.line, 2, `line reported for: ${line}`);
  }
});

test("AC-2a scanText: loopback, 0.0.0.0, home.arpa and public addresses are allowed", () => {
  const allowed = [
    `http://${host("127", "0", "0", "1")}/health`,
    `listen ${host("0", "0", "0", "0")}:8080`,
    "http://localhost:3000",
    `https://${host("scenekiln", "home", "arpa")}/`,
    `gateway ${host("172", "32", "0", "1")}`,
    `cgnat-edge ${host("100", "128", "0", "1")}`,
    `dns ${host("1", "1", "1", "1")}`,
    "https://example.com/docs",
  ];
  for (const line of allowed) {
    assert.deepEqual(scanText("docs/self-host.md", `${line}\n`), [], `expected no finding for: ${line}`);
  }
});

// ---------------------------------------------------------------------------
// AC-2 (d): files that should not ship
// ---------------------------------------------------------------------------

test("AC-2d scanPath: local data, env files, overrides, build output and audio are unshippable", () => {
  const unshippable = [
    "data/settings.json",
    "data/campaigns/12/session.json",
    ".env",
    "docker-compose.override.yml",
    "coverage/lcov.info",
    "dist/index.js",
    "public/app/index.html",
    "test-data/session-03.wav",
    "recordings/table.mp3",
    "clips/a.ogg",
    "clips/a.webm",
    "clips/a.m4a",
    "clips/a.flac",
  ];
  for (const path of unshippable) {
    const findings = scanPath(path);
    assert.deepEqual(kinds(findings), ["unshippable-path"], `expected ${path} to be unshippable`);
    assert.equal(findings[0]!.path, path);
  }
});

test("AC-2d scanPath: examples, placeholders and source files ship", () => {
  const shippable = [
    "data/.gitkeep",
    "data/campaigns/.gitkeep",
    "data/settings.example.json",
    ".env.example",
    "docker-compose.yml",
    "docker-compose.override.example.yml",
    "src/data/loader.ts",
    "public/landing/hero.jpg",
    "public-src/src/app.tsx",
    "docs/development.md",
  ];
  for (const path of shippable) {
    assert.deepEqual(scanPath(path), [], `expected ${path} to ship`);
  }
});

// ---------------------------------------------------------------------------
// Waivers: the only place an exception lives; a stale waiver is an error
// ---------------------------------------------------------------------------

test("applyWaivers: exact-path waiver covers only its kinds on that exact path", () => {
  const findings: Finding[] = [
    { kind: "cyrillic", path: "src/rollcall/phrase.ts", line: 4, detail: "x" },
    { kind: "home-network", path: "src/rollcall/phrase.ts", line: 9, detail: "y" },
    { kind: "cyrillic", path: "src/rollcall/phrase.ts.bak", line: 1, detail: "z" },
  ];
  const waivers: Waiver[] = [{ path: "src/rollcall/phrase.ts", kinds: ["cyrillic"], reason: "Russian rollcall templates" }];
  const { unwaived, staleWaivers } = applyWaivers(findings, waivers);
  assert.deepEqual(unwaived, [findings[1], findings[2]]);
  assert.deepEqual(staleWaivers, []);
});

test("applyWaivers: a path ending in / waives the whole directory, not a sibling with the same prefix", () => {
  const findings: Finding[] = [
    { kind: "cyrillic", path: "swagger-ui/dist/bundle.js", line: 1, detail: "x" },
    { kind: "cyrillic", path: "swagger-ui-notes.md", line: 1, detail: "y" },
  ];
  const waivers: Waiver[] = [{ path: "swagger-ui/", kinds: ["cyrillic"], reason: "vendored third-party bundle" }];
  const { unwaived, staleWaivers } = applyWaivers(findings, waivers);
  assert.deepEqual(unwaived, [findings[1]]);
  assert.deepEqual(staleWaivers, []);
});

test("applyWaivers: a waiver that matches no finding is reported stale", () => {
  const findings: Finding[] = [{ kind: "unshippable-path", path: "test-data/example.wav", detail: "audio" }];
  const used: Waiver = { path: "test-data/example.wav", kinds: ["unshippable-path"], reason: "synthetic sample" };
  const stale: Waiver = { path: "src/old.ts", kinds: ["cyrillic"], reason: "file was translated" };
  const wrongKind: Waiver = { path: "test-data/example.wav", kinds: ["cyrillic"], reason: "no Cyrillic there" };
  const { unwaived, staleWaivers } = applyWaivers(findings, [used, stale, wrongKind]);
  assert.deepEqual(unwaived, []);
  assert.deepEqual(staleWaivers, [stale, wrongKind]);
});

test("waiver list: every entry is a non-secret kind with an English reason", () => {
  assert.ok(PUBLISH_HYGIENE_WAIVERS.length > 0, "intentional Russian support must be listed as waivers");
  for (const w of PUBLISH_HYGIENE_WAIVERS) {
    assert.ok(w.path.length > 0, "waiver path is set");
    assert.ok(w.kinds.length > 0, `waiver ${w.path} names at least one kind`);
    assert.ok(!w.kinds.includes("secret"), `waiver ${w.path}: secrets are never waived here`);
    assert.ok(w.reason.trim().length > 0, `waiver ${w.path} gives a reason`);
    assert.deepEqual(scanText("reason", w.reason), [], `waiver ${w.path}: reason is English`);
  }
});

// ---------------------------------------------------------------------------
// AC-3: gitleaks report adapter and the history report never carry secret values
// ---------------------------------------------------------------------------

const DUMMY_SECRET = "dummy-secret-value-0123456789abcdef";
const DUMMY_MATCH = `OPENROUTER_API_KEY=${DUMMY_SECRET}`;

const GITLEAKS_FIXTURE = JSON.stringify([
  {
    Description: "Generic API Key",
    StartLine: 12,
    EndLine: 12,
    StartColumn: 1,
    EndColumn: 60,
    Match: DUMMY_MATCH,
    Secret: DUMMY_SECRET,
    File: "deploy/old.env",
    SymlinkFile: "",
    Commit: "0123456789abcdef0123456789abcdef01234567",
    Entropy: 4.2,
    Author: "Dummy Author",
    Email: "dummy-author@example.invalid",
    Date: "2026-01-01T00:00:00Z",
    Message: "dummy commit message",
    Tags: [],
    RuleID: "generic-api-key",
    Fingerprint: `0123456789abcdef0123456789abcdef01234567:deploy/old.env:generic-api-key:12`,
  },
  {
    Description: "AWS",
    StartLine: 3,
    EndLine: 3,
    StartColumn: 1,
    EndColumn: 20,
    Match: "REDACTED",
    Secret: "REDACTED",
    File: "src/config.ts",
    SymlinkFile: "",
    Commit: "",
    Entropy: 3.1,
    Author: "",
    Email: "",
    Date: "",
    Message: "",
    Tags: [],
    RuleID: "aws-access-token",
    Fingerprint: "src/config.ts:aws-access-token:3",
  },
]);

test("AC-3 parseGitleaksReport: emits secret findings by commit, path and rule only", () => {
  const findings = parseGitleaksReport(GITLEAKS_FIXTURE);
  assert.equal(findings.length, 2);
  assert.deepEqual(kinds(findings), ["secret", "secret"]);
  assert.equal(findings[0]!.path, "deploy/old.env");
  assert.equal(findings[0]!.commit, "0123456789abcdef0123456789abcdef01234567");
  assert.match(findings[0]!.detail, /generic-api-key/);
  assert.equal(findings[1]!.path, "src/config.ts");
  assert.equal(findings[1]!.commit, undefined, "a tree scan (empty Commit) has no commit");
  assert.match(findings[1]!.detail, /aws-access-token/);

  const serialized = JSON.stringify(findings);
  for (const leaked of [DUMMY_SECRET, DUMMY_MATCH, "Dummy Author", "dummy-author@example.invalid", "dummy commit message"]) {
    assert.ok(!serialized.includes(leaked), `finding must not carry ${leaked}`);
  }
});

test("AC-3 parseGitleaksReport: an empty report has no findings; a malformed one throws", () => {
  assert.deepEqual(parseGitleaksReport("[]"), []);
  assert.throws(() => parseGitleaksReport("not json"));
});

test("AC-3 renderReport: one section per kind; secrets listed by commit, path and rule with rotation unknown", () => {
  const findings: Finding[] = [
    ...parseGitleaksReport(GITLEAKS_FIXTURE),
    { kind: "cyrillic", path: "docs/adr/0002.md", commit: "aaaaaaa", line: 4, detail: "12 Cyrillic characters" },
    { kind: "home-network", path: "scripts/deploy.sh", commit: "bbbbbbb", line: 38, detail: host("homeserver", "local") },
    { kind: "unshippable-path", path: "data/settings.json", commit: "ccccccc", detail: "local data" },
  ];
  const report = renderReport(findings);
  for (const kind of ["secret", "cyrillic", "home-network", "unshippable-path"] satisfies FindingKind[]) {
    assert.ok(report.includes(kind), `report has a section for ${kind}`);
  }
  assert.ok(report.includes("0123456789abcdef0123456789abcdef01234567") || report.includes("0123456"), "secret row names its commit");
  assert.ok(report.includes("deploy/old.env"));
  assert.ok(report.includes("generic-api-key"));
  assert.match(report, /rotation unknown/i);
  assert.ok(report.includes("docs/adr/0002.md"));
  assert.ok(report.includes("scripts/deploy.sh"));
  assert.ok(report.includes("data/settings.json"));
  assert.ok(!report.includes(DUMMY_SECRET), "report never prints a secret value");
});

test("AC-3 the history audit is re-runnable via npm run audit:publish", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
  assert.match(pkg.scripts["audit:publish"] ?? "", /scripts\/publish-audit\.ts/);
  assert.ok(existsSync("scripts/publish-audit.ts"));
});

// ---------------------------------------------------------------------------
// AC-2: the tree at HEAD is clean (single decision point)
// ---------------------------------------------------------------------------

test("AC-2 tracked tree: no unwaived Cyrillic, home-network reference or unshippable path; no stale waiver", () => {
  const findings: Finding[] = [];
  for (const path of trackedFiles()) {
    findings.push(...scanPath(path));
    const text = readTracked(path);
    if (text !== null) findings.push(...scanText(path, text));
  }
  const { unwaived, staleWaivers } = applyWaivers(findings, PUBLISH_HYGIENE_WAIVERS);
  assert.deepEqual(
    unwaived.map(formatFinding),
    [],
    `tracked files that may not ship (translate, replace or untrack them; waive only intentional Russian support):\n${unwaived.map(formatFinding).join("\n")}`,
  );
  assert.deepEqual(
    staleWaivers.map((w) => w.path),
    [],
    "waivers that no longer match anything must be deleted",
  );
});

// sha256 of lowercased name tokens found in fixtures and docs that look like the
// owner's real players and campaign (kept as hashes so this file does not
// republish them). Synthetic cast replaces them: Mira Thornfield, Tobin Ash,
// Sela Vane, Old Harl, the Lantern Guild, Greywater, the Sunken Mill.
const REMOVED_PERSONAL_NAME_HASHES = new Set([
  "43db5f9d2bc47c65360168271a3c5207c125315c06eb579f118d92cddc9e5d4d",
  "59666554ac74fb354fe160103ab7f9b724854b1d96d5df08ce861f53a7c7e6f5",
  "5e2858bc9f1c28a7e0076532594828af97877837eeb499e1d5f7c870285f5a0c",
  "93f53f9bc27aba79e88b068f965e46cbdc2b0af2d73a978e4d11b3123891088e",
  "1e77fc8d59801b8e1c7e56fdb07ce95dd3ed7bdb6f5c63606b2a382915f098ef",
  "d15bd576e988c6d65cdbece1390e53495fdb7ab6acabb6d84d6e4dd9eb81b54a",
  "ed0c7a8da649c5e2ef785ea6649eccbce6a233730f21374fd7948bd9cb5d5773",
  "74f46a588dd2b0d94ec4067f21fc7127c16ba0f1af96ece7a7ebfefe3ddedc92",
  "df70b3db8044b1d6e5a4834a831d61bf236e031830bb3478ca10b349c2439c22",
]);

test("AC-2b tracked tree: no real player or campaign names remain, waived files included", () => {
  const hits: string[] = [];
  const seen = new Map<string, boolean>();
  for (const path of trackedFiles()) {
    const text = readTracked(path);
    if (text === null || isBinary(text)) continue;
    const lines = text.split("\n");
    lines.forEach((line, i) => {
      for (const token of line.match(/\p{L}+/gu) ?? []) {
        if (token.length < 4 || token.length > 5) continue;
        const lower = token.toLowerCase();
        let hit = seen.get(lower);
        if (hit === undefined) {
          hit = REMOVED_PERSONAL_NAME_HASHES.has(createHash("sha256").update(lower).digest("hex"));
          seen.set(lower, hit);
        }
        if (hit) hits.push(`${path}:${i + 1}`);
      }
    });
  }
  assert.deepEqual(hits, [], `replace these names with the synthetic cast:\n${hits.join("\n")}`);
});

test("AC-2a CLA workflow names no account literal; it reads the repository and owner from GitHub", () => {
  const cla = readFileSync(".github/workflows/cla.yml", "utf8");
  assert.doesNotMatch(cla, /https:\/\/github\.com\/[A-Za-z0-9-]+\/scenekiln/);
  assert.match(cla, /path-to-document:.*\$\{\{\s*github\.repository\s*\}\}\/blob\/main\/CLA\.md/);
  assert.match(cla, /allowlist:\s*\$\{\{\s*github\.repository_owner\s*\}\}/);
});

test("AC-2a deploy script takes its probe hosts from DEPLOY_PROBE_HOSTS", () => {
  const deploy = readFileSync("scripts/deploy.sh", "utf8");
  assert.match(deploy, /DEPLOY_PROBE_HOSTS/);
});
