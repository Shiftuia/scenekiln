import { normLine } from "./overlap.js";

/** Quote verification normalisation: normalise whitespace, case, punctuation and ё/е. */
export function normQuote(s: string): string {
  return s
    .normalize("NFKC")
    .toLowerCase()
    // Intentional Cyrillic: Russian transcripts spell "е" and "ё" interchangeably, so fold ё to е.
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normLenient(s: string): string {
  return normLine(s);
}

export interface Quote {
  chunk: number;
  text: string;
}

export interface VerificationResult {
  ok: boolean;
  lenient: boolean;
  chunk?: number;
}

/**
 * Searches for a quote inside the session transcript haystacks.
 * Haystack is Map<chunkIndex, normalizedChunkText>.
 */
export function verifyQuoteInHaystack(
  haystack: Map<number, string>,
  quote: { chunk?: number; text?: string } | null | undefined,
): VerificationResult {
  if (!quote?.text) return { ok: false, lenient: false };
  const parts = quote.text
    .replace(/\bS\d+:\s*/g, " ")
    .split(/\s+\/\s+/)
    .map(normQuote)
    .filter((p) => p.length > 0);
  if (!parts.length) return { ok: false, lenient: false };

  const inChunk = (hay: string) => parts.every((p) => hay.includes(p));
  const order =
    quote.chunk !== undefined && haystack.has(quote.chunk)
      ? [quote.chunk, ...[...haystack.keys()].filter((k) => k !== quote.chunk)]
      : [...haystack.keys()];

  for (const n of order) {
    const hay = haystack.get(n);
    if (hay && inChunk(hay)) {
      return { ok: true, lenient: true, chunk: n };
    }
  }

  const lp = parts.map(normLenient).filter(Boolean);
  const lenient = [...haystack.values()].some((h) => {
    const lh = normLenient(h);
    return lp.every((p) => lh.includes(p));
  });

  return { ok: false, lenient };
}
