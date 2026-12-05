# Phase 4D — JSON-to-PostgreSQL Migration Mapping Specification

## 1. Source & Destination Scope

- **Source format**: Nexus Ranaji JSON database schema (20 persistent domain collections + 3 runtime/ephemeral excluded keys).
- **Destination schema**: `migrations/postgres/001_initial_schema.sql` (22 relational tables + `schema_migrations`, plus `migration_runs` and `migration_run_records` created by the migration tracker).
- **Safety boundary**: Phase 4D rehearses exclusively against synthetic fixtures and an isolated PostgreSQL database (`nexus_ranaji_phase4d_test`). `data/nexus_school_db.json` and `nexus_ranaji_dev` are never modified.

## 2. Source-to-Destination Entity Mapping (20 Persistent Collections -> 22 Tables)

| # | JSON Collection | PostgreSQL Table(s) | Key Transformations & Constraints |
|---|---|---|---|
| 1 | `academicYears` | `academic_years` | `isCurrent` -> `is_current`; partial unique index `uq_academic_years_single_current` (`<= 1` current year). |
| 2 | `classes` | `classes` | Direct ID/name/level/archived mapping. |
| 3 | `divisions` | `divisions` | `roomNumber` -> `room_number`; FK `class_id -> classes(id)` (`ON DELETE RESTRICT`). |
| 4 | `subjects` | `subjects` | Direct `id`, `name`, `code`, `icon`. |
| 5 | `classSubjects` | `class_subjects` | Composite PK `(class_id, subject_id)` with FKs to `classes` and `subjects`. |
| 6 | `users` | `users`, `parent_children`, `teacher_assignments` | `users` normalized; `linkedStudentIds` / `childrenIds` / `student.parentId` extracted to `parent_children` (`parent_id <> student_id`); `assignedSubjects` extracted to `teacher_assignments` (`divisionId='all'` or empty -> `NULL`). |
| 7 | `questionBank` | `question_bank` | Canonical question type normalization; `options` & `correctAnswer` -> JSONB; preserves `0` points/tolerance; FKs to `subjects`, `classes`, `users(teacher_id)`. |
| 8 | `exams` | `exams`, `exam_questions` | `divisionId='all'` / null -> `is_all_divisions=TRUE, division_id=NULL`; `questions[]` extracted into `exam_questions` with deterministic `position` and `ON DELETE CASCADE`. |
| 9 | `examAttempts` | `exam_attempts` | `savedAnswers` & `processedEventIds` -> JSONB; timestamps normalized to UTC `TIMESTAMPTZ`; partial unique `uq_exam_attempts_active`. |
| 10 | `submissions` | `submissions` | `answers`, `manualGrades`, `feedback`, `questionEvaluations`, `cheatingDetails` -> JSONB; `passed` nullable (`NULL` when `pending_manual`); partial unique `uq_submissions_active_exam_student` and `uq_submissions_idempotency`. |
| 11 | `submissionAudits` | `submission_audits` | Append-only archive; full snapshot preserved in `snapshot_payload` JSONB (`archived_reason IN ('rescheduled','exam_deleted','deleted')`). |
| 12 | `loginAudits` | `login_audits` | Append-only login audit; `occurredAt` normalized to UTC `TIMESTAMPTZ`. |
| 13 | `cheatingAudits` | `cheating_audits` | Preserves `superseded` and `examDeleted` flags; retained even when exam is deleted. |
| 14 | `deletedCredentialAudits` | `deleted_credential_audits` | Append-only credential deletion audit. |
| 15 | `schoolNotices` | `school_notices` | `targetAudience`, `isPinned`, `priority`, optional `author_id`. |
| 16 | `academicConfig` | `academic_config` | Singleton `id='default'` storing `config` JSONB. |
| 17 | `appNotifications` | `notifications`, `notification_reads` | `readBy[]` extracted into `notification_reads(notification_id, user_id)`; `event_key` unique when present. |
| 18 | `studyMaterials` | `study_materials` | FKs to `subjects`, `classes`, optional `divisions`, optional `users(teacher_id)`; inline `data:` URLs rejected. |
| 19 | `supportTickets` | `support_tickets`, `ticket_replies` | `replies[]` extracted into `ticket_replies` ordered by `created_at`; `status IN ('Open','In Progress','Resolved')`. |
| 20 | `uploadedFiles` | `uploaded_files` | Metadata (`filename`, `mime_type`, `size_bytes`, `storage_path`, optional `uploaded_by`, `created_at`). |

## 3. Dependency-Safe Insertion & Reverse-Rollback Order

Insertion order (`IMPORT_DEPENDENCY_ORDER`):
1. `academic_years`
2. `classes` -> `divisions` -> `subjects` -> `class_subjects`
3. `users` -> `parent_children`, `teacher_assignments`
4. `question_bank` -> `exams` -> `exam_questions` -> `exam_attempts` -> `submissions`
5. `submission_audits`, `login_audits`, `cheating_audits`, `deleted_credential_audits`
6. `school_notices`, `academic_config`
7. `notifications` -> `notification_reads`
8. `study_materials`
9. `support_tickets` -> `ticket_replies`
10. `uploaded_files`

Rollback deletes migration-owned rows tracked in `migration_run_records` in exact reverse dependency order inside a single PostgreSQL transaction.

## 4. Unsupported / Excluded Entities & Fields

- **Runtime-excluded keys (`RUNTIME_EXCLUDED_KEYS`)**:
  - `loginRateLimits`: Ephemeral in-memory rate-limit counters; intentionally excluded from persistent relational migration.
  - `aiThreads`: Ephemeral AI tutor conversation threads; no PostgreSQL table in `001_initial_schema.sql`.
  - `GeminiServicePool`: Runtime API key health/pool state; intentionally excluded.
- **Any unknown top-level JSON keys**: Detected and explicitly reported by `validateSourceData` (`UNMAPPED_COLLECTION` finding) rather than silently discarded.
- **Denormalized display fields**: Fields such as `examTitle`, `subjectName`, `className`, `divisionName`, `teacherName`, `studentName`, `parentName`, `recipientName` in legacy JSON records are intentionally normalized to foreign-key IDs (`exam_id`, `subject_id`, `class_id`, `division_id`, `teacher_id`, `student_id`, `parent_id`, `recipient_id`) in PostgreSQL and hydrated via joins/queries at read time.
