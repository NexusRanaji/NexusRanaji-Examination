# Nexus Ranaji Examination System — Phase 4A-3 PostgreSQL Repository & Adapter Design

**Date:** 2026-12-04  
**Repository:** `C:\Users\malpa\Projects\nexus-github-release` (`main`, `b434a2304d366c9a069599e8d59a6877111bd218`)  
**Status:** Design Only — Runtime remains JSON-backed (`saveStateToDisk()`). No repository code implemented yet.

---

## 1. Repository Responsibilities & Adapter Architecture

To migrate cleanly from the 20 in-memory arrays in `server.ts` without rewriting Express routes or weakening Phase 1A–1C authorization checks, the persistence layer is organized behind a **StorageAdapter / Repository Facade** (`server/repositories/`):

- **`StorageAdapter` Interface (`json` vs `postgres`):**
  - `JsonFileAdapter` (current default when `PERSISTENCE_MODE=json` or `DATABASE_URL` unset): wraps existing `loadStateFromDisk()` / `saveStateToDisk()` atomic temp-file behavior.
  - `PostgresAdapter` (target Phase 4A-4+ when `PERSISTENCE_MODE=postgres`): delegates domain operations to domain repositories backed by `pg.Pool` and `withTransaction(...)`.
- **Domain Repositories (8 focused modules):**
  1. `AcademicStructureRepo`: `academic_years`, `classes`, `divisions`, `subjects`, `class_subjects`, `academic_config`.
  2. `UserAuthRepo`: `users`, `parent_children`, `teacher_assignments`, `login_audits`, `deleted_credential_audits`.
  3. `QuestionBankRepo`: `question_bank`.
  4. `ExamRepo`: `exams`, `exam_questions`.
  5. `AttemptSubmissionRepo`: `exam_attempts`, `submissions`, `submission_audits`, `cheating_audits`.
  6. `NotificationRepo`: `notifications`, `notification_reads`.
  7. `CommunicationRepo`: `school_notices`, `study_materials`, `support_tickets`, `ticket_replies`.
  8. `StorageMetadataRepo`: `uploaded_files`.
- **Runtime-Only Structures Excluded from DB:**
  - `loginRateLimits` (`server.ts` L3521), `aiThreads` (`server.ts` L1238), and `GeminiServicePool` cooldown state remain in-memory (with `loginRateLimits` optionally backed by a shared store later for multi-instance scaling). They must **never** be persisted as school academic data.

---

## 2. Database Connection & Pool Lifecycle

Building on `server/db.ts` (`createPool`, L129–140):
- **Pool Sizing:** `max: Number(process.env.PG_POOL_MAX || 10)`, `idleTimeoutMillis: 30000`, `connectionTimeoutMillis: 12000`.
- **TLS Policy:** Localhost (`localhost`/`127.0.0.1`) allows non-TLS for local dev (`nexus_ranaji_dev`); remote/production PostgreSQL enforces SSL (`ssl: { rejectUnauthorized: true }` when CA provided, or managed provider TLS).
- **Startup & Shutdown:**
  - Startup checks `SELECT 1` and verifies schema migration version (`schema_migrations` table) before listening.
  - Graceful `SIGTERM`/`SIGINT` (`server.ts` L8667–8693) stops accepting new HTTP requests, awaits in-flight queries, calls `await pool.end()`, and exits cleanly.

---

## 3. Transaction Management (`withTransaction`)

```ts
// Target pattern (not yet implemented in server.ts)
export async function withTransaction<T>(
  fn: (client: pg.PoolClient) => Promise<T>,
  isolation: 'READ COMMITTED' | 'SERIALIZABLE' = 'READ COMMITTED'
): Promise<T>
```
- Acquires a dedicated `PoolClient` from `pool.connect()`.
- Executes `BEGIN` (or `BEGIN ISOLATION LEVEL SERIALIZABLE`), runs `fn(client)`, and executes `COMMIT`.
- On any thrown error, executes `ROLLBACK` (ignoring rollback error only if client is already disconnected) and always calls `client.release()` in `finally`.
- **Nested calls** pass the active `PoolClient` (`tx`) down to repository methods so multi-step workflows (e.g., submit + bonus + attempt close + notification) share one atomic transaction.

---

## 4. Error Handling & SQL Injection Prevention

