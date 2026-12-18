-- Platform-admin-configurable billing rates (task: editable by the admin without a
-- deploy): markup on platform-mode generations and the hosting fee on
-- BYO-key generations, both as percentages. Decoupled from app_settings
-- (0032) because that table already has a different in-memory refresh
-- mechanism (NOTIFY-driven) tuned for model-id/test-mode fields; billing
-- rates are read by the pricing calculator at a coarser cadence (TTL cache,
-- see platform-billing-settings.ts), not something a session actively polls.
CREATE TABLE platform_billing_settings (
  id                INTEGER PRIMARY KEY CHECK (id = 1),
  markup_percent    NUMERIC NOT NULL DEFAULT 25 CHECK (markup_percent >= 0),
  byo_fee_percent   NUMERIC NOT NULL DEFAULT 5 CHECK (byo_fee_percent >= 0),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Billing design doc defaults (25% platform markup, 5% BYO hosting fee —
-- areas/scenekiln/dnd-helper-billing-design.md §1/§7.3): seed once, never
-- overwritten by a later migration re-run.
INSERT INTO platform_billing_settings (id, markup_percent, byo_fee_percent)
VALUES (1, 25, 5)
ON CONFLICT (id) DO NOTHING;
