-- Nexus Ranaji Phase 8: Chapter-Wise Exams, Dynamic Badges, Official Certificates & Platform Audits
BEGIN;

ALTER TABLE exams
  ADD COLUMN IF NOT EXISTS chapter_number TEXT,
  ADD COLUMN IF NOT EXISTS chapter_name TEXT,
  ADD COLUMN IF NOT EXISTS allowed_attempts INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS source_material_id TEXT,
  ADD COLUMN IF NOT EXISTS ai_generated BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE academic_config
  ADD COLUMN IF NOT EXISTS course_completion_criteria JSONB NOT NULL DEFAULT '{"minExamsPerSubject": 2, "minAveragePercentage": 60, "minPassRate": 100}'::jsonb;

CREATE TABLE IF NOT EXISTS student_badges (
  id            TEXT PRIMARY KEY,
  dedupe_key    TEXT NOT NULL UNIQUE,
  student_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  badge_code    TEXT NOT NULL,
  badge_name    TEXT NOT NULL,
  tier          TEXT NOT NULL CHECK (tier IN ('Bronze', 'Silver', 'Gold', 'Diamond')),
  category      TEXT NOT NULL,
  description   TEXT NOT NULL DEFAULT '',
  exam_id       TEXT REFERENCES exams(id) ON DELETE SET NULL,
  subject_id    TEXT REFERENCES subjects(id) ON DELETE SET NULL,
  percentage    NUMERIC(5, 2),
  awarded_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_student_badges_student ON student_badges(student_id, awarded_at DESC);

CREATE TABLE IF NOT EXISTS completion_certificates (
  id                     TEXT PRIMARY KEY,
  certificate_code       TEXT NOT NULL UNIQUE,
  student_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subject_id             TEXT NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
  class_id               TEXT REFERENCES classes(id) ON DELETE SET NULL,
  completed_exams_count  INTEGER NOT NULL CHECK (completed_exams_count > 0),
  average_percentage     NUMERIC(5, 2) NOT NULL,
  criteria_snapshot      JSONB NOT NULL DEFAULT '{}'::jsonb,
  issued_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (student_id, subject_id)
);

CREATE INDEX IF NOT EXISTS idx_completion_certs_student ON completion_certificates(student_id, issued_at DESC);

CREATE TABLE IF NOT EXISTS platform_audit_logs (
  id           TEXT PRIMARY KEY,
  occurred_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actor_id     TEXT,
  actor_role   TEXT,
  action       TEXT NOT NULL,
  target_type  TEXT NOT NULL,
  target_id    TEXT,
  details      JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_platform_audit_occurred ON platform_audit_logs(occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_platform_audit_action ON platform_audit_logs(action, occurred_at DESC);

COMMIT;
