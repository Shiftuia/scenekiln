/**
 * Thrown by a provider call site that already has the provider's billed
 * `usage.cost` for this attempt but must still fail it (empty transcript,
 * missing image data, etc.) — carries model/costUsd so the cost-capture
 * call site (chunk-processor) can still log the real spend on a failed
 * generation instead of losing it just because the call ultimately threw.
 */
export class ProviderCostError extends Error {
  constructor(
    message: string,
    public readonly model: string,
    public readonly costUsd: number | null,
  ) {
    super(message);
    this.name = "ProviderCostError";
  }
}
