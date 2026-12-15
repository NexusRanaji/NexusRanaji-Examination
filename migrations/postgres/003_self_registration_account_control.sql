-- Nexus Ranaji Phase 9: Multi-Role Self-Registration, Admin Account Control & Force Logout
BEGIN;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS account_status TEXT NOT NULL DEFAULT 'active'
    CHECK (account_status IN ('active', 'pending', 'rejected', 'suspended', 'inactive')),
  ADD COLUMN IF NOT EXISTS status_reason TEXT,
  ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS authorized_school_records (
  id                TEXT PRIMARY KEY,
  record_type       TEXT NOT NULL CHECK (record_type IN ('student', 'teacher')),
  identifier        TEXT NOT NULL,
  expected_name     TEXT,
  class_id          TEXT REFERENCES classes(id) ON DELETE SET NULL,
  division_id       TEXT REFERENCES divisions(id) ON DELETE SET NULL,
  verification_hint TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (record_type, identifier)
);

COMMIT;
