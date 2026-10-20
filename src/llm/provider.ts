export interface LLMCompletionRequest {
  system: string;
  user: string;
  /** Optional OpenAI-compatible user content, e.g. text plus an image_url part. `user` remains the loggable text representation. */
  userContent?: unknown;
  /** Ask the provider to constrain output to a JSON object, when supported. */
  jsonMode?: boolean;
  /**
   * Structured output: ask the provider for `response_format: json_schema`
   * (strict) with this schema. Implies jsonMode. Providers that reject
   * json_schema for the chosen model fall back once to json_object with the
   * schema pasted into the system prompt — see src/llm/chat-body.ts.
   */
  jsonSchema?: { name: string; schema: Record<string, unknown> };
  /** Per-call model override (e.g. analyst vs prompt-writer model); defaults to the provider's configured model. */
  model?: string;
  /** Stable pseudonymous account identifier for OpenRouter's `user` field. */
  openRouterUser?: string;
  /** Sampling temperature; provider default (0.4) when unset. */
  temperature?: number;
  /**
   * Reasoning budget hint for models that think before answering (OpenRouter
   * `reasoning.effort`). Hidden reasoning tokens count against maxTokens, so a
   * thinking model with the default effort can truncate a structured JSON
   * answer mid-string; "minimal" disables it where the model allows. Groq
   * ignores this.
   */
  reasoningEffort?: "minimal" | "low" | "medium" | "high";
  /**
   * Upper bound on completion tokens. Callers producing sizeable structured
   * JSON (e.g. scene analysis, with a long image_prompt field) should set
   * this explicitly — leaving it unset lets some OpenRouter-routed backends
   * fall back to a low provider-side default that silently truncates the
   * response mid-JSON (seen in practice: cut off mid-string with no error,
   * only a downstream JSON.parse failure).
   */
  maxTokens?: number;
  /**
   * Cost-capture hook: invoked once per call attempt (success or failure)
   * with the model id actually used and OpenRouter's real billed
   * `usage.cost`. `costUsd: null` means the provider didn't report a cost
   * for this call (unknown) — never a price-list estimate, and never
   * conflated with `0` (confirmed free). Optional so every existing test
   * fake that returns a plain string keeps working unchanged.
   */
  onUsage?: (info: { model: string; costUsd: number | null; finishReason?: string }) => void;
  /**
   * Caller-controlled transient-retry budget for this call (see chat-body.ts's
   * withTransientRetry). Set `{ maxAttempts: 1 }` when the caller already owns
   * its own 429/5xx retry (e.g. fact-extraction's withTransportRetry) — leaving
   * both layers active double-retries and desyncs each layer's own attempt
   * accounting/backoff. Unset uses completeChat's default (3 attempts).
   */
  retryOpts?: { maxAttempts?: number; baseDelayMs?: number };
}

export interface LLMProvider {
  /** Single-shot text completion. Returns the raw text/JSON string from the model. */
  complete(request: LLMCompletionRequest): Promise<string>;
}
