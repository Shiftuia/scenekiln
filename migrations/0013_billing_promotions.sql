CREATE TABLE account_balance (
  account_id BIGINT PRIMARY KEY REFERENCES accounts (id) ON DELETE RESTRICT,
  balance_micros_usd BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE billing_transactions
  ADD COLUMN meta JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE billing_transactions
  ADD CONSTRAINT billing_transactions_nonzero_delta CHECK (delta_micros_usd <> 0),
  ADD CONSTRAINT billing_transactions_reason CHECK (reason IN (
    'promo_grant', 'promo_expired', 'generation_debit', 'generation_reserve',
    'generation_release', 'topup', 'admin_adjust'
  ));

CREATE INDEX billing_transactions_account_created_idx
  ON billing_transactions (account_id, created_at, id);

-- The self-host identity is the installation's platform administrator, not a
-- campaign owner. Hosted identities must be granted this role explicitly.
UPDATE accounts SET role = 'platform_admin' WHERE id = 1 AND role = 'user';

-- The seed uses an explicit identity value, so advance the sequence before
-- the first hosted account insert.
SELECT setval(pg_get_serial_sequence('accounts', 'id'), (SELECT max(id) FROM accounts));
