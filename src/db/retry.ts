/**
 * Small retry-with-backoff helper for DB writes that must never throw and
 * crash the caller (design doc §8 risk 2: losing the Postgres connection
 * mid-chunk must never lose already-written audio, and a chunk metadata
 * write failure must retry with backoff rather than aborting the whole
 * session/recording). Callers are expected to log-and-continue on final
 * failure — see SessionManager's `schedule()`.
 */
export interface RetryOptions {
  /** Total attempts including the first try. Default 4. */
  attempts?: number;
  /** Base delay in ms; doubles each retry (100, 200, 400, ...). Default 100. */
  baseDelayMs?: number;
  /** Called after every failed attempt (including the last). */
  onError?: (err: unknown, attempt: number) => void;
  /** Test seam: replaces the real timer so retry tests don't have to wait. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const attempts = opts.attempts ?? 4;
  const baseDelayMs = opts.baseDelayMs ?? 100;
  const sleep = opts.sleep ?? defaultSleep;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      opts.onError?.(err, attempt);
      if (attempt < attempts) await sleep(baseDelayMs * 2 ** (attempt - 1));
    }
  }
  throw lastErr;
}
