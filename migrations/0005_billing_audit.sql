-- billing_transactions/audit: schema reserved for the billing card
-- (the billing card) so its FK on accounts doesn't need another migration.
-- billing_transactions is read/written by BillingLedger; audit is an
-- append-only log of privileged admin balance mutations only (see
-- BillingLedger.insertAudit) — system-driven ledger rows never land here.

CREATE TABLE billing_transactions (
  id                        BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id                BIGINT NOT NULL REFERENCES accounts (id) ON DELETE RESTRICT,
  delta_micros_usd          BIGINT NOT NULL,
  reason                    TEXT NOT NULL,
  external_ref              TEXT NULL,
  provider_cost_micros_usd  BIGINT NULL,
  markup_micros_usd         BIGINT NULL,
  model                     TEXT NULL,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX billing_transactions_external_ref_idx ON billing_transactions (external_ref) WHERE external_ref IS NOT NULL;

CREATE TABLE audit (
  id                          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_account_id            BIGINT NULL REFERENCES accounts (id) ON DELETE SET NULL,
  target_account_id           BIGINT NULL REFERENCES accounts (id) ON DELETE SET NULL,
  campaign_id                 UUID NULL REFERENCES campaigns (id) ON DELETE SET NULL,
  action                       TEXT NOT NULL,
  amount_micros_usd           BIGINT NULL,
  reason                       TEXT NULL,
  resulting_balance_micros_usd BIGINT NULL,
  created_at                   TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Append-only by convention: no app code UPDATEs/DELETEs a row here. v1 has a
-- single trusted operator, so admin reads of others' balances/history are not
-- audited (write-only trail) — known gap, not an oversight, revisit if a second
-- admin is ever added.
