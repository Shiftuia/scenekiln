-- Privacy/GDPR minimum (see ~/second-brain/areas/scenekiln/scenekiln-public-launch-readiness.md
-- §7, items 10-12): recording consent per campaign, and the account-level
-- anonymization this enables (owner_account_id ON DELETE RESTRICT means the
-- account row itself is never deleted — see src/identity/account-deletion.ts).

-- One row per (campaign, confirming account, policy text version). Recorded
-- once before the campaign's first recording and re-recorded whenever
-- CONSENT_POLICY_VERSION bumps (src/privacy/consent.ts), so a wording change
-- never gets grandfathered onto an old confirmation.
CREATE TABLE recording_consents (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  campaign_id     UUID NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
  account_id      BIGINT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  policy_version  TEXT NOT NULL,
  confirmed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, account_id, policy_version)
);
CREATE INDEX recording_consents_campaign_id_idx ON recording_consents (campaign_id);
