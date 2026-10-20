import { assertPaidCallsEnabled } from "../costs/paid-calls-guard.js";

/** The chat body carries `model`; the transcription form field does too — used only to name the blocked call in the kill-switch error. */
function modelOfBody(body: unknown): string {
  return (body as { model?: string })?.model ?? "unknown";
}

const CHAT_COMPLETIONS_URL = "https://api.groq.com/openai/v1/chat/completions";
const AUDIO_TRANSCRIPTIONS_URL = "https://api.groq.com/openai/v1/audio/transcriptions";

// F13: same reasoning as the OpenRouter client — a stalled Groq call must not
// block the sequential processing queue forever.
const REQUEST_TIMEOUT_MS = 120_000;

function jsonHeaders(apiKey: string): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };
}

/**
 * OR-01: one deadline for the whole call — fetch() resolves at the response
 * headers, so the timer keeps running through the body read too. Any failure
 * after the deadline fired maps to the "timed out after Ns" message
 * isTransientProviderError already retries.
 */
async function withDeadline<T>(timeoutMessage: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await run(controller.signal);
  } catch (err) {
    if (controller.signal.aborted || (err as Error)?.name === "AbortError" || (err as Error)?.name === "TimeoutError") {
      throw new Error(timeoutMessage);
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

/** OR-09: read the error body once as text (a failed res.json() would consume it), preferring the provider's JSON error message when there is one. */
async function parseErrorDetail(res: Response, signal: AbortSignal): Promise<string> {
  const text = await res.text().catch((err: unknown) => {
    if (signal.aborted) throw err;
    return "";
  });
  try {
    const json = JSON.parse(text) as { error?: { message?: string } } | undefined;
    if (json?.error?.message) return json.error.message;
  } catch {
    // non-JSON error body (HTML from a proxy, plain text) — use it as-is
  }
  return text.slice(0, 300) || res.statusText;
}

/** OR-07: a 200 whose body doesn't parse is a provider error, not a raw SyntaxError. "network" keeps it in the transient class so chat retries it like a 5xx. */
async function successJson(res: Response, signal: AbortSignal): Promise<unknown> {
  try {
    return await res.json();
  } catch (err) {
    if (signal.aborted) throw err;
    throw new Error(`Groq returned invalid JSON in a ${res.status} response (network/truncated body): ${(err as Error)?.message ?? String(err)}`.slice(0, 800));
  }
}

async function postJson(apiKey: string, body: unknown): Promise<unknown> {
  if (!apiKey) {
    throw new Error("DND_HELPER_GROQ_API_KEY is not set");
  }
  return withDeadline(`Groq request timed out after ${REQUEST_TIMEOUT_MS / 1000}s`, async (signal) => {
    const res = await fetch(CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: jsonHeaders(apiKey),
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok) {
      throw new Error(`Groq request failed (${res.status}): ${await parseErrorDetail(res, signal)}`.slice(0, 800));
    }
    const json = await successJson(res, signal);
    if (json && typeof json === "object" && "error" in json && (json as { error?: unknown }).error) {
      throw new Error(`Groq error: ${JSON.stringify((json as { error: unknown }).error)}`);
    }
    return json;
  });
}

/**
 * Groq's audio transcription endpoint is OpenAI-compatible but takes a
 * multipart form upload (file field) rather than base64 JSON, unlike the
 * OpenRouter chat/completions-shaped path.
 */
async function postAudio(apiKey: string, form: FormData): Promise<unknown> {
  if (!apiKey) {
    throw new Error("DND_HELPER_GROQ_API_KEY is not set");
  }
  return withDeadline(`Groq transcription request timed out after ${REQUEST_TIMEOUT_MS / 1000}s`, async (signal) => {
    const res = await fetch(AUDIO_TRANSCRIPTIONS_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal,
    });

    if (!res.ok) {
      throw new Error(`Groq transcription request failed (${res.status}): ${await parseErrorDetail(res, signal)}`.slice(0, 800));
    }
    return successJson(res, signal);
  });
}

export const groqClient = {
  chatCompletion: async (apiKey: string, body: unknown) => {
    assertPaidCallsEnabled("groq", modelOfBody(body));
    return postJson(apiKey, body);
  },
  transcribeAudio: async (apiKey: string, form: FormData) => {
    assertPaidCallsEnabled("groq", String(form.get("model") ?? "unknown"));
    return postAudio(apiKey, form);
  },
};
