# Nexus Ranaji Examination System — Phase 4A-1 PostgreSQL Database Design

**Date:** 2026-12-04  
**Repository:** `C:\Users\malpa\Projects\nexus-github-release` (`main`, `b434a2304d366c9a069599e8d59a6877111bd218`)  
**Status:** Design & DDL Foundation Only (Runtime remains JSON-backed; no migrations executed)

---

## 1. Resolution of Collection / Entity Count

Phase 3D noted 20 in-memory collections vs. 23 proposed relational entities. Direct inspection of `getSystemStatePayload()` (`server.ts` L2538–2561) and `applyLoadedState()` (`server.ts` L2563–2587) confirms:

- **20 top-level persisted JSON keys** exist in `STATE_FILE` (`DB_FILE` / `data/nexus_school_db.json`).
- **3 runtime-only / transient structures** exist in `server.ts` and are **not** persisted in `getSystemStatePayload()`: `loginRateLimits` (`Map`, L3521), `aiThreads` (in-memory AI tutor threads), and `GeminiServicePool` key cooldown state.
- **25 normalized PostgreSQL tables** are required in `migrations/postgres/001_initial_schema.sql` because 4 top-level JSON collections contain embedded arrays/relationships (`users` → `parent_children` + `teacher_assignments`; `exams` → `exam_questions`; `appNotifications` → `notification_reads`; `supportTickets` → `ticket_replies`).

---

## 2. Verified Persisted Collection Inventory

