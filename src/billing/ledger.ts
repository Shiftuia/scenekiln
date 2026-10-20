import type pg from "pg";

export const MICROS_PER_USD = 1_000_000;

type LedgerReason = "promo_grant" | "promo_expired" | "generation_debit" | "generation_reserve" | "generation_release" | "topup" | "admin_adjust";

type LedgerRow = {
  id: string;
  account_id: string;
  delta_micros_usd: string;
  reason: LedgerReason;
  meta: Record<string, unknown>;
  created_at: Date;
};

type PromoGrant = LedgerRow & { expiresAt?: string };

export interface PromoGrantInput {
  accountId: number;
  amountMicrosUsd: number;
  reason: string;
  issuedByAccountId: number;
  idempotencyKey: string;
  expiresAt?: string;
}

export interface LedgerEntry {
  id: string;
  deltaMicrosUsd: number;
  reason: LedgerReason;
  meta: Record<string, unknown>;
  createdAt: string;
}

export class InsufficientBalanceError extends Error {
  constructor(message = "insufficient balance for this generation — top up or wait for available credits") {
    super(message);
  }
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive safe integer`);
}

function parseAllocations(meta: Record<string, unknown>): { grantId: string; amountMicrosUsd: number }[] {
  const allocations = meta.promoAllocations;
  if (!Array.isArray(allocations)) return [];
  return allocations.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const value = item as Record<string, unknown>;
    return typeof value.grantId === "string" && Number.isSafeInteger(value.amountMicrosUsd) && (value.amountMicrosUsd as number) > 0
      ? [{ grantId: value.grantId, amountMicrosUsd: value.amountMicrosUsd as number }]
      : [];
  });
}

export class BillingLedger {
  constructor(private readonly pool: pg.Pool) {}

  async grantPromo(input: PromoGrantInput): Promise<LedgerEntry> {
    assertPositiveInteger(input.amountMicrosUsd, "amountMicrosUsd");
    const reason = input.reason.trim();
    if (!reason) throw new Error("reason is required");
    const idempotencyKey = input.idempotencyKey.trim();
    if (!idempotencyKey) throw new Error("idempotencyKey is required");
    const externalRef = `promo_grant:${input.issuedByAccountId}:${input.accountId}:${idempotencyKey}`;
    const expiresAt = input.expiresAt ? new Date(input.expiresAt) : undefined;
    if (expiresAt && Number.isNaN(expiresAt.valueOf())) throw new Error("expiresAt must be an ISO date");

    return this.withAccountLock(input.accountId, async (client) => {
      const account = await client.query("SELECT id FROM accounts WHERE id = $1", [input.accountId]);
      if (!account.rowCount) throw new Error("account not found");
      const existing = await this.entryByExternalRefLocked(client, externalRef);
      if (existing) {
        if (existing.deltaMicrosUsd !== input.amountMicrosUsd || existing.meta.reason !== reason) throw new Error("idempotency key was already used with different grant details");
        return existing;
      }
      const entry = await this.applyLedgerEntry(client, input.accountId, input.amountMicrosUsd, "promo_grant", externalRef, {
        issuedByAccountId: input.issuedByAccountId,
        reason,
        ...(expiresAt ? { expiresAt: expiresAt.toISOString() } : {}),
      });
      const resultingBalance = await this.balanceLocked(client, input.accountId);
      await this.insertAudit(client, {
        actorAccountId: input.issuedByAccountId,
        targetAccountId: input.accountId,
        action: "credit.promo_grant",
        amountMicrosUsd: input.amountMicrosUsd,
        reason,
        resultingBalanceMicrosUsd: resultingBalance,
      });
      return entry;
    });
  }

  async debit(accountId: number, amountMicrosUsd: number, externalRef: string, meta: Record<string, unknown> = {}): Promise<LedgerEntry> {
    assertPositiveInteger(amountMicrosUsd, "amountMicrosUsd");
    if (!externalRef.trim()) throw new Error("externalRef is required");
    return this.withAccountLock(accountId, async (client) => {
      await this.expirePromotionsLocked(client, accountId, new Date());
      const balance = await this.balanceLocked(client, accountId);
      if (balance < amountMicrosUsd) throw new InsufficientBalanceError();
      const allocations = await this.promoAllocationsLocked(client, accountId, amountMicrosUsd);
      return this.applyLedgerEntry(client, accountId, -amountMicrosUsd, "generation_debit", externalRef, {
        ...meta,
        ...(allocations.length ? { promoAllocations: allocations } : {}),
      });
    });
  }

  /**
   * Admin console (the admin console work): a signed balance correction by a platform
   * admin, with a mandatory reason and its own audit row — the counterpart
   * to grantPromo() for non-promotional adjustments (refunds, goodwill
   * credits, manual debits to correct a billing mistake). Idempotent on
   * idempotencyKey like grantPromo/debit/reserve.
   */
  async adminAdjust(input: { accountId: number; deltaMicrosUsd: number; reason: string; actorAccountId: number; idempotencyKey: string }): Promise<LedgerEntry> {
    if (!Number.isSafeInteger(input.deltaMicrosUsd) || input.deltaMicrosUsd === 0) throw new Error("deltaMicrosUsd must be a non-zero safe integer");
    const reason = input.reason.trim();
    if (!reason) throw new Error("reason is required");
    const idempotencyKey = input.idempotencyKey.trim();
    if (!idempotencyKey) throw new Error("idempotencyKey is required");
    const externalRef = `admin_adjust:${input.actorAccountId}:${input.accountId}:${idempotencyKey}`;
    return this.withAccountLock(input.accountId, async (client) => {
      const account = await client.query("SELECT id FROM accounts WHERE id = $1", [input.accountId]);
      if (!account.rowCount) throw new Error("account not found");
      const existing = await this.entryByExternalRefLocked(client, externalRef);
      if (existing) {
        if (existing.deltaMicrosUsd !== input.deltaMicrosUsd || existing.meta.reason !== reason) throw new Error("idempotency key was already used with different adjustment details");
        return existing;
      }
      const entry = await this.applyLedgerEntry(client, input.accountId, input.deltaMicrosUsd, "admin_adjust", externalRef, {
        actorAccountId: input.actorAccountId,
        reason,
      });
      const resultingBalance = await this.balanceLocked(client, input.accountId);
      await this.insertAudit(client, {
        actorAccountId: input.actorAccountId,
        targetAccountId: input.accountId,
        action: "credit.admin_adjust",
        amountMicrosUsd: input.deltaMicrosUsd,
        reason,
        resultingBalanceMicrosUsd: resultingBalance,
      });
      return entry;
    });
  }

  /**
   * Reserves a conservative estimate of a provider call's cost BEFORE the
   * call is made (chunk-processor's "gate before spend"), so a call that
   * would push the account negative is never even attempted. Idempotent on
   * externalRef like debit()/grantPromo() — a retried reserve for the same
   * call returns the original entry instead of double-reserving.
   */
  async reserve(accountId: number, amountMicrosUsd: number, externalRef: string, meta: Record<string, unknown> = {}): Promise<LedgerEntry> {
    assertPositiveInteger(amountMicrosUsd, "amountMicrosUsd");
    if (!externalRef.trim()) throw new Error("externalRef is required");
    return this.withAccountLock(accountId, async (client) => {
      const existing = await this.entryByExternalRefLocked(client, externalRef);
      if (existing) return existing;
      await this.expirePromotionsLocked(client, accountId, new Date());
      const balance = await this.balanceLocked(client, accountId);
      if (balance < amountMicrosUsd) throw new InsufficientBalanceError();
      return this.applyLedgerEntry(client, accountId, -amountMicrosUsd, "generation_reserve", externalRef, meta);
    });
  }

  /**
   * Settles a reserve against the provider's actual billed cost: releases
   * the unused portion of the reserve back to the balance, or — on the rare
   * occasion the real cost exceeds the reserve — debits the shortfall (the
   * call already happened and was already paid for upstream; the account is
   * allowed to go negative here rather than lose track of real spend).
   * Idempotent per reserveExternalRef (a retried settle is a no-op).
   */
  async settle(accountId: number, reserveExternalRef: string, actualAmountMicrosUsd: number, meta: Record<string, unknown> = {}): Promise<LedgerEntry | undefined> {
    if (!Number.isSafeInteger(actualAmountMicrosUsd) || actualAmountMicrosUsd < 0) throw new Error("actualAmountMicrosUsd must be a non-negative safe integer");
    const settleRef = `${reserveExternalRef}:settle`;
    return this.withAccountLock(accountId, async (client) => {
      const existingSettle = await this.entryByExternalRefLocked(client, settleRef);
      if (existingSettle) return existingSettle;
      const reserveEntry = await this.entryByExternalRefLocked(client, reserveExternalRef);
      if (!reserveEntry) throw new Error(`no reserve found for externalRef ${reserveExternalRef}`);
      const reserved = -reserveEntry.deltaMicrosUsd;
      const diff = reserved - actualAmountMicrosUsd;
      const allocations = actualAmountMicrosUsd > 0
        ? await this.promoAllocationsLocked(client, accountId, actualAmountMicrosUsd)
        : [];
      const settleMeta = {
        ...meta,
        ...(allocations.length ? { promoAllocations: allocations } : {}),
      };
      if (diff === 0) {
        return this.applyLedgerEntry(client, accountId, 0, "generation_release", settleRef, settleMeta);
      }
      return diff > 0
        ? this.applyLedgerEntry(client, accountId, diff, "generation_release", settleRef, settleMeta)
        : this.applyLedgerEntry(client, accountId, diff, "generation_debit", settleRef, settleMeta);
    });
  }

  /** Releases an entire unused reserve (the provider call never happened — insufficient balance, or the stage was skipped). Idempotent per reserveExternalRef. */
  async release(accountId: number, reserveExternalRef: string, meta: Record<string, unknown> = {}): Promise<LedgerEntry | undefined> {
    return this.settle(accountId, reserveExternalRef, 0, meta);
  }

  /**
   * F4 (code review ADR §3.1): a reserve whose caller crashed
   * (SIGKILL) between reserve() and settle() would otherwise sit on the
   * account's balance forever — nothing else ever calls settle() for it.
   * Finds every generation_reserve row older than olderThanMinutes with no
   * matching `<ref>:settle` row yet, and releases each one back to the
   * balance. Safe to run repeatedly/concurrently: release() is idempotent
   * per ref, so a reserve that gets a real settle() between this query and
   * the release() call below is a no-op, not a double-release.
   *
   * Migration 0053 permits zero-delta generation_release marker rows so
   * exact-match settlements (diff === 0) write a `:settle` row and are never
   * swept.
   */
  async sweepHangingReserves(olderThanMinutes: number): Promise<number> {
    const hanging = await this.pool.query<{ account_id: string; external_ref: string }>(
      `SELECT r.account_id, r.external_ref FROM billing_transactions r
       WHERE r.reason = 'generation_reserve'
         AND r.created_at < now() - ($1 || ' minutes')::interval
         AND NOT EXISTS (SELECT 1 FROM billing_transactions s WHERE s.external_ref = r.external_ref || ':settle')`,
      [olderThanMinutes],
    );
    for (const row of hanging.rows) {
      await this.release(Number(row.account_id), row.external_ref, { sweptHanging: true });
    }
    return hanging.rowCount ?? 0;
  }

  async expirePromotions(accountId: number, now = new Date()): Promise<LedgerEntry[]> {
    return this.withAccountLock(accountId, (client) => this.expirePromotionsLocked(client, accountId, now));
  }

  async entries(accountId: number): Promise<LedgerEntry[]> {
    await this.expirePromotions(accountId);
    const result = await this.pool.query<LedgerRow>(
      "SELECT id, account_id, delta_micros_usd, reason, meta, created_at FROM billing_transactions WHERE account_id = $1 ORDER BY created_at DESC, id DESC",
      [accountId],
    );
    return result.rows.map(toEntry);
  }

  async isPlatformAdmin(accountId: number): Promise<boolean> {
    const result = await this.pool.query<{ role: string }>("SELECT role FROM accounts WHERE id = $1", [accountId]);
    return result.rows[0]?.role === "platform_admin";
  }

  /** General-purpose admin-action journal entry (impersonation start/end, campaign deletion, etc) — same `audit` table as insertAudit, but callable outside a ledger-mutating transaction and not restricted to the two balance-mutation actions. Every admin-console tool writes one of these per action (card's own discipline rule). */
  async logAdminAction(params: { actorAccountId: number; targetAccountId?: number | null; campaignId?: string | null; action: string; reason: string; amountMicrosUsd?: number | null }): Promise<void> {
    await this.pool.query(
      `INSERT INTO audit (actor_account_id, target_account_id, campaign_id, action, amount_micros_usd, reason, resulting_balance_micros_usd)
       VALUES ($1, $2, $3, $4, $5, $6, NULL)`,
      [params.actorAccountId, params.targetAccountId ?? null, params.campaignId ?? null, params.action, params.amountMicrosUsd ?? null, params.reason],
    );
  }

  /** Recent admin-action journal, newest first — the "each entry: who, on whom/what, when, why" view the admin console reads. */
  async auditLog(limit = 200): Promise<{ id: string; actorAccountId: number | null; targetAccountId: number | null; campaignId: string | null; action: string; amountMicrosUsd: number | null; reason: string | null; resultingBalanceMicrosUsd: number | null; createdAt: string }[]> {
    const result = await this.pool.query<{ id: string; actor_account_id: string | null; target_account_id: string | null; campaign_id: string | null; action: string; amount_micros_usd: string | null; reason: string | null; resulting_balance_micros_usd: string | null; created_at: Date }>(
      "SELECT id, actor_account_id, target_account_id, campaign_id, action, amount_micros_usd, reason, resulting_balance_micros_usd, created_at FROM audit ORDER BY created_at DESC, id DESC LIMIT $1",
      [limit],
    );
    return result.rows.map((row) => ({
      id: row.id,
      actorAccountId: row.actor_account_id === null ? null : Number(row.actor_account_id),
      targetAccountId: row.target_account_id === null ? null : Number(row.target_account_id),
      campaignId: row.campaign_id,
      action: row.action,
      amountMicrosUsd: row.amount_micros_usd === null ? null : Number(row.amount_micros_usd),
      reason: row.reason,
      resultingBalanceMicrosUsd: row.resulting_balance_micros_usd === null ? null : Number(row.resulting_balance_micros_usd),
      createdAt: row.created_at.toISOString(),
    }));
  }

  private async withAccountLock<T>(accountId: number, action: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("INSERT INTO account_balance (account_id) VALUES ($1) ON CONFLICT (account_id) DO NOTHING", [accountId]);
      await client.query("SELECT account_id FROM account_balance WHERE account_id = $1 FOR UPDATE", [accountId]);
      const result = await action(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  private async entryByExternalRefLocked(client: pg.PoolClient, externalRef: string): Promise<LedgerEntry | undefined> {
    const result = await client.query<LedgerRow>(
      "SELECT id, account_id, delta_micros_usd, reason, meta, created_at FROM billing_transactions WHERE external_ref = $1 FOR UPDATE",
      [externalRef],
    );
    return result.rows[0] ? toEntry(result.rows[0]) : undefined;
  }

  private async balanceLocked(client: pg.PoolClient, accountId: number): Promise<number> {
    const result = await client.query<{ balance_micros_usd: string }>("SELECT balance_micros_usd FROM account_balance WHERE account_id = $1 FOR UPDATE", [accountId]);
    return Number(result.rows[0]?.balance_micros_usd ?? 0);
  }

  private async applyLedgerEntry(client: pg.PoolClient, accountId: number, deltaMicrosUsd: number, reason: LedgerReason, externalRef: string | null, meta: Record<string, unknown>): Promise<LedgerEntry> {
    const inserted = await client.query<LedgerRow>(
      `INSERT INTO billing_transactions (account_id, delta_micros_usd, reason, external_ref, meta)
       VALUES ($1, $2, $3, $4, $5) RETURNING id, account_id, delta_micros_usd, reason, meta, created_at`,
      [accountId, deltaMicrosUsd, reason, externalRef, meta],
    );
    await client.query(
      "UPDATE account_balance SET balance_micros_usd = balance_micros_usd + $2, updated_at = now() WHERE account_id = $1",
      [accountId, deltaMicrosUsd],
    );
    return toEntry(inserted.rows[0]);
  }

  // Admin-mutation audit trail (product spec: append-only, one row per privileged balance change).
  // Only the actions in this list count as "admin acted on someone's balance" — system-driven
  // ledger rows (generation_debit/generation_reserve/promo_expired) are already fully visible in
  // billing_transactions and must NOT be written here, or the audit log would just duplicate the ledger.
  protected async insertAudit(
    client: pg.PoolClient,
    params: {
      actorAccountId: number | null;
      targetAccountId: number | null;
      campaignId?: string | null;
      action: "credit.promo_grant" | "credit.admin_adjust";
      amountMicrosUsd?: number | null;
      reason?: string | null;
      resultingBalanceMicrosUsd: number;
    },
  ): Promise<void> {
    await client.query(
      `INSERT INTO audit (actor_account_id, target_account_id, campaign_id, action, amount_micros_usd, reason, resulting_balance_micros_usd)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        params.actorAccountId,
        params.targetAccountId,
        params.campaignId ?? null,
        params.action,
        params.amountMicrosUsd ?? null,
        params.reason ?? null,
        params.resultingBalanceMicrosUsd,
      ],
    );
  }

  private async promoAllocationsLocked(client: pg.PoolClient, accountId: number, amountMicrosUsd: number): Promise<{ grantId: string; amountMicrosUsd: number }[]> {
    const rows = await this.entriesLocked(client, accountId);
    const used = promoUsed(rows);
    let remaining = amountMicrosUsd;
    const allocations: { grantId: string; amountMicrosUsd: number }[] = [];
    for (const grant of rows.filter((row): row is PromoGrant => row.reason === "promo_grant")) {
      const available = Number(grant.delta_micros_usd) - (used.get(grant.id) ?? 0);
      const portion = Math.min(available, remaining);
      if (portion > 0) allocations.push({ grantId: grant.id, amountMicrosUsd: portion });
      remaining -= Math.max(portion, 0);
      if (remaining === 0) break;
    }
    return allocations;
  }

  private async expirePromotionsLocked(client: pg.PoolClient, accountId: number, now: Date): Promise<LedgerEntry[]> {
    const rows = await this.entriesLocked(client, accountId);
    const used = promoUsed(rows);
    const expired: LedgerEntry[] = [];
    for (const grant of rows.filter((row): row is PromoGrant => row.reason === "promo_grant")) {
      const expiresAt = typeof grant.meta.expiresAt === "string" ? new Date(grant.meta.expiresAt) : undefined;
      if (!expiresAt || expiresAt > now) continue;
      const remaining = Number(grant.delta_micros_usd) - (used.get(grant.id) ?? 0);
      if (remaining > 0) {
        expired.push(await this.applyLedgerEntry(client, accountId, -remaining, "promo_expired", `promo_expired:${grant.id}`, { promoGrantId: grant.id }));
      }
    }
    return expired;
  }

  private async entriesLocked(client: pg.PoolClient, accountId: number): Promise<LedgerRow[]> {
    const result = await client.query<LedgerRow>(
      "SELECT id, account_id, delta_micros_usd, reason, meta, created_at FROM billing_transactions WHERE account_id = $1 ORDER BY created_at, id FOR UPDATE",
      [accountId],
    );
    return result.rows;
  }
}

function promoUsed(rows: LedgerRow[]): Map<string, number> {
  const used = new Map<string, number>();
  for (const row of rows) {
    for (const allocation of parseAllocations(row.meta)) used.set(allocation.grantId, (used.get(allocation.grantId) ?? 0) + allocation.amountMicrosUsd);
    if (row.reason === "promo_expired" && typeof row.meta.promoGrantId === "string") {
      used.set(row.meta.promoGrantId, (used.get(row.meta.promoGrantId) ?? 0) + Math.abs(Number(row.delta_micros_usd)));
    }
  }
  return used;
}

function toEntry(row: LedgerRow): LedgerEntry {
  return { id: row.id, deltaMicrosUsd: Number(row.delta_micros_usd), reason: row.reason, meta: row.meta, createdAt: row.created_at.toISOString() };
}
