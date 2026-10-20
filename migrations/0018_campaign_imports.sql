CREATE TABLE campaign_imports (
  export_id UUID PRIMARY KEY,
  campaign_id UUID NOT NULL UNIQUE REFERENCES campaigns (id) ON DELETE CASCADE,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
