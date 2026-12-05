-- =============================================================================
-- Nexus Ranaji Examination System — Phase 4A-1 Initial PostgreSQL Schema
-- Maps all 20 persisted JSON collections into 25 normalized relational tables.
-- Note: Foundation DDL only. Not executed against any database in Phase 4A-1.
-- =============================================================================

BEGIN;

-- 1. Academic Years
CREATE TABLE academic_years (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  is_current  BOOLEAN NOT NULL DEFAULT FALSE
);

-- Enforce at most one current academic year
CREATE UNIQUE INDEX uq_academic_years_single_current
  ON academic_years (is_current)
  WHERE is_current = TRUE;

-- 2. Classes
CREATE TABLE classes (
  id        TEXT PRIMARY KEY,
  name      TEXT NOT NULL,
  level     INTEGER NOT NULL CHECK (level >= 1 AND level <= 12),
  archived  BOOLEAN NOT NULL DEFAULT FALSE
);

-- 3. Divisions
CREATE TABLE divisions (
  id          TEXT PRIMARY KEY,
  class_id    TEXT NOT NULL REFERENCES classes(id) ON DELETE RESTRICT,
  name        TEXT NOT NULL,
  room_number TEXT,
  archived    BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (class_id, name)
);

CREATE INDEX idx_divisions_class_id ON divisions(class_id);

-- 4. Subjects
CREATE TABLE subjects (
  id    TEXT PRIMARY KEY,
  name  TEXT NOT NULL,
  code  TEXT,
  icon  TEXT
);

-- 5. Class-Subject Offerings
CREATE TABLE class_subjects (
  class_id    TEXT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  subject_id  TEXT NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
  PRIMARY KEY (class_id, subject_id)
);

-- 6. Users (superadmin, teacher, parent, student)
CREATE TABLE users (
  id                    TEXT PRIMARY KEY,
  name                  TEXT NOT NULL,
  username              TEXT NOT NULL,
  email                 TEXT,
  phone                 TEXT,
  role                  TEXT NOT NULL CHECK (role IN ('superadmin', 'teacher', 'parent', 'student')),
  password_hash         TEXT NOT NULL,
  must_change_password  BOOLEAN NOT NULL DEFAULT TRUE,
  roll_no               TEXT,
  employee_id           TEXT,
  class_id              TEXT REFERENCES classes(id) ON DELETE SET NULL,
  division_id           TEXT REFERENCES divisions(id) ON DELETE SET NULL,
  bonus_points          NUMERIC(10, 2) NOT NULL DEFAULT 0 CHECK (bonus_points >= 0),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ
);

CREATE UNIQUE INDEX uq_users_username_lower ON users (LOWER(username));
CREATE UNIQUE INDEX uq_users_email_lower ON users (LOWER(email)) WHERE email IS NOT NULL AND email <> '';
CREATE INDEX idx_users_role_class_div ON users(role, class_id, division_id);
CREATE INDEX idx_users_phone ON users(phone) WHERE phone IS NOT NULL;

-- 7. Parent-Child Relationships (replaces bidirectional parentId / childrenIds drift)
CREATE TABLE parent_children (
  parent_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  student_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (parent_id, student_id),
  CHECK (parent_id <> student_id)
);

CREATE INDEX idx_parent_children_student_id ON parent_children(student_id);

