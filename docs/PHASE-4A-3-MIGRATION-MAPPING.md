# Nexus Ranaji Examination System — Phase 4A-3 Collection-to-Table Mapping & Migration Plan

**Date:** 2026-12-04  
**Repository:** `C:\Users\malpa\Projects\nexus-github-release` (`main`, `b434a2304d366c9a069599e8d59a6877111bd218`)  
**Status:** Design Only — No data migration executed; `data/nexus_school_db.json` remains untouched.

---

## 1. Complete Mapping: 20 Persisted Collections → 25 PostgreSQL Tables

| # | JSON Collection | Target Table(s) | PK Mapping | Foreign Keys | JSONB Fields | Access Points (`server.ts`) | Transformations / Orphan & Duplicate Handling | Tx Required |
|---|---|---|---|---|---|---|---|---|
| 1 | `academicYears` | `academic_years` | `id` → `id` | None | None | Startup / admin academic APIs | Ensure at most one `is_current = TRUE` (`uq_academic_years_single_current`) | Single-row |
| 2 | `classes` | `classes` | `id` → `id` | None | None | `/api/admin/classes`, `/api/teacher/classes`, `/api/classes` | Preserve `archived` flag; reject delete if referenced | Single-row |
| 3 | `divisions` | `divisions` | `id` → `id` | `class_id` → `classes(id)` | None | `/api/admin/classes`, `/api/teacher/classes` | Reject/quarantine orphan `classId`; enforce `(class_id, name)` | Single-row |
| 4 | `subjects` | `subjects` | `id` → `id` | None | None | `/api/admin/classes`, `/api/teacher/classes` | Preserve `code`, `icon` | Single-row |
| 5 | `classSubjects` | `class_subjects` | `(classId, subjectId)` | `class_id` → `classes`, `subject_id` → `subjects` | None | `/api/admin/classes`, exam/QB validation | Deduplicate `(classId, subjectId)` pairs during ETL | Multi-row tx on update |
| 6 | `users` | `users`, **`parent_children`**, **`teacher_assignments`** | `users.id`; `parent_children(parent_id, student_id)`; `teacher_assignments.id` (`BIGSERIAL`) | `users.class_id` → `classes`, `users.division_id` → `divisions`; join FKs to `users`, `classes`, `divisions`, `subjects` | None | `/api/auth/*`, `/api/admin/*`, `/api/teacher/users*`, `/api/parent/*`, `/api/student/*` | Reconcile `parentId` + `childrenIds[]` into `parent_children`; expand `assignedSubjects[]` into `teacher_assignments` (`divisionId: 'all'`/`''` → `NULL`); normalize `email` uniqueness (`uq_users_email_lower`) | Multi-table tx |
| 7 | `questionBank` | `question_bank` | `id` → `id` | `subject_id` → `subjects`, `class_id` → `classes`, `teacher_id` → `users` (`SET NULL`) | `options`, `correct_answer` | `/api/teacher/question-bank*`, `/api/teacher/bulk-questions` | Normalize `type` via `normalizeQuestionType`; unify `points`/`marks` → `points` | Single/batch tx |
| 8 | `loginAudits` | `login_audits` | `id` → `id` | Optional `user_id` (not FK-enforced so historical logs survive user deletion) | None | `/api/auth/*login`, `/api/admin/audits` | `timestamp` → `occurred_at` (`TIMESTAMPTZ`) | Append-only |
| 9 | `cheatingAudits` | `cheating_audits` | `id` → `id` | No hard FK on `exam_id`/`student_id` so audit evidence survives exam/user deletion | None | `/api/student/cheating-event`, `/api/teacher/reschedule`, `/api/admin/audits` | Preserve `superseded`, `superseded_reason`, `exam_deleted` | Within proctor/reschedule/delete tx |
| 10 | `deletedCredentialAudits` | `deleted_credential_audits` | `id` → `id` | None (immutable historical record) | None | `DELETE /api/admin/users/:id`, `/api/admin/audits` | `timestamp` → `deleted_at` | Within user-delete tx |
| 11 | `schoolNotices` | `school_notices` | `id` → `id` | `author_id` → `users` (`SET NULL`) | None | `/api/notices*` | Map `targetAudience` → `target_audience` | Single-row |
| 12 | `academicConfig` | `academic_config` | Singleton `id = 'default'` | None | `test_badges`, `overall_badges`, `standing_tiers` | `/api/student/exams`, `/api/student/profile`, `/api/teacher/academic-rules` | Upsert singleton `'default'` row | Single-row |
| 13 | `appNotifications` | `notifications`, **`notification_reads`** | `notifications.id`; `notification_reads(notification_id, user_id)` | `target_user_id` → `users` (`CASCADE`); `notification_reads` FKs → `notifications`, `users` | `metadata` | `/api/notifications*`, exam lifecycle helpers | Map legacy `read: true` → `legacy_read_all = TRUE`; expand `readBy[]` into `notification_reads` (`ON CONFLICT DO NOTHING`) | Within triggering tx |
| 14 | `exams` | `exams`, **`exam_questions`** | `exams.id`; `exam_questions(exam_id, id)` | `subject_id` → `subjects`, `class_id` → `classes`, `division_id` → `divisions`, `teacher_id` → `users` (`SET NULL`) | `exam_questions.options`, `exam_questions.correct_answer` | `/api/teacher/exams*`, `/api/student/exams`, `/api/exams/:id/*` | Normalize `classId \|\| targetClassId`; `divisionId === 'all'` → `is_all_divisions = TRUE, division_id = NULL`; expand `questions[]` with `position` | Multi-table tx |
| 15 | `submissions` | `submissions` | `id` → `id` | `exam_id` → `exams` (`CASCADE`), `student_id` → `users` (`CASCADE`), `class_id` → `classes`, `division_id` → `divisions`, `rescheduled_by`/`evaluated_by` → `users` | `answers`, `manual_grades`, `feedback`, `question_evaluations`, `cheating_details` | `/api/exams/:id/submit`, `/api/exams/:id/review`, `/api/teacher/submissions*`, `/api/parent/*` | Enforce `uq_submissions_active_exam_student` and `uq_submissions_idempotency` | Atomic tx with attempt & bonus |
| 16 | `submissionAudits` | `submission_audits` | `audit_id` (`BIGSERIAL`) + `submission_id` | None (detached snapshot survives deletion) | `snapshot_payload` | `/api/teacher/reschedule`, `DELETE /api/teacher/exams/:id`, `DELETE /api/teacher/submissions/:id` | Wrap full JSON submission object into `snapshot_payload` so repeated reschedules never collide on `submission.id` | Within reschedule/delete tx |
| 17 | `studyMaterials` | `study_materials` | `id` → `id` | `subject_id` → `subjects`, `class_id` → `classes`, `division_id` → `divisions`, `teacher_id` → `users` | None | `/api/materials*` | Normalize `divisionId === 'all'` → `NULL` | Single-row |
| 18 | `supportTickets` | `support_tickets`, **`ticket_replies`** | `support_tickets.id`; `ticket_replies.id` | `parent_id`, `student_id`, `recipient_id` → `users`; `ticket_replies.ticket_id` → `support_tickets` (`CASCADE`) | None | `/api/tickets*` | Expand `replies[]` into `ticket_replies` ordered by `timestamp` | Multi-table tx |
| 19 | `examAttempts` | `exam_attempts` | `id` → `id` | `exam_id` → `exams` (`CASCADE`), `student_id` → `users` (`CASCADE`) | `saved_answers`, `processed_event_ids` | `GET /api/exams/:id/take`, `PUT /api/exams/:id/attempt/answers`, `POST /api/exams/:id/submit`, `/api/teacher/reschedule` | Enforce `uq_exam_attempts_active` (`WHERE NOT rescheduled`) | Row-locked tx (`FOR UPDATE`) |
| 20 | `uploadedFiles` | `uploaded_files` | `filename` → `filename` | `uploaded_by` → `users` (`SET NULL`) | None | `/api/storage/upload`, `/api/storage/*` | Verify matching file exists in storage; track `is_private` | Single-row |

