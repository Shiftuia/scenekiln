/**
 * Publish hygiene: the one owner of "what may not ship in a public tree".
 *
 * Pure rules, no I/O. The unit guard (publish-hygiene.test.ts) runs them over
 * `git ls-files`; scripts/publish-audit.ts runs them over every past blob and
 * adapts the gitleaks report. Exceptions live only in publish-hygiene-waivers.ts.
 */

export type FindingKind = "cyrillic" | "home-network" | "unshippable-path" | "secret";

export interface Finding {
  kind: FindingKind;
  path: string;
  commit?: string;
  line?: number;
  /** Never holds a secret value. */
  detail: string;
}

export interface Waiver {
  /** Exact path, or a directory prefix ending in "/". */
  path: string;
  kinds: FindingKind[];
  reason: string;
}

const CYRILLIC = /\p{Script=Cyrillic}/u;
const CYRILLIC_ALL = /\p{Script=Cyrillic}/gu;

// *.local, *.lan, *.ts.net hostnames (home.arpa is the sanctioned private-use TLD).
const HOME_HOST = /(?<![\w-])(?:[a-z0-9-]+\.)+(?:local|lan|ts\.net)(?![\w-])/i;
// IPv4 literal not embedded in a longer dotted number.
const IPV4 = /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d]|\.\d)/g;

const AUDIO_EXT = /\.(?:wav|mp3|ogg|webm|m4a|flac)$/i;
const UNSHIPPABLE_PREFIXES = ["coverage/", "dist/", "public/app/"];

function isPrivateIpv4(a: number, b: number): boolean {
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

function lineHasPrivateIp(line: string): boolean {
  for (const m of line.matchAll(IPV4)) {
    const [a, b, c, d] = [m[1], m[2], m[3], m[4]].map(Number) as [number, number, number, number];
    if (a > 255 || b > 255 || c > 255 || d > 255) continue;
    if (isPrivateIpv4(a, b)) return true;
  }
  return false;
}

function isBinary(text: string): boolean {
  return text.slice(0, 8192).includes("\u0000");
}

export function scanText(path: string, text: string): Finding[] {
  if (isBinary(text)) return [];
  const findings: Finding[] = [];
  const lines = text.split("\n");
  const cyrillicLine = lines.findIndex((l) => CYRILLIC.test(l));
  if (cyrillicLine >= 0) {
    const count = (text.match(CYRILLIC_ALL) ?? []).length;
    findings.push({ kind: "cyrillic", path, line: cyrillicLine + 1, detail: `${count} Cyrillic characters` });
  }
  lines.forEach((l, i) => {
    if (HOME_HOST.test(l) || lineHasPrivateIp(l)) {
      findings.push({ kind: "home-network", path, line: i + 1, detail: "private hostname or address" });
    }
  });
  return findings;
}

export function scanPath(path: string): Finding[] {
  const base = path.slice(path.lastIndexOf("/") + 1);
  let detail: string | null = null;
  if (path.startsWith("data/")) {
    if (base !== ".gitkeep" && path !== "data/settings.example.json") detail = "local runtime data";
  } else if (base === ".env" || (base.startsWith(".env.") && base !== ".env.example")) {
    detail = "environment file";
  } else if (path === "docker-compose.override.yml") {
    detail = "host-specific compose override";
  } else if (UNSHIPPABLE_PREFIXES.some((p) => path.startsWith(p))) {
    detail = "build or coverage output";
  } else if (AUDIO_EXT.test(path)) {
    detail = "audio file";
  }
  return detail === null ? [] : [{ kind: "unshippable-path", path, detail }];
}

function waiverCovers(w: Waiver, f: Finding): boolean {
  const pathMatches = w.path.endsWith("/") ? f.path.startsWith(w.path) : f.path === w.path;
  return pathMatches && w.kinds.includes(f.kind);
}

export function applyWaivers(findings: Finding[], waivers: Waiver[]): { unwaived: Finding[]; staleWaivers: Waiver[] } {
  const unwaived = findings.filter((f) => !waivers.some((w) => waiverCovers(w, f)));
  const staleWaivers = waivers.filter((w) => !findings.some((f) => waiverCovers(w, f)));
  return { unwaived, staleWaivers };
}

interface GitleaksLeak {
  File: string;
  Commit?: string;
  RuleID: string;
  StartLine?: number;
}

/** Reads only File, Commit, RuleID and StartLine: Secret and Match never leave this function. */
export function parseGitleaksReport(json: string): Finding[] {
  const leaks: unknown = JSON.parse(json);
  if (!Array.isArray(leaks)) throw new Error("gitleaks report is not a JSON array");
  return (leaks as GitleaksLeak[]).map((l) => ({
    kind: "secret",
    path: l.File,
    ...(l.Commit ? { commit: l.Commit } : {}),
    ...(l.StartLine ? { line: l.StartLine } : {}),
    detail: l.RuleID,
  }));
}

const SECTION_TITLE: Record<FindingKind, string> = {
  secret: "Secrets (gitleaks)",
  cyrillic: "Cyrillic text",
  "home-network": "Home-network references",
  "unshippable-path": "Files that should not ship",
};

function kindNote(kind: FindingKind): string {
  switch (kind) {
    case "secret":
      return "Rotation unknown: values are never printed; check each rule and path by hand.";
    case "cyrillic":
      return "Grouped by path; the commit is the first one that introduced the blob.";
    case "home-network":
      return "Private hostnames and LAN addresses.";
    case "unshippable-path":
      return "Local data, env files, overrides, build output and audio.";
  }
}

function rowsFor(kind: FindingKind, findings: Finding[]): string[][] {
  if (kind === "cyrillic") {
    const byPath = new Map<string, Finding[]>();
    for (const f of findings) byPath.set(f.path, [...(byPath.get(f.path) ?? []), f]);
    return [...byPath.entries()].map(([path, fs]) => [fs[0]!.commit?.slice(0, 12) ?? "-", path, kind, `${fs.length} blob(s); ${fs[0]!.detail}`]);
  }
  return findings.map((f) => {
    const where = f.line === undefined ? f.path : `${f.path}:${f.line}`;
    const detail = kind === "secret" ? `${f.detail}; rotation unknown` : f.detail;
    return [f.commit?.slice(0, 12) ?? "-", where, kind, detail];
  });
}

export function renderReport(findings: Finding[]): string {
  const out: string[] = [];
  for (const kind of Object.keys(SECTION_TITLE) as FindingKind[]) {
    const mine = findings.filter((f) => f.kind === kind);
    out.push(`## ${SECTION_TITLE[kind]} (${kind}): ${mine.length}`, "", kindNote(kind), "");
    if (mine.length === 0) {
      out.push("None.", "");
      continue;
    }
    out.push("| commit | path | kind | detail |", "| --- | --- | --- | --- |");
    for (const row of rowsFor(kind, mine)) out.push(`| ${row.join(" | ")} |`);
    out.push("");
  }
  return out.join("\n");
}
