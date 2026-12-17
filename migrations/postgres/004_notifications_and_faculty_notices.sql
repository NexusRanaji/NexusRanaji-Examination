-- Phase 10: Complete Notification System + Faculty Notice Board
ALTER TABLE school_notices ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'approved';
ALTER TABLE school_notices ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT 'normal';
ALTER TABLE school_notices ADD COLUMN IF NOT EXISTS is_pinned BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE school_notices ADD COLUMN IF NOT EXISTS class_id TEXT;
ALTER TABLE school_notices ADD COLUMN IF NOT EXISTS division_id TEXT;
ALTER TABLE school_notices ADD COLUMN IF NOT EXISTS subject_id TEXT;
ALTER TABLE school_notices ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
ALTER TABLE school_notices ADD COLUMN IF NOT EXISTS attachment_name TEXT;
ALTER TABLE school_notices ADD COLUMN IF NOT EXISTS attachment_url TEXT;
ALTER TABLE school_notices ADD COLUMN IF NOT EXISTS reviewed_by TEXT;
ALTER TABLE school_notices ADD COLUMN IF NOT EXISTS review_note TEXT;
ALTER TABLE school_notices ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;

ALTER TABLE users ADD COLUMN IF NOT EXISTS can_publish_school_notices BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS notice_reads (
  notice_id TEXT NOT NULL REFERENCES school_notices(id) ON DELETE CASCADE,
  user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  read_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (notice_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_school_notices_status ON school_notices(status);
CREATE INDEX IF NOT EXISTS idx_notice_reads_user ON notice_reads(user_id);
