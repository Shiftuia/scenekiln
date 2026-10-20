import { logLlmCompletion } from "./logging.js";
import type { LLMCompletionRequest } from "./provider.js";
import { ProviderCostError } from "../costs/provider-cost-error.js";
import { reportedUsdCost } from "../costs/money.js";

/**
 * Shared OpenAI-compatible chat-completions plumbing for the OpenRouter and
 * Groq providers: body construction (incl. structured outputs) and the
 * one-shot json_schema -> json_object fallback.
 */

export type ResponseFormatMode = "json_schema" | "json_object" | "none";

interface ChatCompletionResponse {
  choices?: { message?: { content?: string }; finish_reason?: string }[];
  /** OpenRouter always includes this now; Groq's chat endpoint doesn't document a cost field, so it stays undefined there. */
  usage?: { cost?: number };
}

const DEFAULT_TEMPERATURE = 0.4;

export function buildChatBody(
  model: string,
  request: LLMCompletionRequest,
  mode: ResponseFormatMode,
  opts: { supportsReasoning?: boolean; supportsProviderRouting?: boolean } = {},
): Record<string, unknown> {
  let system = request.system;
  if (mode === "json_object" && request.jsonSchema) {
    // The provider couldn't enforce the schema — paste it into the prompt so
    // the model still sees the exact shape we expect.
    system += `\n\nRespond with a single JSON object that conforms exactly to this JSON Schema (no markdown fences, no commentary):\n${JSON.stringify(request.jsonSchema.schema)}`;
  }
  const body: Record<string, unknown> = {
    model,
    messages: [
      { role: "system", content: system },
      { role: "user", content: request.userContent ?? request.user },
    ],
    temperature: request.temperature ?? DEFAULT_TEMPERATURE,
  };
  if (mode === "json_schema" && request.jsonSchema) {
    body.response_format = {
      type: "json_schema",
      json_schema: { name: request.jsonSchema.name, strict: true, schema: request.jsonSchema.schema },
    };
    if (opts.supportsProviderRouting) body.provider = { require_parameters: true };
  } else if (mode !== "none") {
    body.response_format = { type: "json_object" };
  }
  if (request.maxTokens) {
    body.max_tokens = request.maxTokens;
  }
  if (opts.supportsProviderRouting && request.openRouterUser) {
    body.user = request.openRouterUser;
  }
  if (opts.supportsReasoning && request.reasoningEffort) {
    body.reasoning = { effort: request.reasoningEffort };
  }
  return body;
}

/**
 * True when a provider error looks like "this model/provider does not accept
 * the response_format we sent" (an HTTP 4xx whose message mentions
 * response_format / json_schema / structured outputs) rather than a generic
 * failure. Only these trigger the json_object fallback.
 */
export function isResponseFormatRejection(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  if (!/\(4\d\d\)/.test(message)) return false;
  return /response[_ ]format|json[_ ]schema|structured[_ ]output|no endpoints found.*(?:parameter|support|handle)/i.test(message);
}

/**
 * True for an error worth retrying at the LLM-call level: a 429/5xx from
 * openrouter/client.ts's post()'s `OpenRouter request failed (NNN): ...`
 * shape, our own request-timeout message, or a raw network failure (fetch
 * rejecting before a status code exists at all, e.g. ECONNRESET/DNS). A 4xx
 * other than 429 is a request problem retrying can't fix (bad model id,
 * moderation, auth) — see isResponseFormatRejection for the one 4xx shape
 * that gets a *different* kind of retry (the json_object fallback).
 */
export function isTransientProviderError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  if (/\((?:429|5\d\d)\)/.test(message)) return true;
  if (/timed out after \d+s/.test(message)) return true;
  return /network|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ETIMEDOUT|fetch failed/i.test(message);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface TransientRetryOptions {
  /** Total attempts including the first — default 3 (2 retries). */
  maxAttempts?: number;
  /** Base backoff before jitter; attempt N waits baseDelayMs * 2^(N-1) plus up to baseDelayMs of jitter. */
  baseDelayMs?: number;
}

/** Retries a transient provider failure with exponential backoff + jitter, bounded by maxAttempts. Any other error (or the final attempt) is rethrown as-is. Logs each retry (never the final, rethrown failure — the caller's own error path logs that). */
async function withTransientRetry<T>(
  run: () => Promise<T>,
  onRetry: (attempt: number, err: unknown) => void,
  opts: TransientRetryOptions = {},
): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 500;
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      if (attempt >= maxAttempts || !isTransientProviderError(err)) throw err;
      onRetry(attempt, err);
      await sleep(baseDelayMs * 2 ** (attempt - 1) + Math.random() * baseDelayMs);
    }
  }
}

export function initialMode(request: LLMCompletionRequest): ResponseFormatMode {
  if (request.jsonSchema) return "json_schema";
  return request.jsonMode ? "json_object" : "none";
}

/** Parses a schema-constrained reply without trying to repair model output. */
export function parseJsonSchemaResponse(raw: string, schemaName: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${schemaName} returned invalid JSON despite the requested response schema: ${detail}`);
  }
}

/**
 * Runs one chat completion with logging and the structured-output fallback.
 * `send` posts a request body and returns the raw provider JSON.
 */
export async function completeChat(
  providerName: string,
  model: string,
  request: LLMCompletionRequest,
  send: (body: Record<string, unknown>) => Promise<unknown>,
  sensitiveValues: readonly string[],
  retryOpts?: TransientRetryOptions,
): Promise<string> {
  const redact = (err: unknown) =>
    sensitiveValues.reduce((m, v) => (v ? m.split(v).join("[REDACTED]") : m), err instanceof Error ? err.message : String(err)).slice(0, 300);

  const run = async (mode: ResponseFormatMode): Promise<string> => {
    const json = (await send(buildChatBody(model, request, mode, {
      supportsReasoning: providerName === "openrouter",
      supportsProviderRouting: providerName === "openrouter",
    }))) as ChatCompletionResponse;
    // usage.cost is present only when the provider actually billed and reported one — never invent a value when it's absent.
    const costUsd = reportedUsdCost(json.usage?.cost);
    request.onUsage?.({ model, costUsd, finishReason: json.choices?.[0]?.finish_reason });
    const content = json.choices?.[0]?.message?.content;
    if (!content) {
      throw new ProviderCostError(
        `${providerName === "groq" ? "Groq" : "OpenRouter"} response contained no message content`,
        model,
        costUsd,
      );
    }
    return content;
  };

  // Each response_format mode gets its own retry budget: a 503 on the
  // json_schema attempt retries as json_schema (the provider/model problem
  // is transient, not a schema-rejection), and if the schema itself then
  // gets rejected (isResponseFormatRejection, a different error shape), the
  // one-shot json_object fallback below gets its own retry budget too — a
  // transient failure must never be misread as "give up on structured
  // output entirely".
  const runWithRetry = (mode: ResponseFormatMode) =>
    withTransientRetry(
      () => run(mode),
      (attempt, err) =>
        console.warn(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            event: "llm.transient_retry",
            provider: providerName,
            model,
            mode,
            attempt,
            error: redact(err),
          }),
        ),
      retryOpts,
    );

  return logLlmCompletion(providerName, model, request, async () => {
    const mode = initialMode(request);
    try {
      return await runWithRetry(mode);
    } catch (err) {
      if (mode !== "json_schema" || !isResponseFormatRejection(err)) throw err;
      console.warn(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          event: "llm.schema_fallback",
          provider: providerName,
          model,
          schema: request.jsonSchema?.name,
          error: redact(err),
        }),
      );
      return runWithRetry("json_object");
    }
  }, sensitiveValues);
}
