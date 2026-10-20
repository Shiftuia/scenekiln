import { MICROS_PER_USD } from "../billing/ledger.js";

/** Convert a provider's USD decimal to integer micro-dollars without binary multiplication. */
export function usdToMicros(value: number | string): number {
  if (typeof value === "number" && (!Number.isFinite(value) || value < 0)) throw new RangeError("USD must be finite and non-negative");
  const text = String(value);
  const match = /^(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);
  if (!match) throw new RangeError("USD must be a non-negative decimal");
  const digits = BigInt(`${match[1]}${match[2] ?? ""}`);
  const shift = Number(match[3] ?? 0) - (match[2]?.length ?? 0) + String(MICROS_PER_USD).length - 1;
  if (!Number.isSafeInteger(shift)) throw new RangeError("USD exponent is out of range");
  if (digits === 0n || shift < -String(digits).length) return 0;
  if (shift > 16) throw new RangeError("USD micros exceed safe integer range");
  const micros = shift >= 0 ? digits * 10n ** BigInt(shift) : (digits + 5n * 10n ** BigInt(-shift - 1)) / 10n ** BigInt(-shift);
  if (micros > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("USD micros exceed safe integer range");
  return Number(micros);
}

/** Quantize provider costs at ingress while legacy provider DTOs still expose USD numbers. */
export function reportedUsdCost(value: unknown): number | null {
  return typeof value === "number" ? usdToMicros(value) / MICROS_PER_USD : null;
}

export function parseMicros(value: string | number): number {
  const micros = Number(value);
  if (!Number.isSafeInteger(micros) || micros < 0 || !/^\d+$/.test(String(value))) throw new RangeError("USD micros must be a non-negative safe integer");
  return micros;
}

export function microsToUsdString(value: number): string {
  const micros = parseMicros(value);
  const dollars = Math.floor(micros / MICROS_PER_USD);
  const fraction = String(micros % MICROS_PER_USD).padStart(6, "0").replace(/0+$/, "");
  return fraction ? `${dollars}.${fraction}` : String(dollars);
}
