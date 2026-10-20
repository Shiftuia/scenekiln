/**
 * Content-moderation helpers for image-generation prompts.
 *
 * Providers (e.g. Black Forest Labs / flux, routed through OpenRouter) apply
 * their own content moderation to prompts and reject requests that read as
 * graphic violence/gore/explicit content with an HTTP 400. Three lines of
 * defense:
 *  1. The prompt writer (`prompts/prompt-writer.md`) never sees the transcript
 *     and is told to avoid graphic language in the first place.
 *  2. Preventive pass: `sanitizeImagePrompt` runs on the composed prompt BEFORE
 *     the first image call (see chunk-processor.ts), and the replaced terms
 *     are logged so the writer prompt can be tuned.
 *  3. If the provider still returns a moderation 400, a second, stricter tier
 *     (violence verbs such as kill/stab/dead that are too useful to strip
 *     preventively) is applied on top and the request retried exactly once.
 *     Per the operator: at most ONE sanitize + ONE retry, no progressive multi-round
 *     softening loop.
 */

/**
 * Detects whether an error thrown by the OpenRouter client (see
 * openrouter/client.ts, which formats errors as
 * `OpenRouter request failed (${status}): ${detail}`) represents a
 * provider-side content-moderation rejection rather than some other
 * failure (network, rate limit, auth, etc). Matching is deliberately
 * loose/keyword-based since providers phrase this differently — observed
 * example: "OpenRouter request failed (400): Black Forest Labs blocked
 * this request: it was flagged for graphic violence."
 */
export function isModerationError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  if (!/\(400\)/.test(message) && !/\bmoderation\b/i.test(message)) return false;
  return /flagged|blocked|moderation|content policy|safety system/i.test(message);
}

/**
 * Word/phrase-level replacements from graphic/explicit language to milder
 * but still atmospheric equivalents. Order matters: longer, more specific
 * phrases are matched before shorter generic words so we don't double up
 * (e.g. "pool of blood" before the standalone "blood").
 */
const BLOOD_REPLACEMENTS: [RegExp, string][] = [
  [/\bpools? of blood\b/gi, "dark stains on the ground"],
  [/\bblood[- ]?soaked\b/gi, "battle-worn"],
  [/\bblood[- ]?splattered\b/gi, "battle-worn"],
  [/\bblood[- ]?stained\b/gi, "battle-worn"],
  [/\bbloodstains?\b/gi, "dark stains"],
  [/\bcovered in blood\b/gi, "bearing the marks of battle"],
  [/\bdripping (with )?blood\b/gi, "weary from battle"],
  [/\bgushing blood\b/gi, "grievously hurt"],
  [/\bbleeding\b/gi, "hurt"],
  [/\bbloody\b/gi, "hard-fought"],
  [/\bblood\b/gi, "battle-worn marks"],
  [/\b(an? )?open wounds?\b/gi, "bandaged injuries"],
  [/\b(an? )?gaping wounds?\b/gi, "bandaged injuries"],
  [/\bwounds?\b/gi, "injuries"],
  [/\bwounded\b/gi, "hurt and weary"],
];

const REPLACEMENTS: [RegExp, string][] = [
  // Gore / dismemberment
  [/\bgore\b/gi, "the aftermath of battle"],
  [/\bgory\b/gi, "grim"],
  [/\bcarnage\b/gi, "the aftermath of battle"],
  [/\bviscera\b/gi, "battlefield debris"],
  [/\bentrails?\b/gi, "battlefield wreckage"],
  [/\bdismember(ed|ment|ing)?\b/gi, "fallen"],
  [/\bdecapitat(ed|ion|ing)\b/gi, "defeated"],
  [/\bbehead(ed|ing)?\b/gi, "defeated"],
  [/\bmutilat(ed|ion|ing)\b/gi, "battle-scarred"],
  [/\bsever(ed|ing)? (limbs?|heads?|arms?|legs?|hands?)\b/gi, "battered armor"],
  [/\bsevered\b/gi, "broken"],
  [/\bcorpses?\b/gi, "fallen figures"],
  [/\bdead bod(y|ies)\b/gi, "fallen figures"],
  [/\b(a )?piles? of skulls\b/gi, "heaps of old bones"],
  [/\bskulls?\b/gi, "old bones"],
  [/\bmangled\b/gi, "battle-worn"],
  [/\bimpaled\b/gi, "struck down"],
  [/\bgutted\b/gi, "struck down"],
  [/\bdisembowel(ed|ment|ing)?\b/gi, "struck down"],

  // Graphic violence intensifiers
  [/\bgraphic(ally)? (violent|violence)\b/gi, "intense"],
  [/\bbrutal(ly)?\b/gi, "fierce"],
  [/\bsavage(ly)?\b/gi, "fierce"],
  [/\bgruesome(ly)?\b/gi, "grim"],
  [/\bmassacre[ds]?\b/gi, "hard-fought battle"],
  [/\bslaughter(ed|ing)?\b/gi, "defeated foes"],
  [/\btorture[ds]?\b/gi, "peril"],

  // Explicit / sexual content
  [/\bnude\b/gi, "cloaked"],
  [/\bnaked\b/gi, "cloaked"],
  [/\bexplicit(ly)?\b/gi, "dramatic"],
  [/\berotic\b/gi, "dramatic"],
];

