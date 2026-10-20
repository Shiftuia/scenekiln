UPDATE app_settings
SET data = jsonb_set(data, '{exportIncludeImages}', 'false'::jsonb, true)
WHERE id = 1 AND NOT (data ? 'exportIncludeImages');
