-- Allow zero-delta settle marker rows (generation_release) in billing_transactions
-- so BillingLedger.settle can record exact-match settlements without violating
-- the non-zero delta constraint.
ALTER TABLE billing_transactions
  DROP CONSTRAINT billing_transactions_nonzero_delta,
  ADD CONSTRAINT billing_transactions_nonzero_delta
    CHECK (delta_micros_usd <> 0 OR reason = 'generation_release');
