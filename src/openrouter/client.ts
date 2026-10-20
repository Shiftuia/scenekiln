import { assertPaidCallsEnabled } from "../costs/paid-calls-guard.js";
import { config } from "../config.js";

/** Every body shape sent to OpenRouter carries `model` — used only to name the blocked call in the kill-switch error. */
function modelOf(body: unknown): string {
  return (body as { model?: string })?.model ?? "unknown";
}

const CHAT_COMPLETIONS_URL = "https://openrouter.ai/api/v1/chat/completions";
const IMAGES_URL = "https://openrouter.ai/api/v1/images";
const AUDIO_TRANSCRIPTIONS_URL = "https://openrouter.ai/api/v1/audio/transcriptions";
const AUDIO_SPEECH_URL = "https://openrouter.ai/api/v1/audio/speech";
const EMBEDDINGS_URL = "https://openrouter.ai/api/v1/embeddings";
const GENERATION_URL = "https://openrouter.ai/api/v1/generation";

// F13: provider fetches previously had no deadline at all — a stalled call
// delayed every later chunk indefinitely with no route back to a retryable
// state. 120s comfortably covers a slow transcription/analysis/image call
// under normal conditions while still eventually surfacing a FAILED chunk
// (with the existing retry-pill affordance) instead of hanging forever.
const REQUEST_TIMEOUT_MS = 120_000;
// OR-01/OR-10: the billed-cost readback is best-effort telemetry awaited
// inline by recap TTS — it gets a short deadline of its own.
const GENERATION_TIMEOUT_MS = 10_000;
const APP_URL = config.publicAppUrl;
const APP_TITLE = "SceneKiln";

function headers(apiKey: string): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
    "HTTP-Referer": APP_URL,
    "X-Title": APP_TITLE,
  };
}

/**
 * OR-01: one deadline for the whole call — fetch() resolves at the response
 * headers, so the timer must keep running through the body read too
 * (OpenRouter sends 200 + headers early and the body only when the model is
 * done). Any failure after the deadline fired maps to the "timed out after
 * Ns" message isTransientProviderError already retries.
 */
