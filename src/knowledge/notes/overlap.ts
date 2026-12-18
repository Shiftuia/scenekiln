export interface Line {
  ts: string;
  speaker: string;
  text: string;
}

export interface ChunkTranscript {
  index: number;
  lines: Line[];
  removedChars: number;
}

export const LINE_RE = /^\[(\d+:\d+(?::\d+)?)\]\s*Speaker\s*(\d+):\s?(.*)$/;

export function normLine(s: string): string {
  return s
    .normalize("NFKC")
    .toLowerCase()
    // Intentional Cyrillic: Russian transcripts spell "е" and "ё" interchangeably, so fold ё to е.
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function levRatio(a: string, b: string): number {
  if (a === b) return 1;
  const m = a.length;
  const n = b.length;
  if (m === 0 && n === 0) return 1;
  if (m === 0 || n === 0) return 0;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = cur;
  }
  return 1 - prev[n] / Math.max(m, n);
}

const LONG = 15;

export function similar(a: string, b: string): boolean {
  return (
    a.length >= LONG &&
    b.length >= LONG &&
    Math.min(a.length, b.length) / Math.max(a.length, b.length) >= 0.8 &&
    levRatio(a, b) >= 0.85
  );
}

/**
 * Golden set T1: neighbouring chunks re-transcribe the same audio (often a whole minute+, with different
 * Speaker numbers and small STT wording drift). A line of chunk i is overlap if it fuzzy-matches a long line
 * of chunk i-1; the dense span of such matches (>=3 hits, gaps of <=3 unmatched long lines) is cut from chunk i,
 * including the short filler lines inside the span.
 */
export function dedupeOverlap(prev: Line[], cur: Line[]): { kept: Line[]; removed: number } {
  const prevNorm = prev.map((l) => normLine(l.text)).filter((t) => t.length >= LONG);
  const hit = cur.map((l) => {
    const t = normLine(l.text);
    return t.length >= LONG && prevNorm.some((p) => similar(p, t));
  });
  const longIdx = cur.map((l, i) => (normLine(l.text).length >= LONG ? i : -1)).filter((i) => i >= 0);
  const span = { best: null as [number, number, number] | null };
  let start = -1;
  let last = -1;
  let hits = 0;
  let gap = 0;

  const close = () => {
    if (start >= 0 && hits >= 3 && (!span.best || hits > span.best[2])) {
      span.best = [start, last, hits];
    }
  };

  for (const i of longIdx) {
    if (hit[i]) {
      if (start < 0) {
        start = i;
        hits = 0;
      }
      last = i;
      hits++;
      gap = 0;
    } else if (start >= 0 && ++gap > 3) {
      close();
      start = -1;
      gap = 0;
    }
  }
  close();

  if (!span.best) return { kept: cur, removed: 0 };
  const [s, e] = span.best;
  const removed = cur.slice(s, e + 1).reduce((acc, l) => acc + l.text.length, 0);
  return { kept: [...cur.slice(0, s), ...cur.slice(e + 1)], removed };
}

export function parseRawLines(rawText: string): Line[] {
  return rawText
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const m = l.match(LINE_RE);
      return m ? { ts: m[1], speaker: m[2], text: m[3] } : { ts: "", speaker: "?", text: l };
    });
}