### Expanded Relational Tables Summary (5 Additional Tables)
1. `parent_children` ← derived from `users.parentId` + `users.childrenIds[]`
2. `teacher_assignments` ← derived from `users.assignedSubjects[]`
3. `exam_questions` ← derived from `exams.questions[]`
4. `notification_reads` ← derived from `appNotifications.readBy[]`
5. `ticket_replies` ← derived from `supportTickets.replies[]`

### Runtime-Only Structures (Excluded from PostgreSQL Persistence)
1. `loginRateLimits` (`server.ts` L3521): Sliding 15-minute failed-login counter (`Map<string, LoginAttemptRecord>`).
2. `aiThreads` (`server.ts` L1238): Ephemeral per-user AI tutor conversation cache (max 3 threads).
3. `GeminiServicePool` (`server.ts` L944): In-memory API key cooldown/quota tracking.

---

## 2. Future JSON-to-PostgreSQL Migration & Rollback Strategy

1. **Read-Only Source Extraction & Baseline Lock:**
   - Compute and log SHA-256 of `data/nexus_school_db.json` before extraction; open file read-only.
2. **Preflight Validation & Reconciliation:**
   - Validate all question types (`normalizeQuestionType`), `points`/`marks` parity, `end_time > start_time`, email/username uniqueness, and phone normalization.
   - Reconcile `users.parentId` and `users.childrenIds` bidirectionally into `parent_children`, flagging any non-parent/non-student IDs or orphan references.
   - Detect any orphan `classId`/`divisionId`/`subjectId` references before writing to PostgreSQL; halt if unresolved orphans exist.
3. **Deterministic Topological Import Order (Single `BEGIN ... COMMIT` Transaction):**
   1. `academic_years`, `classes`, `divisions`, `subjects`, `class_subjects`, `academic_config`
   2. `users`, `parent_children`, `teacher_assignments`
   3. `question_bank`, `exams`, `exam_questions`
   4. `exam_attempts`, `submissions`, `submission_audits`, `cheating_audits`
   5. `notifications`, `notification_reads`, `school_notices`, `study_materials`, `support_tickets`, `ticket_replies`, `uploaded_files`, `login_audits`, `deleted_credential_audits`
   *(Preserve all existing string IDs deterministically; advance `BIGSERIAL` sequences after import if needed.)*
4. **Reconciliation & Parity Checks:**
   - Verify exact per-table row counts against JSON counts (plus expanded child counts for `parent_children`, `teacher_assignments`, `exam_questions`, `notification_reads`, `ticket_replies`).
   - Verify `SUM(submissions.score)`, `SUM(users.bonus_points)`, active submission count, and password hash count match 100%.
   - Emit structured migration logs with counts and IDs only—**zero** passwords, hashes, JWTs, or student PII.
5. **Cutover & Rollback Decision Criteria:**
   - **Cutover allowed only when:** 0 preflight errors, 100% parity counts/sums match, staging smoke + full test suite pass against PostgreSQL.
   - **Immediate Rollback Trigger:** Any `5xx` spike, failed parity check, or auth/submission error post-cutover → switch `PERSISTENCE_MODE=json` (or `DATABASE_URL=`) pointing to the preserved, unmodified `data/nexus_school_db.json` backup and restore pre-cutover PostgreSQL snapshot.