-- 8. Teacher Subject/Class/Division Allocations (normalized from users.assignedSubjects[])
CREATE TABLE teacher_assignments (
  id           BIGSERIAL PRIMARY KEY,
  teacher_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  class_id     TEXT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  division_id  TEXT REFERENCES divisions(id) ON DELETE CASCADE, -- NULL indicates all divisions in class
  subject_id   TEXT NOT NULL REFERENCES subjects(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX uq_teacher_assignments_scope
  ON teacher_assignments (teacher_id, class_id, subject_id, COALESCE(division_id, ''));

CREATE INDEX idx_teacher_assignments_class ON teacher_assignments(class_id, division_id, subject_id);

-- 9. Centralized Question Bank
CREATE TABLE question_bank (
  id              TEXT PRIMARY KEY,
  text            TEXT NOT NULL,
  type            TEXT NOT NULL CHECK (type IN ('single', 'true_false', 'multi', 'short', 'numerical', 'fill_blank', 'subjective')),
  options         JSONB NOT NULL DEFAULT '[]'::jsonb,
  correct_answer  JSONB, -- Polymorphic across 7 question types; NULL for subjective
  tolerance       NUMERIC(10, 4) CHECK (tolerance IS NULL OR tolerance >= 0),
  explanation     TEXT,
  points          NUMERIC(8, 2) NOT NULL DEFAULT 10 CHECK (points >= 0),
  subject_id      TEXT NOT NULL REFERENCES subjects(id) ON DELETE RESTRICT,
  class_id        TEXT NOT NULL REFERENCES classes(id) ON DELETE RESTRICT,
  chapter_name    TEXT NOT NULL DEFAULT 'General Chapter',
  difficulty      TEXT NOT NULL DEFAULT 'medium',
  teacher_id      TEXT REFERENCES users(id) ON DELETE SET NULL,
  image_url       TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ
);

CREATE INDEX idx_question_bank_scope ON question_bank(class_id, subject_id, teacher_id);

-- 10. Examinations
CREATE TABLE exams (
  id                TEXT PRIMARY KEY,
  title             TEXT NOT NULL,
  description       TEXT NOT NULL DEFAULT '',
  subject_id        TEXT NOT NULL REFERENCES subjects(id) ON DELETE RESTRICT,
  class_id          TEXT NOT NULL REFERENCES classes(id) ON DELETE RESTRICT,
  division_id       TEXT REFERENCES divisions(id) ON DELETE RESTRICT, -- NULL = 'all' divisions
  is_all_divisions  BOOLEAN NOT NULL DEFAULT FALSE,
  teacher_id        TEXT REFERENCES users(id) ON DELETE SET NULL,
  status            TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'completed', 'cancelled')),
  start_time        TIMESTAMPTZ NOT NULL,
  end_time          TIMESTAMPTZ NOT NULL,
  duration_minutes  INTEGER NOT NULL CHECK (duration_minutes > 0),
  passing_score     NUMERIC(5, 2) NOT NULL DEFAULT 40 CHECK (passing_score >= 0 AND passing_score <= 100),
  total_marks       NUMERIC(10, 2) NOT NULL DEFAULT 0 CHECK (total_marks >= 0),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ,
  CHECK (end_time > start_time),
  CHECK (is_all_divisions = TRUE OR division_id IS NOT NULL)
);

CREATE INDEX idx_exams_class_status_window ON exams(class_id, status, start_time, end_time);
CREATE INDEX idx_exams_teacher_id ON exams(teacher_id);

-- 11. Exam Questions (normalized from exams.questions[])
CREATE TABLE exam_questions (
  id              TEXT NOT NULL,
  exam_id         TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  position        INTEGER NOT NULL CHECK (position >= 0),
  text            TEXT NOT NULL,
  type            TEXT NOT NULL CHECK (type IN ('single', 'true_false', 'multi', 'short', 'numerical', 'fill_blank', 'subjective')),
  options         JSONB NOT NULL DEFAULT '[]'::jsonb,
  correct_answer  JSONB,
  tolerance       NUMERIC(10, 4) CHECK (tolerance IS NULL OR tolerance >= 0),
  explanation     TEXT,
  points          NUMERIC(8, 2) NOT NULL DEFAULT 10 CHECK (points >= 0),
  image_url       TEXT,
  PRIMARY KEY (exam_id, id)
);

CREATE INDEX idx_exam_questions_order ON exam_questions(exam_id, position);

-- 12. Server-Authoritative Exam Attempts & Autosaved Answers
-- saved_answers stored as JSONB map { questionId: answer } for atomic autosave updates
CREATE TABLE exam_attempts (
  id                      TEXT PRIMARY KEY,
  exam_id                 TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  student_id              TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  started_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at            TIMESTAMPTZ,
  saved_answers           JSONB NOT NULL DEFAULT '{}'::jsonb,
  server_violation_count  INTEGER NOT NULL DEFAULT 0 CHECK (server_violation_count >= 0),
  processed_event_ids     JSONB NOT NULL DEFAULT '[]'::jsonb,
  status                  TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'completed', 'expired', 'rescheduled')),
  rescheduled             BOOLEAN NOT NULL DEFAULT FALSE
);

-- Enforce at most one active (non-rescheduled) attempt per student per exam
CREATE UNIQUE INDEX uq_exam_attempts_active
  ON exam_attempts (exam_id, student_id)
  WHERE rescheduled = FALSE;

