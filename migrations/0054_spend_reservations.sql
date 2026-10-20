-- MR-04: in-flight spend-cap reservations. spendGuard previously checked
-- only committed generation_costs rows, so N concurrent requests all read
-- the same pre-request total and all passed before any of them had written
-- its cost (REPRO 4: 5 parallel requests -> $10 spent on a $5 cap). Each
-- request that passes the guard now holds a row here — closed on
-- settle/failure (deleted) or, if the process crashes before that, excluded
-- once expires_at passes (see spend-reservation.ts's activeReservationMicros,
-- which filters on expires_at > now() rather than relying on a sweep to run).
CREATE TABLE spend_reservations (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id        BIGINT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  amount_micros_usd BIGINT NOT NULL CHECK (amount_micros_usd > 0),
  external_ref      TEXT NOT NULL UNIQUE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at        TIMESTAMPTZ NOT NULL
);
CREATE INDEX spend_reservations_account_id_idx ON spend_reservations (account_id);
CREATE INDEX spend_reservations_expires_at_idx ON spend_reservations (expires_at);
