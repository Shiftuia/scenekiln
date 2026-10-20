import type pg from "pg";

/**
 * Admin-editable billing rates (migration 0047): markupPercent for
 * platform-mode generations, byoFeePercent for BYO-key generations. Default
 * 25%/5% per the billing design doc (the operator's billing design note,
 * §1/§7.3) — these are the row's own DB defaults, read here only as a
 * fallback if the singleton row is somehow missing (should never happen
 * post-migration, but a reader must not throw on it).
 */
export interface PlatformBillingRates {
  markupPercent: number;
  byoFeePercent: number;
}

const FALLBACK_RATES: PlatformBillingRates = { markupPercent: 25, byoFeePercent: 5 };

/** 60s TTL (mirrors SettingsStore's own poll-fallback cadence) — the public pricing endpoint reads this every request, so a bare per-request query would be wasteful; an admin rate edit is visible everywhere within one TTL window without needing the NOTIFY/LISTEN machinery app_settings uses for its own faster-moving fields. */
const CACHE_TTL_MS = 60_000;

export class PlatformBillingSettings {
  private cached?: { rates: PlatformBillingRates; expiresAt: number };

  constructor(private readonly pool: pg.Pool) {}

  async get(): Promise<PlatformBillingRates> {
    if (this.cached && this.cached.expiresAt > Date.now()) return this.cached.rates;
    const result = await this.pool.query<{ markup_percent: string; byo_fee_percent: string }>(
      "SELECT markup_percent, byo_fee_percent FROM platform_billing_settings WHERE id = 1",
    );
    const rates = result.rows[0]
      ? { markupPercent: Number(result.rows[0].markup_percent), byoFeePercent: Number(result.rows[0].byo_fee_percent) }
      : FALLBACK_RATES;
    this.cached = { rates, expiresAt: Date.now() + CACHE_TTL_MS };
    return rates;
  }

  /** Admin update — validated non-negative finite percentages. Invalidates the cache immediately so a follow-up read (including this same admin re-checking the pricing page) never serves a stale value for the remaining TTL window. */
  async update(patch: Partial<PlatformBillingRates>): Promise<PlatformBillingRates> {
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined && (!Number.isFinite(value) || value < 0)) throw new Error(`${key} must be a non-negative finite number`);
    }
    const current = await this.get();
    const next: PlatformBillingRates = { ...current, ...patch };
    await this.pool.query(
      "UPDATE platform_billing_settings SET markup_percent = $1, byo_fee_percent = $2, updated_at = now() WHERE id = 1",
      [next.markupPercent, next.byoFeePercent],
    );
    this.cached = { rates: next, expiresAt: Date.now() + CACHE_TTL_MS };
    return next;
  }
}