-- 13. Submissions & Evaluations
CREATE TABLE submissions (
  id                    TEXT PRIMARY KEY,
  exam_id               TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  student_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  class_id              TEXT NOT NULL REFERENCES classes(id) ON DELETE RESTRICT,
  division_id           TEXT REFERENCES divisions(id) ON DELETE SET NULL,
  answers               JSONB NOT NULL DEFAULT '{}'::jsonb,
  manual_grades         JSONB NOT NULL DEFAULT '{}'::jsonb,
  feedback              JSONB NOT NULL DEFAULT '{}'::jsonb,
  question_evaluations  JSONB NOT NULL DEFAULT '{}'::jsonb,
  score                 NUMERIC(10, 2) NOT NULL DEFAULT 0 CHECK (score >= 0),
  total_marks           NUMERIC(10, 2) NOT NULL DEFAULT 0 CHECK (total_marks >= 0),
  percentage            NUMERIC(5, 2) NOT NULL DEFAULT 0 CHECK (percentage >= 0 AND percentage <= 100),
  passed                BOOLEAN, -- NULL while evaluation_status = 'pending_manual'
  evaluation_status     TEXT NOT NULL DEFAULT 'evaluated' CHECK (evaluation_status IN ('evaluated', 'pending_manual')),
  status                TEXT NOT NULL DEFAULT 'evaluated',
  bonus_points_awarded  NUMERIC(10, 2) NOT NULL DEFAULT 0 CHECK (bonus_points_awarded >= 0),
  bonus_points_reversed BOOLEAN NOT NULL DEFAULT FALSE,
  cheating_flagged      BOOLEAN NOT NULL DEFAULT FALSE,
  cheating_details      JSONB NOT NULL DEFAULT '{}'::jsonb,
  rescheduled           BOOLEAN NOT NULL DEFAULT FALSE,
  rescheduled_at        TIMESTAMPTZ,
  rescheduled_by        TEXT REFERENCES users(id) ON DELETE SET NULL,
  deleted               BOOLEAN NOT NULL DEFAULT FALSE,
  idempotency_key       TEXT,
  submitted_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  evaluated_by          TEXT REFERENCES users(id) ON DELETE SET NULL,
  evaluated_at          TIMESTAMPTZ
);

-- Prevent duplicate active submissions for the same student and exam
CREATE UNIQUE INDEX uq_submissions_active_exam_student
  ON submissions (exam_id, student_id)
  WHERE rescheduled = FALSE AND deleted = FALSE;

