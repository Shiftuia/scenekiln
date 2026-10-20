-- ADR 0001 card 5 (§4.3, §4.4): settings, rate limits and login backoff move
-- from in-memory Maps/a single-process settings.json to Postgres, so an
-- admin edit is visible on every pod and a rate-limit/backoff window is
-- shared across replicas instead of resetting per process.

CREATE TABLE app_settings (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  data       JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- UNLOGGED: losing counters on a crash resets limits, same acceptable
-- behaviour as today's in-memory WindowCounter (ADR §4.3).
CREATE UNLOGGED TABLE rate_limit_windows (
  scope        TEXT NOT NULL,
  key          TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  count        INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (scope, key, window_start)
);

-- Same UNLOGGED acceptance as rate_limit_windows — a reset backoff on crash
-- is no worse than today's in-memory LoginBackoff.
CREATE UNLOGGED TABLE login_backoff (
  key             TEXT PRIMARY KEY,
  failures        INTEGER NOT NULL,
  blocked_until   TIMESTAMPTZ NOT NULL,
  last_failure_at TIMESTAMPTZ NOT NULL
);
