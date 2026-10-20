import { config } from "../config.js";

/**
 * Thrown instead of making the call when config.paidCallsEnabled is false.
 * Carries which call was blocked so the caller/session log can say exactly
 * what was attempted and what flag to flip — this must never be a silent
 * no-op (see the 2026-09 incident: undetected spend for weeks) nor a
 * generic error that leaves someone guessing which env var to set.
 */
export class PaidCallsDisabledError extends Error {
  constructor(provider: string, model: string) {
    super(
      `Paid provider call blocked: ${provider} model "${model}". ` +
        `PAID_CALLS_ENABLED is not set to true — no real spend is possible until it is. ` +
        `Set PAID_CALLS_ENABLED=true (and restart) once you've decided this environment should be allowed to spend real money.`,
    );
    this.name = "PaidCallsDisabledError";
  }
}

/** Call at the top of every function that is about to hit a billed provider endpoint (OpenRouter, Groq, or any future one). */
export function assertPaidCallsEnabled(provider: string, model: string): void {
  if (!config.paidCallsEnabled) throw new PaidCallsDisabledError(provider, model);
}
