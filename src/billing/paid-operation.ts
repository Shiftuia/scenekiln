import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { SpendGate } from "../identity/edition.js";
import { usdToMicros } from "../costs/money.js";
import { InsufficientBalanceError } from "./ledger.js";

interface CostTally {
  micros: number;
  /** A successful provider call reported no cost — settle keeps at least the whole reserve rather than guessing it free (same rule as chunk-processor's openSpendGate). */
  unknown: boolean;
}

const tallies = new AsyncLocalStorage<CostTally>();

/** Called by recordGenerationCost for every provider attempt, so an enclosing paid operation settles against exactly the generation_costs rows it produced. No-op outside one. */
export function tallyGenerationCost(costMicros: number | null): void {
  const tally = tallies.getStore();
  if (!tally) return;
  if (costMicros === null) tally.unknown = true;
  else tally.micros += costMicros;
}

export type PaidOperationKind = "graph_qa" | "recap" | "character_reference" | "fact_extraction" | "card_extraction" | "session_notes" | "campaign_core" | "knowledge_indexing" | "knowledge_qa";

/** fact_/card_extraction_status of a background extraction that was never started because the owner's balance couldn't cover it. */
export const BALANCE_SKIP_STATUS = "skipped_insufficient_balance";

export interface PaidOperation {
  /** Runs the provider work and settles the reserve against its real cost, whether it succeeds or throws. Call at most once. */
  run<T>(fn: () => Promise<T>): Promise<T>;
  /** Gives the whole reserve back without running anything. */
  release(): Promise<void>;
}

const UNGATED: PaidOperation = { run: (fn) => fn(), release: async () => undefined };

/**
 * Reserves `reserveUsd` against the campaign owner's balance before a
 * multi-call paid operation (Q&A, recap, reference sheet, fact/card
 * extraction), then settles to the real summed cost. The campaign owner
 * always pays, whoever triggered it (MR-05 default). Throws
 * InsufficientBalanceError before any provider call when the reserve can't
 * be covered. `spendGate` undefined = billing not wired (tests): no-op.
 */
export async function openPaidOperation(
  spendGate: SpendGate | undefined,
  pool: pg.Pool,
  campaignId: string,
  kind: PaidOperationKind,
  reserveUsd: number,
): Promise<PaidOperation> {
  if (!spendGate) return UNGATED;
  const owner = await pool.query<{ owner_account_id: string }>("SELECT owner_account_id FROM campaigns WHERE id = $1", [campaignId]);
  if (!owner.rows[0]) throw new Error(`Unknown campaign: ${campaignId}`);
  const accountId = Number(owner.rows[0].owner_account_id);
  const reserveMicros = Math.max(1, usdToMicros(reserveUsd));
  const ref = `${kind}:${campaignId}:${randomUUID()}`;

  const { allowed } = await spendGate.reserve(accountId, reserveMicros, ref);
  if (!allowed) throw new InsufficientBalanceError();

  let settled = false;
  const settle = async (actualMicros: number) => {
    if (settled) return;
    settled = true;
    try {
      await spendGate.settle(accountId, ref, actualMicros);
    } catch (err) {
      // sweepHangingReserves releases a reserve that never settled; never fail the user's result over this.
      console.error(`[billing] settle failed for ${ref}:`, err);
    }
  };

  return {
    async run(fn) {
      const tally: CostTally = { micros: 0, unknown: false };
      try {
        return await tallies.run(tally, fn);
      } finally {
        await settle(tally.unknown ? Math.max(tally.micros, reserveMicros) : tally.micros);
      }
    },
    release: () => settle(0),
  };
}
