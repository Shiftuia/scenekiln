import { z } from "zod";
import { extractJsonObject } from "./scene-state.js";

/** One missing/invalid field from a failed zod parse, in a form usable for logging without re-deriving zod's own path syntax. */
function describeIssues(issues: z.ZodIssue[]): string {
  return issues.map((i) => `- ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n");
}

export interface StructuredRepairResult<T> {
  value: T;
  /** True once validation only succeeded after lenientCoerce filled in defaults for one or more fields. */
  lenient: boolean;
  /**
   * Count of zod issues that lenientCoerce had to paper over — 0 when the raw
   * response validated as-is. Logged as a metric so a model that starts
   * dropping fields en masse is visible before it fails chunks outright.
   * When `truncated` is true and no other issue was found (the cut-off JSON
   * still happened to close cleanly, e.g. right after a completed array),
   * this is bumped to at least 1 so a truncated response is never silently
   * indistinguishable from a clean one in this metric (§1).
   */
  defaultedFieldCount: number;
  /** True when the provider reported finish_reason "length" for this call — the response was cut off by the token cap, not a content/schema problem. See maxTokens's doc comment (provider.ts) and story.stage.ts's history (§1). */
  truncated: boolean;
  /** Field paths (zod dot-notation) that lenientCoerce had to default — same set `defaultedFieldCount` counts, kept as a list so a UI can say which fields rather than just how many (§3). Includes a synthetic "(truncated response)" entry when `truncated` added to the count with no underlying zod issue. Empty when defaultedFieldCount is 0. */
  defaultedFields: string[];
}

/**
 * Parses a model's raw structured-output response against `schema`: a plain
 * parse first, then — if that fails — deterministic lenient coercion (the
 * caller fills in sensible defaults for non-critical fields, no network
 * call) before giving up with a clear error (§3 rev2).
 *
 * A second "repair" call to the model that used to sit between these two
 * steps was removed by design: a model that systematically drops the same
 * field would otherwise pay for and fail on *every* chunk twice over, for
 * no better odds of success. Retries belong at the transport level only
 * (withTransientRetry in chat-body.ts, for 429/5xx/timeout) — a schema
 * mismatch is a content problem a repeat call rarely fixes.
 */
export async function parseStructuredOutput<S extends z.ZodTypeAny>(opts: {
  raw: string;
  schemaName: string;
  schema: S;
  /** Fills in sensible defaults for non-critical fields on the best-available candidate object. Returning the input unchanged if nothing can be salvaged is fine — the final schema.safeParse will then fail and the whole call reports a clear reason. */
  lenientCoerce: (candidate: unknown, issues: z.ZodIssue[]) => unknown;
  /** The provider's finish_reason for this call, when known — "length" means the response was cut off by maxTokens, never a repeat-call target (see module doc comment). Absent/undefined when the caller's provider doesn't report one. */
  finishReason?: string;
}): Promise<StructuredRepairResult<z.output<S>>> {
  const truncated = opts.finishReason === "length";
  if (truncated) {
    console.warn(JSON.stringify({ timestamp: new Date().toISOString(), event: "llm.response_truncated", schema: opts.schemaName }));
  }
  const firstCandidate = tryExtract(opts.raw, opts.schemaName);
  const first = firstCandidate.ok ? opts.schema.safeParse(firstCandidate.value) : undefined;
  if (first?.success) return { value: first.data, lenient: false, defaultedFieldCount: truncated ? 1 : 0, truncated, defaultedFields: truncated ? ["(truncated response)"] : [] };
  const firstIssues = first && !first.success ? first.error.issues : [];
  const issuePaths = firstIssues.map((i) => i.path.join(".") || "(root)");

  const lenient = opts.lenientCoerce(firstCandidate.ok ? firstCandidate.value : undefined, firstIssues);
  const second = opts.schema.safeParse(lenient);
  if (second.success) {
    const defaultedFields = issuePaths.length > 0 || !truncated ? issuePaths : ["(truncated response)"];
    const defaultedFieldCount = Math.max(firstIssues.length, truncated ? 1 : 0);
    console.warn(JSON.stringify({ timestamp: new Date().toISOString(), event: "llm.structured_repair.lenient", schema: opts.schemaName, defaultedFieldCount, truncated, issues: issuePaths }));
    return { value: second.data, lenient: true, defaultedFieldCount, truncated, defaultedFields };
  }
  throw new Error(`${opts.schemaName}: response still invalid after lenient coercion:\n${describeIssues(second.error.issues)}`);
}

function tryExtract(raw: string, what: string): { ok: true; value: unknown } | { ok: false; error: unknown } {
  try {
    return { ok: true, value: extractJsonObject(raw, what) };
  } catch (err) {
    return { ok: false, error: err };
  }
}
