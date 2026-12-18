/**
 * Publish audit: is this repository safe to make public?
 *
 *   npm run audit:publish -- --tree      tracked files at HEAD (rules + waivers + gitleaks dir)
 *   npm run audit:publish -- --history   every blob and commit message ever committed (rules + gitleaks git)
 *
 * Read-only: never rewrites history, never rotates anything. Secrets are reported by
 * commit, path and rule only; values are redacted by gitleaks and dropped by the parser.
 * Run with tsx (src/testing is not part of the server build). Exit code 1 when a --tree
 * run has unwaived findings or stale waivers; --history is a report and always exits 0.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyWaivers, parseGitleaksReport, renderReport, scanPath, scanText, type Finding } from "../src/testing/publish-hygiene.js";
import { PUBLISH_HYGIENE_WAIVERS } from "../src/testing/publish-hygiene-waivers.js";

const git = (args: string[], input?: Buffer): Buffer =>
  execFileSync("git", ["-c", "core.quotepath=off", ...args], { input, maxBuffer: 1 << 30 });

/** The only place that knows gitleaks' argv and report file; replace the scanner by changing this. */
function runGitleaks(mode: "dir" | "git", reportPath: string): Finding[] | null {
  const probe = spawnSync("gitleaks", ["version"], { encoding: "utf8" });
  if (probe.error) {
    console.error("gitleaks is not on PATH: skipping the secret scan (install it, or run it from a pinned release).");
    return null;
  }
  const args = [mode, "--redact", "--no-banner", "--exit-code", "0", "--report-format", "json", "--report-path", reportPath, "."];
  const run = spawnSync("gitleaks", args, { encoding: "utf8" });
  if (run.status !== 0) throw new Error(`gitleaks ${mode} failed (exit ${run.status}): ${run.stderr.trim().split("\n").slice(-3).join(" | ")}`);
  return parseGitleaksReport(readFileSync(reportPath, "utf8"));
}

function secretFindings(mode: "dir" | "git"): Finding[] {
  const dir = mkdtempSync(join(tmpdir(), "publish-audit-"));
  try {
    return runGitleaks(mode, join(dir, "report.json")) ?? [];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function auditTree(): number {
  const findings: Finding[] = [];
  for (const path of git(["ls-files", "-z"]).toString("utf8").split("\0").filter(Boolean)) {
    findings.push(...scanPath(path));
    if (existsSync(path) && statSync(path).isFile()) findings.push(...scanText(path, readFileSync(path, "utf8")));
  }
  const { unwaived, staleWaivers } = applyWaivers(findings, PUBLISH_HYGIENE_WAIVERS);
  console.log(renderReport([...unwaived, ...secretFindings("dir")]));
  console.log(`Waived (intentional): ${findings.length - unwaived.length} finding(s) in ${PUBLISH_HYGIENE_WAIVERS.length} waiver(s).`);
  for (const w of staleWaivers) console.log(`STALE waiver: ${w.path} (${w.kinds.join(", ")})`);
  return unwaived.length + staleWaivers.length === 0 ? 0 : 1;
}

interface Touch {
  commit: string;
  path: string;
  blob: string;
}

/** One pass over all history: every (commit, path, blob) that a commit added or changed, newest first. */
function historyTouches(): Touch[] {
  const out = git(["log", "--all", "--root", "--no-renames", "--no-abbrev", "--raw", "--format=commit %H"]).toString("utf8");
  const touches: Touch[] = [];
  let commit = "";
  for (const line of out.split("\n")) {
    if (line.startsWith("commit ")) commit = line.slice(7);
    else if (line.startsWith(":")) {
      const [meta, path] = line.slice(1).split("\t");
      const [, , , blob, status] = meta!.split(" ");
      if (status !== "D" && path && !/^0+$/.test(blob!)) touches.push({ commit, path, blob: blob! });
    }
  }
  return touches;
}

function readBlobs(ids: string[]): Map<string, string> {
  const out = git(["cat-file", "--batch"], Buffer.from(ids.join("\n") + "\n"));
  const blobs = new Map<string, string>();
  let pos = 0;
  while (pos < out.length) {
    const eol = out.indexOf(10, pos);
    const [id, type, size] = out.toString("utf8", pos, eol).split(" ");
    const len = Number(size);
    if (type === "blob") blobs.set(id!, out.toString("utf8", eol + 1, eol + 1 + len));
    pos = eol + 1 + len + 1;
  }
  return blobs;
}

function auditHistory(): number {
  const touches = historyTouches();
  // Newest first, so the last write per key is the commit that first introduced it.
  const firstBlob = new Map<string, Touch>();
  const firstPath = new Map<string, Touch>();
  for (const t of touches) {
    firstBlob.set(`${t.blob}\0${t.path}`, t);
    firstPath.set(t.path, t);
  }
  const findings: Finding[] = [];
  for (const t of firstPath.values()) findings.push(...scanPath(t.path).map((f) => ({ ...f, commit: t.commit })));
  const blobs = readBlobs([...new Set([...firstBlob.values()].map((t) => t.blob))]);
  for (const t of firstBlob.values()) {
    const text = blobs.get(t.blob);
    if (text !== undefined) findings.push(...scanText(t.path, text).map((f) => ({ ...f, commit: t.commit })));
  }
  // Messages and author/committer identities travel with the history too.
  const messages = git(["log", "--all", "--format=%H%x00%B%n%an <%ae> %cn <%ce>%x01"]).toString("utf8").split("\x01");
  for (const m of messages) {
    const [commit, body] = m.trim().split("\0");
    if (commit && body) {
      for (const f of scanText("(commit message or author)", body)) findings.push({ ...f, commit });
    }
  }
  findings.push(...secretFindings("git"));
  console.log(`History: ${new Set(touches.map((t) => t.commit)).size} commits with file changes, ${firstBlob.size} unique (blob, path) pairs.\n`);
  console.log(renderReport(findings));
  return 0;
}

const mode = process.argv[2];
if (mode === "--tree") process.exit(auditTree());
else if (mode === "--history") process.exit(auditHistory());
else {
  console.error("usage: npm run audit:publish -- --tree | --history");
  process.exit(2);
}
