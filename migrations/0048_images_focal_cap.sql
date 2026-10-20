-- Records the "at most N faces" cap flag (settings.focalCapEnabled/
-- focalCapMax) on the images passport (migration 0035)
-- so the operator can compare generation quality with the cap on vs off. NULL for
-- every row generated before this flag existed, and for non-generated rows
-- (uploads/crops never go through the focal-cap logic at all).
ALTER TABLE images ADD COLUMN IF NOT EXISTS focal_cap_enabled BOOLEAN NULL;
ALTER TABLE images ADD COLUMN IF NOT EXISTS focal_cap_max INTEGER NULL CHECK (focal_cap_max IS NULL OR focal_cap_max BETWEEN 2 AND 4);
