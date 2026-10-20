-- accounts: platform user, exists in both deployment modes. Self-host is
-- seeded with one fixed-id row so SELF_HOST_OWNER_ID (currently the "local"
-- string constant in src/identity/identity.ts) has a stable account to
-- point at once that wiring lands (see plans doc §1, card 3/6).

CREATE TABLE accounts (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email           TEXT NULL,
  email_verified_at TIMESTAMPTZ NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  role            TEXT NOT NULL DEFAULT 'user'
);

-- NULL email is only valid for the reserved self-host row (id 1 below); every
-- hosted account must have a unique, non-null email.
CREATE UNIQUE INDEX accounts_email_unique ON accounts (email) WHERE email IS NOT NULL;

-- Reserved self-host owner account: id 1, no email, role 'user'.
-- OVERRIDING SYSTEM VALUE claims id 1 explicitly instead of letting the
-- identity sequence assign it, so the id is stable regardless of migration
-- re-runs or insert order.
INSERT INTO accounts (id, email, role)
OVERRIDING SYSTEM VALUE
VALUES (1, NULL, 'user')
ON CONFLICT (id) DO NOTHING;

SELECT setval(pg_get_serial_sequence('accounts', 'id'), (SELECT max(id) FROM accounts));
