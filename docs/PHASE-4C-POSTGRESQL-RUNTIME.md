# Phase 4C — PostgreSQL Runtime Integration & End-to-End Verification

## 1. Objective & Scope

Phase 4C verifies live HTTP application execution against PostgreSQL using the accepted Phase 4A/4B foundation (`RuntimeStorageManager`, `PostgresAdapter`, and the 9 PostgreSQL domain repositories) without modifying `data/nexus_school_db.json`, without migrating real school data, and while keeping JSON mode intact as the default runtime mode.

## 2. Database & Runtime Configuration Verified

- Isolated PostgreSQL test database: `nexus_ranaji_phase4c_test` (`localhost:5432`, `PG_SSL=false`)
- Schema applied via `MigrationTracker`: `migrations/postgres/001_initial_schema.sql`
- Error mapping helper: `server/storage/pg-error-http.ts` (`sendPgRouteError`) maps `AppDatabaseError` cleanly without leaking raw SQL errors.
- Mode guard in `server.ts`: `isPostgresMode()` (`runtimeStorage.isInitialized() && runtimeStorage.getMode() === 'postgres'`).
- Fail-closed startup: when `STORAGE_MODE=postgres` and PostgreSQL cannot connect, `server.ts` exits non-zero without falling back to JSON.

## 3. Exact Route Inventory (102 Route Declarations in `server.ts`)

### A. PostgreSQL-Wired Route Declarations (50 of 102)

1. **Health & Database Control (3)**:
   - `GET /healthz`, `GET /api/health`
   - `GET /api/database/status`
   - `POST /api/database/run-migrations`
2. **Authentication & Protected File Auth (6)**:
   - `POST /api/auth/login`, `POST /api/auth/student/login`, `POST /api/auth/faculty/login`
   - `POST /api/auth/change-password`
   - `GET /api/auth/me` (via async `requireAuth` -> `userAuth.findById` + `hydratePgUserForAuth`)
   - `GET /api/storage/files/:filename` (auth check via `authenticateBearerRequest`)
3. **Audits (3)**:
   - `GET /api/admin/audits/logins` (`/api/admin/audit/logins`)
   - `GET /api/admin/audits/cheating` (`/api/admin/audit/cheating`)
   - `GET /api/admin/audits/deleted-credentials` (`/api/admin/audit/deletions`)
4. **Academic Structure (9)**:
   - `GET /api/teacher/classes`, `/api/teacher/classes/`, `/api/classes`, `/api/classes/`, `/api/admin/classes`, `/api/admin/classes/`
   - `POST /api/admin/classes`
   - `POST /api/admin/divisions`
   - `POST /api/admin/subjects`
5. **Teacher Exams & Question Bank (7)**:
   - `GET /api/teacher/exams`, `POST /api/teacher/exams` (`/api/exams`), `DELETE /api/teacher/exams/:id`, `POST /api/teacher/exams/:id/publish`
   - `GET /api/teacher/question-bank`, `POST /api/teacher/question-bank`, `DELETE /api/teacher/question-bank/:id`
6. **Teacher Submissions & Manual Evaluation (2)**:
   - `GET /api/teacher/submissions`
   - `PATCH /api/teacher/submissions/:submissionId/evaluate`
7. **Study Materials (3)**:
   - `GET /api/materials`, `POST /api/teacher/materials`, `DELETE /api/teacher/materials/:id`
8. **Student Exam Engine (5)**:
   - `GET /api/student/exams`
   - `GET /api/exams/:id/take` (strips `correctAnswer` / `explanation`)
   - `PUT /api/exams/:id/attempt/answers`
   - `POST /api/exams/:id/submit` (including `Idempotency-Key` replay & cheating audit persistence)
   - `GET /api/exams/:id/review` (including window-lock enforcement)
9. **Parent Portal (2)**:
   - `GET /api/parent/children`
   - `GET /api/parent/child/:studentId/results`
10. **Notices (3)**:
    - `GET /api/notices`, `POST /api/notices`, `DELETE /api/notices/:id`
11. **Notifications (3)**:
    - `GET /api/notifications`, `PATCH /api/notifications/:id/read`, `POST /api/notifications/read-all`
12. **Support Tickets (4)**:
    - `GET /api/tickets`, `POST /api/tickets`, `POST /api/tickets/:id/reply`, `PATCH /api/tickets/:id/status`

### B. Remaining Runtime-Only or JSON-Only Route Declarations (52 of 102)

- **Runtime-only / Non-DB / Catch-all (14)**:
  - `POST /api/ai/study-tutor`, `POST /api/ai/generate-quiz`, `GET /api/ai/chat/config`, `POST /api/ai/chat`, `GET/POST /api/ai/threads`, `GET /api/ai/threads/:id`, `POST /api/ai/threads/:id/messages`, `DELETE /api/ai/threads/:id` (9)
  - `GET /api/admin/audits/key-health` (1)
  - `POST /api/database/connect`, `POST /api/database/sync` (2)
  - `ALL /api/*`, `GET *` (2)
- **Secondary Admin / Roster / Reporting Routes Still In-Memory (38)**:
  - `POST /api/storage/upload`, `DELETE /api/storage/files/:filename`
  - `GET /api/auth/public-users`, `GET /api/auth/users`, `GET /api/admin/credentials`, `POST /api/admin/create-credential`, `POST /api/admin/credentials/bulk`, `PUT /api/admin/credentials/:id`, `POST /api/admin/credentials/:id/reset-password`, `DELETE /api/admin/credentials/:id`
  - `GET /api/admin/audits`, `GET /api/admin/stats`, `GET /api/admin/reports/school-analytics`, `POST /api/system/reset-demo`
  - `PUT/DELETE /api/admin/classes/:id`, `PUT/DELETE /api/admin/divisions/:id`, `DELETE /api/admin/subjects/:id`, `POST /api/admin/teachers/assign`
  - `PUT /api/teacher/exams/:id`, `PUT /api/teacher/question-bank/:id`, `POST /api/teacher/bulk-questions`
  - `DELETE /api/teacher/submissions/:submissionId`, `POST /api/teacher/reschedule`
  - `GET/PUT /api/teacher/academic-rules`, `GET /api/teacher/student-standings`
  - `GET /api/student/profile`, `POST /api/student/cheating-event`
  - `GET /api/parent/children/:studentId/details`, `GET /api/parent/recipients`
  - `GET /api/teacher/roster`, `POST /api/teacher/students`, `POST /api/teacher/parents`, `PUT /api/teacher/users/:id`, `DELETE /api/teacher/users/:id`
  - `POST /api/notifications`, `DELETE /api/tickets/:id`

## 4. End-to-End Verification (`tests/phase4c-postgres-runtime.test.ts`)

Verified against live `server.ts` + `nexus_ranaji_phase4c_test`:
- 4-role authentication + wrong-role rejection (`401`)
- Academic structure creation & retrieval
- Question bank creation & retrieval
- Exam creation & publish
- Student exam listing, taking (no answer leak), autosave, submission, idempotent replay, and review lock
- Teacher submission listing & subjective manual evaluation
- Parent child listing, result retrieval, and cross-parent `403` rejection
- Notices, study materials, notifications, support tickets (create, reply, resolve), and login/cheating audits
- Full server process restart persistence check (with non-existent `DB_FILE` proving no JSON fallback)
- Transaction rollback & fail-closed startup on invalid `DATABASE_URL`