- **100% Parameterized Queries:** Every SQL statement uses `$1, $2, ...` bind parameters; dynamic `ORDER BY` or filter keys are mapped strictly through explicit allowlists (`Record<string, string>`).
- **PostgreSQL Error Mapping:**
  - `23505` (`unique_violation`): mapped to `409 Conflict` (e.g., duplicate `username`, `email`, active submission `uq_submissions_active_exam_student`, or `idempotencyKey` replay).
  - `23503` (`foreign_key_violation`): mapped to `400 Bad Request` / `404 Not Found` (invalid `classId`, `subjectId`, `divisionId`, `examId`).
  - `23514` (`check_violation`): mapped to `400 Bad Request` (invalid `role`, `status`, `passing_score`, `end_time <= start_time`).
  - `40001` (`serialization_failure`) / `40P01` (`deadlock_detected`): bounded retry (up to 2 retries with jitter) for idempotent transactions, or `503` if exhausted.
  - Connection/pool errors (`ECONNREFUSED`, `57P01`): mapped to `503 Service Unavailable` with `requestId`, never falling back silently to stale in-memory state.

---

## 5. Migration & Version Management

- Track applied migrations in `schema_migrations (version TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`.
- `migrations/postgres/001_initial_schema.sql` is version `001`.
- Forward-only SQL migrations (`002_...sql`, etc.) executed via a dedicated CLI runner (`scripts/migrate.ts` in Phase 4A-4+), never inside HTTP request handlers (`POST /api/database/connect` stays `403`).

---

## 6. Model Mapping, JSONB, Nullable Relations & Timestamps

- **Row Mappers:** Pure `toDomain*(row)` and `toDb*(entity)` functions translate `snake_case` columns ↔ `camelCase` TypeScript models (`password_hash` ↔ internal auth only, never returned by `publicUser()`).
- **JSONB Fields (16 columns):** Typed via TypeScript interfaces (`QuestionOptionItem[]`, `Record<string, unknown>` for `saved_answers` / `answers` / `manual_grades` / `feedback`, `Record<string, any>` for `question_evaluations` / `cheating_details` / `metadata`, and `AcademicConfig`).
- **Nullable `division_id` Semantics:**
  - Exam targeting `'all'` divisions maps to `exams.is_all_divisions = TRUE, division_id = NULL`; specific division maps to `is_all_divisions = FALSE, division_id = <divId>`.
  - Teacher assignments covering all divisions in a class map to `teacher_assignments.division_id = NULL` (enforced unique via `uq_teacher_assignments_scope` on `COALESCE(division_id, '')`).
- **Timestamps & Timezone:** All timestamps stored as `TIMESTAMPTZ` in UTC (`new Date().toISOString()` on write; ISO-8601 UTC strings returned to frontend, formatted locally by `src/lib/dateTime.ts`).
- **Pagination:** Existing `paginateArray` is replaced in SQL queries with `LIMIT $n OFFSET $m` + `COUNT(*) OVER()` (or separate `COUNT(*)`), backed by composite indexes (`idx_exams_class_status_window`, `idx_submissions_student_id`, `idx_notifications_recipient`).

---

## 7. Health / Readiness Checks & Safe Logging

- **`GET /healthz` (Liveness):** Returns `200 {"status":"ok"}` if the Node HTTP loop is responsive.
- **`GET /api/health` (Readiness in PostgreSQL mode):** Executes `SELECT 1` with a 2-second timeout; returns `200 {"status":"ok","database":"connected"}` or `503 {"status":"degraded"}` when DB is unreachable.
- **Safe Logging:** Log only `requestId`, `method`, `path`, `status`, `pgCode`, `durationMs`, and entity IDs. Never log `password`, `password_hash`, `JWT_SECRET`, `DATABASE_URL`, `Authorization` headers, or raw student answers.

---

## 8. Critical Transaction Designs

