import type { DeploymentMode } from "../config.js";
import { BillingLedger, InsufficientBalanceError } from "../billing/ledger.js";

/**
 * One paid-provider-call gate, abstracted over deployment mode so pipeline
 * code (chunk-processor) never branches on `deploymentMode` itself — see
 * docs/architecture.md's "Deployment modes" section. The live-site bug this
 * fixes: self-host has no dollar balance (it runs on the owner's own
 * OpenRouter key), but chunk-processor was reserving against the hosted
 * BillingLedger unconditionally, so a self-host account at $0 silently
 * skipped every stt/analysis/image call forever.
 */
export interface SpendGate {
  /**
   * Reserves amountMicrosUsd for one provider-call attempt, keyed by ref
   * (idempotent — a retried reserve for the same ref is a no-op). Resolves
   * `{ allowed: false }` instead of throwing when the reserve can't be
   * covered, so callers never need to know about a billing-specific error.
   */
  reserve(accountId: number, amountMicrosUsd: number, ref: string): Promise<{ allowed: boolean }>;
  /**
   * Settles a previously-opened reserve against the real cost.
   * actualAmountMicrosUsd: 0 = call never attempted (release the whole
   * reserve), the real billed amount otherwise. Idempotent per ref.
   */
  settle(accountId: number, ref: string, actualAmountMicrosUsd: number): Promise<void>;
}

/**
 * Self-host: no promo/credit balance exists, so every reserve is allowed
 * and settle is a no-op — nothing here ever blocks a provider call. Real
 * per-call cost is still recorded separately via generation_costs
 * (src/costs/cost-recorder.ts), so self-host cost visibility is unaffected.
 */
class SelfHostSpendGate implements SpendGate {
  async reserve(): Promise<{ allowed: boolean }> {
    return { allowed: true };
  }
  async settle(): Promise<void> {}
}

/** Hosted: delegates to BillingLedger's reserve/settle (promo balance, per-account debit/credit, audit trail) — identical behaviour to before this seam existed. */
class HostedSpendGate implements SpendGate {
  constructor(private readonly billing: BillingLedger) {}

  async reserve(accountId: number, amountMicrosUsd: number, ref: string): Promise<{ allowed: boolean }> {
    try {
      await this.billing.reserve(accountId, amountMicrosUsd, ref);
      return { allowed: true };
    } catch (err) {
      if (err instanceof InsufficientBalanceError) return { allowed: false };
      throw err;
    }
  }

  async settle(accountId: number, ref: string, actualAmountMicrosUsd: number): Promise<void> {
    await this.billing.settle(accountId, ref, actualAmountMicrosUsd);
  }
}

/**
 * One deployment "edition", selected once at startup from
 * config.deploymentMode (mirrors createIdentityProvider's existing
 * self-host/hosted seam in this file's sibling identity.ts). SpendGate is
 * the first port; add more here as other self-host-vs-hosted behaviour
 * needs an actual seam rather than an inline `deploymentMode` check.
 */
export interface Edition {
  readonly mode: DeploymentMode;
  readonly spendGate: SpendGate;
}

export class SelfHostEdition implements Edition {
  readonly mode = "self-host" as const;
  readonly spendGate: SpendGate = new SelfHostSpendGate();
}

export class HostedEdition implements Edition {
  readonly mode = "hosted" as const;
  readonly spendGate: SpendGate;
  constructor(billing: BillingLedger) {
    this.spendGate = new HostedSpendGate(billing);
  }
}

export function createEdition(mode: DeploymentMode, billing: BillingLedger): Edition {
  return mode === "hosted" ? new HostedEdition(billing) : new SelfHostEdition();
}