| # | JSON Key | Source Location (`server.ts`) | Primary ID | Key Fields & Types | Relationships | Optional / Nullable | Integrity Risks in JSON |
|---|---|---|---|---|---|---|---|
| 1 | `academicYears` | L1132 | `id` (string) | `name`, `isCurrent` (boolean) | Standalone lookup | — | Multiple `isCurrent: true` not prevented |
| 2 | `classes` | L1137 | `id` (string) | `name`, `level` (int), `archived` (bool) | Referenced by `divisions`, `users`, `exams`, `questionBank`, `studyMaterials`, `classSubjects` | `archived` | Deleting/archiving class leaves orphan refs |
| 3 | `divisions` | L1143 | `id` (string) | `classId`, `name`, `roomNumber`, `archived` | `classId` -> `classes.id` | `roomNumber`, `archived` | `divisionId: 'all'` sentinel used on exams |
| 4 | `subjects` | L1150 | `id` (string) | `name`, `code`, `icon` | Referenced by `classSubjects`, `exams`, `questionBank`, `studyMaterials` | `code`, `icon` | No unique check on `code` |
| 5 | `classSubjects` | L1159 | `(classId, subjectId)` | `classId`, `subjectId` | Composite link `classes` <-> `subjects` | — | Duplicate pairs possible without PK |
| 6 | `users` | L1178 | `id` (string) | `name`, `username`, `email`, `phone`, `role`, `password`, `mustChangePassword`, `rollNo`, `employeeId`, `classId`, `divisionId`, `parentId`, `childrenIds[]`, `assignedSubjects[]`, `bonusPoints`, `createdAt` | `classId` -> `classes`, `divisionId` -> `divisions`, `parentId`/`childrenIds` -> `users`, `assignedSubjects` -> `(classId, divisionId, subjectId)` | `email`, `phone`, `rollNo`, `employeeId`, `classId`, `divisionId`, `parentId`, `childrenIds`, `assignedSubjects`, `bonusPoints` | Bidirectional `parentId`/`childrenIds` drift; non-atomic `bonusPoints` updates; phone format variants |
| 7 | `questionBank` | L1323 | `id` (string) | `text`, `type`, `options[]`, `correctAnswer`, `tolerance`, `explanation`, `points`, `marks`, `subjectId`, `classId`, `chapterName`, `difficulty`, `teacherId`, `imageUrl`, `inQuestionBank`, `createdAt`, `updatedAt` | `classId` -> `classes`, `subjectId` -> `subjects`, `teacherId` -> `users` | `correctAnswer` (subjective), `tolerance`, `explanation`, `imageUrl`, `updatedAt` | Dual `points`/`marks` fields; `correctAnswer` polymorphic (`string \| string[] \| number`) |
| 8 | `loginAudits` | L1432 | `id` (string) | `timestamp`, `userId`, `userName`, `role`, `identifier`, `ipAddress`, `userAgent`, `status`, `failureReason` | Optional `userId` -> `users.id` (nullable for failed unknown logins) | `userId`, `failureReason` | Unbounded append growth |
| 9 | `cheatingAudits` | L1490 | `id` (string) | `timestamp`, `studentId`, `studentName`, `studentRollNo`, `examId`, `examTitle`, `violationCount`, `actionTaken`, `details`, `superseded`, `supersededAt`, `supersededReason`, `examDeleted` | `studentId` -> `users`, `examId` -> `exams` (retained if exam deleted) | `superseded*`, `examDeleted` | Must survive exam deletion/reschedule for audit integrity |
| 10 | `deletedCredentialAudits` | L1529 | `id` (string) | `timestamp`, `deletedUserId`, `deletedUserName`, `role`, `identifier`, `deletedBy`, `reason` | Immutable historical log | `reason` | Must survive user deletion |
| 11 | `schoolNotices` | L1553 | `id` (string) | `title`, `content`, `category`, `targetAudience`, `authorId`, `authorName`, `authorRole`, `createdAt` | Optional `authorId` -> `users.id` | `authorId` | Unbounded if pruning disabled |
| 12 | `academicConfig` | L1597 | singleton (`id = 'default'`) | `testBadges[]`, `overallBadges[]`, `standingTiers[]` | Institutional rules | — | Missing keys caused 500 in Phase 3B staging seed |
| 13 | `appNotifications` | L1618 | `id` (string) | `title`, `message`, `category`, `targetRole`, `targetUserId`, `linkTab`, `linkId`, `metadata`, `eventKey`, `timestamp`, `read` (legacy), `readBy[]` | Optional `targetUserId` -> `users.id` | `targetUserId`, `linkId`, `eventKey`, `metadata` | Legacy `read: true` vs `readBy[]`; no unique constraint on `(eventKey, targetRole, targetUserId)` |
| 14 | `exams` | L1725 | `id` (string) | `title`, `description`, `subjectId`, `classId`, `divisionId`, `teacherId`, `status`, `startTime`, `endTime`, `durationMinutes`, `passingScore`, `totalMarks`, `questionCount`, `questions[]`, `createdAt` | `subjectId`, `classId`, `divisionId` (`'all'` or FK), `teacherId` -> `users` | `description` | Legacy `targetClassId`/`targetDivisionId` aliases; embedded `questions[]` |
| 15 | `submissions` | L1999 | `id` (string) | `examId`, `studentId`, `classId`, `divisionId`, `answers`, `manualGrades`, `feedback`, `questionEvaluations`, `score`, `totalMarks`, `percentage`, `passed`, `evaluationStatus`, `status`, `bonusPointsAwarded`, `bonusPointsReversed`, `cheatingFlagged`, `cheatingDetails`, `rescheduled`, `deleted`, `idempotencyKey`, `submittedAt`, `evaluatedBy`, `evaluatedAt` | `examId` -> `exams`, `studentId` -> `users` | `manualGrades`, `feedback`, `idempotencyKey`, `evaluatedBy`, `evaluatedAt`, `passed` (null while `pending_manual`) | Race condition risk on duplicate submit without partial unique index |
| 16 | `submissionAudits` | L2535 | `id` (snapshot) | Copy of `submissions` + `archivedReason`, `archivedAt`, `archivedBy`, `deleted`, `deletedAt`, `deletedBy` | Historical snapshot | — | Same `id` as original submission if rescheduled multiple times (needs own `audit_id` PK) |
| 17 | `studyMaterials` | L2277 | `id` (string) | `title`, `description`, `subjectId`, `classId`, `divisionId`, `teacherId`, `type`, `url`, `fileName`, `fileSize`, `createdAt` | `subjectId`, `classId`, `teacherId` -> `users` | `description`, `fileName`, `fileSize` | Links to local `/uploads/` files |
| 18 | `supportTickets` | L2333 | `id` (string) | `parentId`, `studentId`, `recipientId`, `subject`, `category`, `message`, `status`, `priority`, `createdAt`, `updatedAt`, `replies[]` | `parentId`, `studentId`, `recipientId` -> `users` | `recipientId`, `replies` | Duplicate check relies on 1h scan |
| 19 | `examAttempts` | L2534 | `id` (string) | `examId`, `studentId`, `startedAt`, `completedAt`, `savedAnswers`, `serverViolationCount`, `processedEventIds[]`, `status`, `rescheduled` | `examId` -> `exams`, `studentId` -> `users` | `completedAt`, `rescheduled` | Concurrent autosave + submit needs row lock (`FOR UPDATE`) |
| 20 | `uploadedFiles` | L2536 | `filename` (string) | `filename`, `uploadedBy`, `uploaderRole`, `isPrivate`, `createdAt` | `uploadedBy` -> `users.id` | `isPrivate` | Metadata can desync from `uploads/` disk |