async function withDeadline<T>(timeoutMessage: string, timeoutMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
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

/** OR-09: an error body is read exactly once as text (a failed res.json() would consume it), then the provider's JSON error message is preferred if there is one. */
async function errorDetail(res: Response, signal: AbortSignal): Promise<string> {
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
  return text.slice(0, 300);
}

/** OR-07: a 200 whose body doesn't parse (truncated by a reset, HTML served with 200) is a provider error, not `undefined` handed to callers. "network" keeps it in the transient class so chat retries it like a 5xx. */
async function successJson(res: Response, signal: AbortSignal): Promise<unknown> {
  try {
    return await res.json();
  } catch (err) {
    if (signal.aborted) throw err;
    throw new Error(`OpenRouter returned invalid JSON in a ${res.status} response (network/truncated body): ${(err as Error)?.message ?? String(err)}`.slice(0, 800));
  }
}

async function post(url: string, apiKey: string, body: unknown): Promise<unknown> {
  if (!apiKey) {
    throw new Error("DND_HELPER_OPENROUTER_API_KEY is not set");
  }
  return withDeadline(`OpenRouter request timed out after ${REQUEST_TIMEOUT_MS / 1000}s`, REQUEST_TIMEOUT_MS, async (signal) => {
    const res = await fetch(url, {
      method: "POST",
      headers: headers(apiKey),
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok) {
      throw new Error(`OpenRouter request failed (${res.status}): ${await errorDetail(res, signal)}`.slice(0, 800));
    }
    const json = (await successJson(res, signal)) as { error?: { message?: string } } | null;
    if (json && typeof json === "object" && "error" in json && json.error) {
      throw new Error(`OpenRouter error: ${json.error.message}`);
    }
    return json;
  });
}

/**
 * Same deadline/error handling as post(), but for the speech endpoint which
 * returns raw audio bytes (not JSON) on success. Returns the buffer plus the
 * x-generation-id header, which is looked up afterwards via getGeneration()
 * for the actually-billed cost (grok/mai-voice-2 pricing isn't fixed enough
 * per-request to compute locally — see the recap decision doc §2).
 */
async function postAudio(url: string, apiKey: string, body: unknown): Promise<{ buffer: Buffer; contentType: string; generationId?: string }> {
  if (!apiKey) {
    throw new Error("DND_HELPER_OPENROUTER_API_KEY is not set");
  }
  return withDeadline(`OpenRouter request timed out after ${REQUEST_TIMEOUT_MS / 1000}s`, REQUEST_TIMEOUT_MS, async (signal) => {
    const res = await fetch(url, {
      method: "POST",
      headers: headers(apiKey),
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok) {
      throw new Error(`OpenRouter request failed (${res.status}): ${await errorDetail(res, signal)}`.slice(0, 800));
    }

    const arrayBuffer = await res.arrayBuffer();
    return {
      buffer: Buffer.from(arrayBuffer),
      contentType: res.headers.get("content-type") ?? "application/octet-stream",
      generationId: res.headers.get("x-generation-id") ?? undefined,
    };
  });
}

export interface GetGenerationOptions {
  /** Delays between retries in ms. Default: [500, 1000, 2000]. */
  pollDelaysMs?: readonly number[];
}

/**
 * OR-10: Polls the billed-cost readback for a generation id with backoff.
 * Returns undefined (never throws) — cost is telemetry, not a synthesis-blocking dependency.
 * Bounded by its own short deadline (body read included) so a stalled readback can't hold up recap TTS.
 * OpenRouter populates /generation stats asynchronously (often 404 for the first second or so),
 * so polling with backoff avoids recording null costs.
 */
async function getGeneration(apiKey: string, generationId: string, opts?: GetGenerationOptions): Promise<number | undefined> {
  const delays = opts?.pollDelaysMs ?? [500, 1000, 2000];
  try {
    return await withDeadline(`OpenRouter generation lookup timed out after ${GENERATION_TIMEOUT_MS / 1000}s`, GENERATION_TIMEOUT_MS, async (signal) => {
      for (let attempt = 0; attempt <= delays.length; attempt++) {
        if (signal.aborted) return undefined;
        try {
          const res = await fetch(`${GENERATION_URL}?id=${encodeURIComponent(generationId)}`, {
            headers: headers(apiKey),
            signal,
          });
          if (res.ok) {
            const json = (await res.json()) as { data?: { total_cost?: number; usage?: number } };
            const cost = json.data?.total_cost ?? json.data?.usage;
            if (typeof cost === "number") return cost;
          }
        } catch {
          if (signal.aborted) return undefined;
        }
        if (attempt < delays.length) {
          await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
        }
      }
      return undefined;
    });
  } catch {
    return undefined;
  }
}

/** Everything here is a thin wrapper — OpenRouter is our single entry point to every model. */
export const openRouterClient = {
  chatCompletion: async (apiKey: string, body: unknown) => {
    assertPaidCallsEnabled("openrouter", modelOf(body));
    return post(CHAT_COMPLETIONS_URL, apiKey, body);
  },
  generateImage: async (apiKey: string, body: unknown) => {
    assertPaidCallsEnabled("openrouter", modelOf(body));
    return post(IMAGES_URL, apiKey, body);
  },
  transcribeAudio: async (apiKey: string, body: unknown) => {
    assertPaidCallsEnabled("openrouter", modelOf(body));
    return post(AUDIO_TRANSCRIPTIONS_URL, apiKey, body);
  },
  /** Returns the raw audio Buffer plus the generation id (x-generation-id header) so cost can be looked up afterwards. */
  synthesizeSpeech: async (apiKey: string, body: unknown) => {
    assertPaidCallsEnabled("openrouter", modelOf(body));
    return postAudio(AUDIO_SPEECH_URL, apiKey, body);
  },
  createEmbeddings: async (apiKey: string, body: unknown) => {
    assertPaidCallsEnabled("openrouter", modelOf(body));
    return post(EMBEDDINGS_URL, apiKey, body);
  },
  /** Reads back billed cost for a completed generation (TTS, images, etc) — polled with backoff right after a synthesis call. Not gated: it is a free GET that only ever runs after a call the guard above already allowed. */
  getGenerationCost: (apiKey: string, generationId: string, opts?: GetGenerationOptions) => getGeneration(apiKey, generationId, opts),
};
