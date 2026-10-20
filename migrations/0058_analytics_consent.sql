-- 0058_analytics_consent.sql
-- Product analytics (PostHog) opt-in, hosted edition only.
-- Tri-state: NULL = never asked, TRUE/FALSE = explicit answer. A pre-checked
-- default would make "opted in" the implicit state for an unasked account.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS analytics_opt_in BOOLEAN NULL;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS analytics_consent_at TIMESTAMPTZ NULL;