---

## 3. PostgreSQL Schema & Design Decisions (`migrations/postgres/001_initial_schema.sql`)

- **25 Tables:** `academic_years`, `classes`, `divisions`, `subjects`, `class_subjects`, `users`, `parent_children`, `teacher_assignments`, `question_bank`, `exams`, `exam_questions`, `exam_attempts`, `submissions`, `submission_audits`, `cheating_audits`, `notifications`, `notification_reads`, `school_notices`, `study_materials`, `support_tickets`, `ticket_replies`, `uploaded_files`, `login_audits`, `deleted_credential_audits`, `academic_config`.
- **Justified JSONB Usage:**
  - `options` (`question_bank`, `exam_questions`): Small bounded option list `{ id, text }[]` always read/written with the question.
  - `correct_answer` (`question_bank`, `exam_questions`): Polymorphic across 7 question types (`string | string[] | number | null`).
  - `saved_answers` (`exam_attempts`), `answers` / `manual_grades` / `feedback` / `question_evaluations` / `cheating_details` (`submissions`): Dynamic per-question maps keyed by `questionId`; avoids high-churn EAV row locks during 5-second autosave while keeping `submissions` atomic.
  - `metadata` (`notifications`) and `test_badges` / `overall_badges` / `standing_tiers` (`academic_config`).
- **Key Constraints & Indexes:**
  - Partial unique index `uq_submissions_active_exam_student` on `submissions (exam_id, student_id) WHERE NOT rescheduled AND NOT deleted` enforces one active submission per student/exam at the DB level.
  - Partial unique index `uq_submissions_idempotency` on `submissions (exam_id, student_id, idempotency_key) WHERE idempotency_key IS NOT NULL`.
  - Partial unique index `uq_exam_attempts_active` on `exam_attempts (exam_id, student_id) WHERE NOT rescheduled`.
  - Partial unique index `uq_notifications_event_recipient` on `notifications (event_key, target_role, COALESCE(target_user_id, '')) WHERE event_key IS NOT NULL` prevents duplicate lifecycle notifications at the DB level.
  - `ON DELETE RESTRICT` on historical submissions/exams/classes; `ON DELETE SET NULL` on audit `exam_id`/`user_id` references where audit logs must outlive deleted records.

---

## 4. Transaction Boundaries (Target Phase 4A-2+ Design)

*(Note: These transaction boundaries are designed for the upcoming PostgreSQL repository layer; no live DB concurrency test has been executed yet.)*