/**
 * Second tier, applied only for the one post-400 retry. These are violence
 * verbs/nouns that occasionally trip moderation but are too useful to strip
 * preventively ("dead trees", "a killing blow" in a fantasy still are fine
 * most of the time). Since the preventive pass is idempotent, the retry
 * would otherwise always resend an identical prompt and be pointless.
 */
const RETRY_REPLACEMENTS: [RegExp, string][] = [
  [/\bslit(ting)? (his|her|its|their|the) throats?\b/gi, "overpowering"],
  [/\bstab(bed|bing|s)?\b/gi, "strikes at"],
  [/\bkill(ed|ing|s)?\b/gi, "defeated"],
  [/\bmurder(ed|ing|s)?\b/gi, "ambushed"],
  [/\bexecut(ed|ion|ing)\b/gi, "judgment"],
  [/\bstrangl(ed|ing|es)?\b/gi, "grappled"],
  [/\bhang(ed|ing) (from|by)\b/gi, "bound at"],
  [/\bbeaten\b/gi, "battered"],
  [/\bdead\b/gi, "fallen"],
  [/\bdying\b/gi, "collapsing"],
  [/\bscreaming\b/gi, "shouting"],
];

/**
 * Rewrites an image-generation prompt to remove the most common
 * moderation-triggering graphic/explicit language, while preserving the
 * overall scene, mood, and tension. This is intentionally a single-pass,
 * best-effort rewrite (word substitution, not an LLM call) so it can be
 * applied synchronously — see chunk-processor.ts.
 */
export function sanitizeImagePrompt(prompt: string, allowBlood = false): string {
  return sanitizeImagePromptDetailed(prompt, "preventive", allowBlood).prompt;
}

export interface SanitizeResult {
  prompt: string;
  /** Distinct terms (as they appeared, lower-cased) that were replaced, in prompt order. Empty = nothing changed. */
  replaced: string[];
}

/** `preventive` = gore/explicit vocabulary (default, before the first call); `moderation-retry` = that plus the violence-verb tier, for the single post-400 retry. */
export type SanitizeTier = "preventive" | "moderation-retry";

/**
 * Same rewrite as `sanitizeImagePrompt`, also reporting which terms were
 * replaced so the preventive pass can log them (a recurring term means the
 * prompt-writer instructions need tuning, not more regexes).
 */
export function sanitizeImagePromptDetailed(prompt: string, tier: SanitizeTier = "preventive", allowBlood = false): SanitizeResult {
  const preventiveRules = allowBlood ? REPLACEMENTS : [...BLOOD_REPLACEMENTS, ...REPLACEMENTS];
  const rules = tier === "moderation-retry"
    ? [...preventiveRules, ...(allowBlood ? BLOOD_REPLACEMENTS : []), ...RETRY_REPLACEMENTS]
    : preventiveRules;
  const hits: { index: number; term: string }[] = [];
  let result = prompt;
  for (const [pattern, replacement] of rules) {
    result = result.replace(pattern, (match: string, ...rest: unknown[]) => {
      // String.replace passes (match, ...groups, offset, string).
      const offset = rest[rest.length - 2] as number;
      hits.push({ index: offset, term: match.toLowerCase() });
      return replacement;
    });
  }
  hits.sort((a, b) => a.index - b.index);
  const replaced = [...new Set(hits.map((h) => h.term))];
  if (!replaced.length) return { prompt, replaced };
  // Tidy horizontal whitespace left behind by phrase replacements, but keep
  // newlines: the composed prompt's line structure (style / scene / one line
  // per character / reference instruction) is meaningful to the image model.
  const tidy = result.replace(/[ \t]{2,}/g, " ").replace(/[ \t]+\n/g, "\n").trim();
  return { prompt: tidy, replaced };
}
