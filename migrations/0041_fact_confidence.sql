ALTER TABLE fact_edges DROP CONSTRAINT IF EXISTS fact_edges_certainty_check;
UPDATE fact_edges SET certainty = CASE certainty WHEN 'stated' THEN 'high' WHEN 'suspected' THEN 'medium' ELSE certainty END;
ALTER TABLE fact_edges ADD CONSTRAINT fact_edges_certainty_check CHECK (certainty IN ('high', 'medium', 'low'));
