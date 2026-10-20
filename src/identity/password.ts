import { hash as argon2Hash, verify as argon2Verify } from "@node-rs/argon2";

/**
 * Argon2id parameters from the OWASP Password Storage Cheat Sheet's current
 * table (2nd row: m=19456 KiB / 19 MiB, t=2, p=1) — not bcrypt, not
 * hand-rolled. All three values are embedded in the stored PHC string
 * (`$argon2id$v=19$m=...,t=...,p=...$...`), so a future re-tuning never
 * breaks verification of hashes minted under today's parameters.
 */
const ARGON2_OPTIONS = { memoryCost: 19456, timeCost: 2, parallelism: 1 };

export async function hashPassword(password: string): Promise<string> {
  return argon2Hash(password, ARGON2_OPTIONS);
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  return argon2Verify(hash, password, ARGON2_OPTIONS);
}

/**
 * A hash of a password nobody will ever type, computed once and reused so a
 * login attempt against a nonexistent account or a password-less account
 * still pays the same argon2 verify cost as a real one — otherwise the
 * response-time gap alone tells an attacker whether an email is registered.
 */
let dummyHashPromise: Promise<string> | undefined;
function getDummyHash(): Promise<string> {
  if (!dummyHashPromise) dummyHashPromise = hashPassword(`dummy-${Math.random()}`);
  return dummyHashPromise;
}

/** Always does one real argon2 verify, so callers get uniform timing regardless of which branch (no account / no password set / wrong password) they're in. */
export async function verifyPasswordConstantTime(hash: string | null | undefined, password: string): Promise<boolean> {
  return argon2Verify(hash ?? (await getDummyHash()), password, ARGON2_OPTIONS);
}

export class PasswordPolicyError extends Error {}

/**
 * NIST SP 800-63B §5.1.1.2: length is the control that matters, not
 * composition. No uppercase/digit/symbol requirement, no forced periodic
 * rotation (there's no "password age" field anywhere in this schema) —
 * both are things NIST explicitly recommends dropping because they push
 * users toward predictable, weaker passwords. Min 8 (NIST's floor),
 * recommend 10+ via the UI hint (see the card), hard max 64 (also NIST —
 * bounds the request body and any downstream hash-input size, no more).
 */
export function validatePasswordPolicy(password: string): void {
  if (password.length < 8) throw new PasswordPolicyError("Password must be at least 8 characters.");
  if (password.length > 64) throw new PasswordPolicyError("Password must be at most 64 characters.");
}

export interface PwnedCheckResult {
  /** True only when the API was reachable AND the password appeared in a breach corpus. */
  pwned: boolean;
  /** How many times it appeared, when known. */
  count?: number;
  /** False when the API could not be reached/queried — callers must not treat this as "not pwned", only as "unknown". */
  checked: boolean;
}

/**
 * Have I Been Pwned Pwned Passwords, k-anonymity range query (see the
 * card): only the first 5 hex chars of the SHA-1 go over the network, the
 * full password/hash never does. Free, no API key. Fails OPEN — on any
 * network error or non-2xx, `checked: false` and registration/reset must
 * proceed rather than block on a third-party outage (the card's explicit
 * rule). 5s timeout so one slow DNS/TLS handshake can't stall the request.
 */
export async function checkPwnedPassword(password: string, opts: { timeoutMs?: number } = {}): Promise<PwnedCheckResult> {
  const { createHash } = await import("node:crypto");
  const sha1 = createHash("sha1").update(password, "utf8").digest("hex").toUpperCase();
  const prefix = sha1.slice(0, 5);
  const suffix = sha1.slice(5);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? 5000);
  try {
    const res = await fetch(`https://api.pwnedpasswords.com/range/${prefix}`, {
      headers: { "Add-Padding": "true" },
      signal: controller.signal,
    });
    if (!res.ok) return { pwned: false, checked: false };
    const body = await res.text();
    for (const line of body.split("\n")) {
      const [candidateSuffix, countStr] = line.trim().split(":");
      if (candidateSuffix === suffix) {
        const count = Number.parseInt(countStr, 10);
        return { pwned: count > 0, count, checked: true };
      }
    }
    return { pwned: false, checked: true };
  } catch {
    return { pwned: false, checked: false };
  } finally {
    clearTimeout(timeout);
  }
}