| Operation | Validation & AuthZ | Rows Read / Locked (`FOR UPDATE`) | Rows Written (Single `BEGIN...COMMIT`) | Idempotency / Retry / Rollback |
|---|---|---|---|---|
| **1. Create Exam & Questions** | `requireRole('teacher','superadmin')`, `canTeacherAccessClass/Subject`, `validateAndNormalizeExamConfig`, `validateAndNormalizeQuestionInput` | Read `classes`, `divisions`, `subjects`, `class_subjects` | Insert `exams`; bulk-insert `exam_questions`; if `published`, insert `notifications` | Rollback leaves 0 exam/question/notification rows; retry safe with new ID |
| **2. Start Exam Attempt (`GET /take`)** | `canStudentTakeExam` (`published`, window open, `doesExamMatchStudent`, not submitted/expired) | `SELECT ... FOR UPDATE` on active `exam_attempts` (and `exams`) | `INSERT INTO exam_attempts ... ON CONFLICT DO NOTHING` | Concurrent `/take` calls return the single active attempt; `correct_answer` stripped |
| **3. Save Answers (`PUT /attempt/answers`)** | `canStudentTakeExam`, attempt `in_progress`, server clock `<= started_at + duration + grace` | `SELECT ... FOR UPDATE` on `exam_attempts` (`uq_exam_attempts_active`) | `UPDATE exam_attempts SET saved_answers = saved_answers \|\| $jsonb` | Row lock serializes rapid autosave bursts; expired attempt rolls back with `403` |
| **4. Submit Attempt (`POST /submit`)** | `canStudentTakeExam` (+ grace), server-side `gradeQuestionResponse`, score clamped `0..totalMarks` | Check `idempotency_key` (`uq_submissions_idempotency`); `SELECT ... FOR UPDATE` on `exam_attempts` and `users` (student) | Insert `submissions` (`uq_submissions_active_exam_student`); update `exam_attempts.status = 'completed'`; if objective-only, increment `users.bonus_points`; insert `notifications` (`submitted` + optional `results_published`) | `23505` on `idempotency_key` returns `200` cached replay; `23505` on active submission returns `409`; rollback prevents partial score/bonus |
| **5. Evaluate Subjective Answers** | `requireRole('teacher','superadmin')`, class & exam ownership check, bounds `0..maxPoints` | `SELECT ... FOR UPDATE` on `submissions` and `users` (student); read `exam_questions` | Update `submissions` (`manual_grades`, `score`, `percentage`, `passed`, `evaluation_status`, `bonus_points_awarded`); adjust `users.bonus_points` by `(nextBonus - prevBonus)` clamped `>= 0`; insert `results_published` notification | Atomic bonus delta prevents double-awarding on re-evaluation |
| **6. Bonus Point Reversal (`reverseSubmissionBonusPointsOnce`)** | Internal helper inside reschedule/delete transaction | `SELECT ... FOR UPDATE` on `submissions` and `users` | Only if `bonus_points_reversed = FALSE`: `users.bonus_points = GREATEST(0, bonus_points - bonus_points_awarded)` + set `bonus_points_reversed = TRUE` | Flag guard + row lock guarantees exact-once reversal |
| **7. Reschedule Exam** | `requireRole('teacher','superadmin')`, class & exam ownership check | `SELECT ... FOR UPDATE` on active `submissions`, `exam_attempts`, `users` | Reverse bonus once; `UPDATE submissions SET rescheduled = TRUE`; insert `submission_audits` snapshot; mark/delete active `exam_attempts`; `UPDATE cheating_audits SET superseded = TRUE`; insert `rescheduled` notifications | Full rollback on any failure; preserves `submission_audits` & `cheating_audits` |
| **8. Cancel / Delete Exam** | `requireRole('teacher','superadmin')`, class & exam ownership check | Cancel: `exams` row. Delete: `SELECT ... FOR UPDATE` on `exams` and active `submissions` | Cancel: `UPDATE exams SET status = 'cancelled'` + notifications. Delete: reverse bonus; archive active submissions to `submission_audits`; mark `cheating_audits.exam_deleted = TRUE, superseded = TRUE`; insert `deleted` notifications; `DELETE FROM exams` | Cascade deletes `exam_questions`, `exam_attempts`, active `submissions` while preserving audit tables |
| **9. Notifications & Read State** | `isNotificationVisibleToUser` (including parent linked-child check) | Read `notifications` + `parent_children` | `INSERT INTO notifications ... ON CONFLICT DO NOTHING` (`uq_notifications_event_recipient`); `INSERT INTO notification_reads ... ON CONFLICT DO NOTHING` | Idempotent per `(event_key, target_role, target_user_id)` and `(notification_id, user_id)` |
| **10. Update Parent-Child Links** | `requireRole('teacher','superadmin')`, class check for teacher, verify `parent`/`student` roles | `SELECT ... FOR UPDATE` on `users` (parent & student) | `DELETE` / `INSERT INTO parent_children ... ON CONFLICT DO NOTHING` | Eliminates `parentId` vs `childrenIds` drift completely |
| **11. Update Teacher Assignments** | `requireRole('superadmin')`, validate `class_id`, `division_id`, `subject_id` | Read `users` (teacher), `classes`, `divisions`, `subjects` | `DELETE` + `INSERT INTO teacher_assignments` (`uq_teacher_assignments_scope`) | Atomic replacement inside transaction |
