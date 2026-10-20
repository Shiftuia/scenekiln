-- rollcall validation, microphone tracking, and safe speaker fallback
ALTER TABLE game_sessions
  ADD COLUMN IF NOT EXISTS rollcall_device_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS rollcall_device_label TEXT NULL,
  ADD COLUMN IF NOT EXISTS rollcall_verified TEXT NOT NULL DEFAULT 'unverified',
  ADD COLUMN IF NOT EXISTS rollcall_verification_problems JSONB NULL;

ALTER TABLE rollcall_samples
  ADD COLUMN IF NOT EXISTS device_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS device_label TEXT NULL;
