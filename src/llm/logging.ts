import { config } from "../config.js";
import type { LLMCompletionRequest } from "./provider.js";

interface LlmLogEntry {
  timestamp: string;
  event: "llm.request" | "llm.response" | "llm.error";
  requestId: string;
  provider: string;
  model: string;
  system?: string;
  user?: string;
  jsonMode?: boolean;
  response?: string;
  durationMs?: number;
  error?: string;
}

// Full system/user prompts and model responses carry the entire session
// transcript plus real player names. By default we only log a short preview
// of each — enough to eyeball what's happening without dumping family game
// conversations into plaintext docker logs. Set DEBUG_LLM_LOGGING=true to
// log full payloads when actively debugging a prompt/response issue.
const PREVIEW_LENGTH = 200;

function preview(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (config.debugLlmLogging || value.length <= PREVIEW_LENGTH) return value;
  return `${value.slice(0, PREVIEW_LENGTH)}… [truncated ${value.length - PREVIEW_LENGTH} chars; set DEBUG_LLM_LOGGING=true for full payload]`;
}

function write(entry: LlmLogEntry): void {
  const line = JSON.stringify(entry);
  if (entry.event === "llm.error") console.error(line);
  else console.info(line);
}

function redactError(error: unknown, sensitiveValues: readonly string[]): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const value of sensitiveValues) {
    if (value) message = message.split(value).join("[REDACTED]");
  }
  return message.replace(
    /(authorization\s*:\s*bearer\s+|bearer\s+|x-api-key\s*[:=]\s*|api[_-]?key\s*[:=]\s*)[^\s,;]+/gi,
    "$1[REDACTED]",
  );
}

export async function logLlmCompletion(
  provider: string,
  model: string,
  request: LLMCompletionRequest,
  complete: () => Promise<string>,
  sensitiveValues: readonly string[] = [],
): Promise<string> {
  const requestId = crypto.randomUUID();
  const startedAt = Date.now();
  write({
    timestamp: new Date().toISOString(),
    event: "llm.request",
    requestId,
    provider,
    model,
    system: preview(request.system),
    user: preview(request.user),
    jsonMode: request.jsonMode ?? false,
  });

  try {
    const response = await complete();
    write({
      timestamp: new Date().toISOString(),
      event: "llm.response",
      requestId,
      provider,
      model,
      response: preview(response),
      durationMs: Date.now() - startedAt,
    });
    return response;
  } catch (error) {
    write({
      timestamp: new Date().toISOString(),
      event: "llm.error",
      requestId,
      provider,
      model,
      durationMs: Date.now() - startedAt,
      error: redactError(error, sensitiveValues),
    });
    throw error;
  }
}
