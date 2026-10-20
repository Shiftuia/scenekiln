-- Backfill every legacy per-character reference into the images passport and
-- point the character at that immutable version. The old referenceCrop*
-- fields remain as a compatibility fallback.
ALTER TABLE images ADD COLUMN IF NOT EXISTS byte_size BIGINT NULL CHECK (byte_size >= 0);

WITH inserted AS (
  INSERT INTO images (
    campaign_id, kind, character_id, storage_key, mime, source, created_at
  )
  SELECT
    c.campaign_id,
    'character_reference',
    c.data ->> 'id',
    c.campaign_id::text || '/refs/' || regexp_replace(c.data ->> 'referenceCropPath', '^.*/', ''),
    CASE lower(split_part(c.data ->> 'referenceCropPath', '.', -1))
      WHEN 'png' THEN 'image/png'
      WHEN 'webp' THEN 'image/webp'
      ELSE 'image/jpeg'
    END,
    CASE WHEN c.data ->> 'referenceCropSource' = 'auto' THEN 'crop' ELSE 'uploaded' END,
    c.updated_at
  FROM characters c
  WHERE c.data ? 'referenceCropPath'
    AND NULLIF(c.data ->> 'referenceCropPath', '') IS NOT NULL
    AND NOT (c.data ? 'activeReferenceImageId')
  RETURNING id, campaign_id, character_id
)
UPDATE characters c
SET data = jsonb_set(c.data, '{activeReferenceImageId}', to_jsonb(inserted.id::text), true)
FROM inserted
WHERE c.campaign_id = inserted.campaign_id
  AND c.data ->> 'id' = inserted.character_id;

CREATE INDEX images_active_character_references_idx
  ON images (campaign_id, character_id, created_at DESC)
  WHERE kind = 'character_reference' AND deleted_at IS NULL;