1. **Start Exam Attempt (`GET /api/exams/:id/take`):** `BEGIN` -> `SELECT ... FOR UPDATE` on `exams` (verify `published` and window) and `exam_attempts` -> `INSERT ... ON CONFLICT DO NOTHING` -> `COMMIT`.
2. **Save Answer (`PUT /api/exams/:id/attempt/answers`):** `BEGIN` -> `SELECT ... FOR UPDATE` on `exam_attempts` (verify `status = 'in_progress'` and `now <= started_at + duration + grace`) -> `UPDATE exam_attempts SET saved_answers = ...` -> `COMMIT`.
3. **Submit Exam & Duplicate Prevention (`POST /api/exams/:id/submit`):** `BEGIN` -> check `idempotency_key` -> `SELECT ... FOR UPDATE` on `exam_attempts` -> `INSERT INTO submissions` (protected by `uq_submissions_active_exam_student`) -> `UPDATE users SET bonus_points = bonus_points + ...` -> `UPDATE exam_attempts SET status = 'completed'` -> `INSERT INTO notifications ... ON CONFLICT DO NOTHING` -> `COMMIT`.
4. **Evaluate Subjective Answers (`PATCH /api/teacher/submissions/:id/evaluate`):** `BEGIN` -> `SELECT ... FOR UPDATE` on `submissions` -> recompute score/percentage/bonus delta -> `UPDATE submissions` -> `UPDATE users SET bonus_points = GREATEST(0, bonus_points - prev + next)` -> `INSERT INTO notifications` -> `COMMIT`.
5. **Reschedule Exam (`POST /api/teacher/reschedule`):** `BEGIN` -> `SELECT ... FOR UPDATE` on `submissions` -> reverse `bonus_points` once (`bonus_points_reversed = TRUE`) -> `UPDATE submissions SET rescheduled = TRUE` -> `INSERT INTO submission_audits` -> `DELETE/ARCHIVE active exam_attempts` -> `UPDATE cheating_audits SET superseded = TRUE` -> `INSERT INTO notifications` -> `COMMIT`.
6. **Cancel Exam (`PUT /api/teacher/exams/:id`):** `BEGIN` -> `UPDATE exams SET status = 'cancelled'` -> `INSERT INTO notifications` -> `COMMIT`.
7. **Delete Exam (`DELETE /api/teacher/exams/:id`):** `BEGIN` -> `SELECT ... FOR UPDATE` on active `submissions` -> reverse `bonus_points` -> `INSERT INTO submission_audits (archived_reason = 'exam_deleted')` -> mark `cheating_audits.exam_deleted = TRUE, superseded = TRUE` -> `INSERT INTO notifications` -> `DELETE FROM exams WHERE id = $1` (cascades `exam_questions`, `exam_attempts`, active `submissions`) -> `COMMIT`.
8. **Create / Update Notifications:** `INSERT ... ON CONFLICT DO NOTHING` (`uq_notifications_event_recipient`) and `INSERT INTO notification_reads (notification_id, user_id) ON CONFLICT DO NOTHING` inside the same transaction as the triggering mutation.

---

## 5. JSON-to-PostgreSQL Migration & Rollback Strategy

1. **Read-Only Extraction:** Read `data/nexus_school_db.json` with SHA-256 checksum logged before start; never mutate source JSON.
2. **Schema Validation & Normalization:** Validate canonical question types (`src/lib/questionTypes.ts`), `points`/`marks` parity, `divisionId` (`'all'` -> `NULL` or explicit `'all'` sentinel), and reconcile `users.parentId` + `users.childrenIds` into deduplicated `parent_children` rows.
3. **Orphan & Duplicate Detection:** Pre-flight dry-run report listing any dangling `classId`/`subjectId`/`examId` references or duplicate `username`/`email`/`phone` records before any DB write.
4. **Transactional Import:** Single `BEGIN ... COMMIT` import in topological parent-to-child order (`academic_years`, `classes`, `divisions`, `subjects`, `users`, `parent_children`, `teacher_assignments`, `question_bank`, `exams`, `exam_questions`, `exam_attempts`, `submissions`, audits, notifications, tickets, materials, files, config).
5. **Parity Verification & Logging:** Compare source JSON counts, `SUM(submissions.score)`, `SUM(users.bonus_points)`, and bcrypt hash presence against PostgreSQL row counts/sums. Log only IDs/counts—never passwords, tokens, or PII.
6. **Rollback:** Keep `data/nexus_school_db.json` intact and read-only during cutover; if cutover fails, revert app env (`DATABASE_URL=`) to preserved JSON state (with pre-cutover DB snapshot retained).

---

### 6. Open Questions / Unresolved Assumptions
- **Legacy `submissionAudits` IDs:** Existing `submissionAudits` snapshots reuse the original `submission.id`; the PostgreSQL table uses a dedicated `audit_id BIGSERIAL PRIMARY KEY` so multiple reschedules of the same submission do not collide.
- **Legacy `read: true` on old notifications:** Needs a `legacy_read_all BOOLEAN DEFAULT FALSE` column on `notifications` so historical `read: true` notifications remain read for all users without backfilling every user into `notification_reads`.
- **PostgreSQL Availability:** `psql` is not installed in this local environment; DDL syntax and runtime execution against a live PostgreSQL instance remain pending until Phase 4A-2/provisioning.