-- Enforce idempotency replay uniqueness when key is supplied
CREATE UNIQUE INDEX uq_submissions_idempotency
  ON submissions (exam_id, student_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX idx_submissions_student_id ON submissions(student_id, submitted_at DESC);
CREATE INDEX idx_submissions_class_eval ON submissions(class_id, evaluation_status) WHERE rescheduled = FALSE AND deleted = FALSE;

-- 14. Submission Audit History (preserves snapshots across reschedule / exam deletion)
CREATE TABLE submission_audits (
  audit_id              BIGSERIAL PRIMARY KEY,
  submission_id         TEXT NOT NULL,
  exam_id               TEXT,
  student_id            TEXT,
  snapshot_payload      JSONB NOT NULL,
  archived_reason       TEXT NOT NULL CHECK (archived_reason IN ('rescheduled', 'exam_deleted', 'deleted')),
  archived_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  archived_by           TEXT
);

CREATE INDEX idx_submission_audits_exam_student ON submission_audits(exam_id, student_id);

-- 15. Cheating / Proctoring Audit Logs (retained even if exam deleted)
CREATE TABLE cheating_audits (
  id                 TEXT PRIMARY KEY,
  occurred_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  student_id         TEXT,
  student_name       TEXT,
  student_roll_no    TEXT,
  exam_id            TEXT,
  exam_title         TEXT,
  violation_count    INTEGER NOT NULL DEFAULT 1 CHECK (violation_count >= 0),
  action_taken       TEXT NOT NULL,
  details            TEXT,
  superseded         BOOLEAN NOT NULL DEFAULT FALSE,
  superseded_at      TIMESTAMPTZ,
  superseded_reason  TEXT,
  exam_deleted       BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE INDEX idx_cheating_audits_exam_student ON cheating_audits(exam_id, student_id, occurred_at DESC);

-- 16. Notifications
CREATE TABLE notifications (
  id               TEXT PRIMARY KEY,
  title            TEXT NOT NULL,
  message          TEXT NOT NULL,
  category         TEXT NOT NULL DEFAULT 'announcement',
  target_role      TEXT NOT NULL DEFAULT 'all',
  target_user_id   TEXT REFERENCES users(id) ON DELETE CASCADE,
  link_tab         TEXT NOT NULL DEFAULT 'exams',
  link_id          TEXT,
  metadata         JSONB NOT NULL DEFAULT '{}'::jsonb,
  event_key        TEXT,
  legacy_read_all  BOOLEAN NOT NULL DEFAULT FALSE, -- Preserves historical read: true records from JSON
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Prevent duplicate lifecycle notifications for the same event & recipient
CREATE UNIQUE INDEX uq_notifications_event_recipient
  ON notifications (event_key, target_role, COALESCE(target_user_id, ''))
  WHERE event_key IS NOT NULL;

CREATE INDEX idx_notifications_recipient ON notifications(target_role, target_user_id, created_at DESC);

-- 17. Per-User Notification Read State (normalized from appNotifications.readBy[])
CREATE TABLE notification_reads (
  notification_id  TEXT NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  read_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (notification_id, user_id)
);

CREATE INDEX idx_notification_reads_user ON notification_reads(user_id);

-- 18. School Notices / Circulars
CREATE TABLE school_notices (
  id               TEXT PRIMARY KEY,
  title            TEXT NOT NULL,
  content          TEXT NOT NULL,
  category         TEXT NOT NULL,
  target_audience  TEXT NOT NULL DEFAULT 'All',
  author_id        TEXT REFERENCES users(id) ON DELETE SET NULL,
  author_name      TEXT NOT NULL,
  author_role      TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_school_notices_created ON school_notices(created_at DESC);

-- 19. Study Materials
CREATE TABLE study_materials (
  id           TEXT PRIMARY KEY,
  title        TEXT NOT NULL,
  description  TEXT,
  subject_id   TEXT NOT NULL REFERENCES subjects(id) ON DELETE RESTRICT,
  class_id     TEXT NOT NULL REFERENCES classes(id) ON DELETE RESTRICT,
  division_id  TEXT REFERENCES divisions(id) ON DELETE SET NULL,
  teacher_id   TEXT REFERENCES users(id) ON DELETE SET NULL,
  type         TEXT NOT NULL CHECK (type IN ('file', 'link')),
  url          TEXT NOT NULL,
  file_name    TEXT,
  file_size    TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_study_materials_class ON study_materials(class_id, subject_id);

-- 20. Support Tickets
CREATE TABLE support_tickets (
  id            TEXT PRIMARY KEY,
  parent_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  student_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_id  TEXT REFERENCES users(id) ON DELETE SET NULL,
  subject       TEXT NOT NULL,
  category      TEXT NOT NULL,
  message       TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'Open' CHECK (status IN ('Open', 'In Progress', 'Resolved')),
  priority      TEXT NOT NULL DEFAULT 'medium',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_support_tickets_parent_student ON support_tickets(parent_id, student_id, created_at DESC);
CREATE INDEX idx_support_tickets_recipient ON support_tickets(recipient_id, status);

-- 21. Support Ticket Replies (normalized from supportTickets.replies[])
CREATE TABLE ticket_replies (
  id           TEXT PRIMARY KEY,
  ticket_id    TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
  sender_id    TEXT REFERENCES users(id) ON DELETE SET NULL,
  sender_name  TEXT NOT NULL,
  sender_role  TEXT NOT NULL,
  message      TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_ticket_replies_ticket_id ON ticket_replies(ticket_id, created_at ASC);

-- 22. Uploaded File Metadata
CREATE TABLE uploaded_files (
  filename       TEXT PRIMARY KEY,
  uploaded_by    TEXT REFERENCES users(id) ON DELETE SET NULL,
  uploader_role  TEXT NOT NULL,
  is_private     BOOLEAN NOT NULL DEFAULT FALSE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_uploaded_files_owner ON uploaded_files(uploaded_by);

-- 23. Login Audit Log
CREATE TABLE login_audits (
  id              TEXT PRIMARY KEY,
  occurred_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  user_id         TEXT,
  user_name       TEXT,
  role            TEXT NOT NULL,
  identifier      TEXT NOT NULL,
  ip_address      TEXT,
  user_agent      TEXT,
  status          TEXT NOT NULL CHECK (status IN ('Success', 'Failed')),
  failure_reason  TEXT
);

CREATE INDEX idx_login_audits_occurred ON login_audits(occurred_at DESC);

-- 24. Deleted Credential Audit Log
CREATE TABLE deleted_credential_audits (
  id                 TEXT PRIMARY KEY,
  deleted_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_user_id    TEXT NOT NULL,
  deleted_user_name  TEXT NOT NULL,
  role               TEXT NOT NULL,
  identifier         TEXT NOT NULL,
  deleted_by         TEXT NOT NULL,
  reason             TEXT
);

-- 25. Academic Configuration (singleton institutional config)
CREATE TABLE academic_config (
  id              TEXT PRIMARY KEY DEFAULT 'default' CHECK (id = 'default'),
  test_badges     JSONB NOT NULL DEFAULT '[]'::jsonb,
  overall_badges  JSONB NOT NULL DEFAULT '[]'::jsonb,
  standing_tiers  JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMIT;
