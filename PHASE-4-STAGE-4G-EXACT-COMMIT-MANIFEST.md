# PHASE 4 — STAGE 4G: EXACT COMMIT FILE MANIFEST

**Repository:** `C:\Users\malpa\Projects\nexus-github-release`  
**Remote (`origin`):** `https://github.com/NexusRanaji/NexusRanaji-Examination.git`  
**Branch / Local `HEAD` / `origin/main`:** `main` / `b434a2304d366c9a069599e8d59a6877111bd218`  
**Status:** Read-only manifest complete. No `.gitignore` edits, staging, commits, pushes, or deployments performed.

---

## 1. Summary Counts

- **Tracked Modified Files:** `38` (`38` **INCLUDE**, `0` **EXCLUDE**)
- **Untracked Files:** `113` including this manifest (`112` **INCLUDE**, `1` **EXCLUDE**)
- **Ignored / Excluded Paths:** `data/nexus_school_db.json`, `.env`, `.env.*` (except `.env.example`), `uploads/`, `staging/`, `scratch/`, `dist/`, `node_modules/`, `backups/` (`*.dump`).

---

## 2. Modified Tracked Files (`38` — All `INCLUDE`)

| # | File | Decision | Purpose & Phase Association |
|---|---|---|---|
| 1 | `server.ts` | **INCLUDE** | Express API, auth/RBAC, PG route parity, ops logging/metrics, `/livez`/`/readyz`, `UPLOAD_DIR` (Phases 1A–4E, 1F, 3, 4) |
| 2 | `server.js` | **INCLUDE** | Tracked esbuild bundle (`722.7kb`) matching current `server.ts` via `npm run build` (Phases 1A–4) |
| 3 | `src/App.tsx` | **INCLUDE** | Frontend root routing, portal integration & error boundary fixes (Phases 1–3, 1F) |
| 4 | `src/components/admin/AdminDashboard.tsx` | **INCLUDE** | Admin portal stats, tickets nav/tab, analytics contract alignment (Phases 1–3, 1F, 3C) |
| 5 | `src/components/admin/BulkCredentialUploadModal.tsx` | **INCLUDE** | Bulk credential upload fixes (Phases 1–3) |
| 6 | `src/components/admin/CredentialGeneratorForm.tsx` | **INCLUDE** | Credential creation validation & security hardening (Phases 1A–1C, 3C) |
| 7 | `src/components/admin/CredentialsDirectory.tsx` | **INCLUDE** | Master directory pagination & redaction compatibility (Phases 1A–1C, 3C) |
| 8 | `src/components/auth/ChangePasswordModal.tsx` | **INCLUDE** | Password lifecycle & validation updates (Phase 1B) |
| 9 | `src/components/auth/LoginModal.tsx` | **INCLUDE** | Role-scoped login & error handling (Phase 1B) |
| 10 | `src/components/common/ErrorBoundary.tsx` | **INCLUDE** | Safe error boundary recovery (Phase 1F) |
| 11 | `src/components/common/NotificationCenter.tsx` | **INCLUDE** | Exam notification UI updates (Phase 2D) |
| 12 | `src/components/navigation/Sidebar.tsx` | **INCLUDE** | Admin tickets sidebar entry & navigation fixes (Phase 1F) |
| 13 | `src/components/parent/ParentDashboard.tsx` | **INCLUDE** | Parent submissions/materials display fixes (Phases 1F, 3C) |
| 14 | `src/components/student/ExamReviewModal.tsx` | **INCLUDE** | Student exam review & grading display (Phases 2B–2C) |
| 15 | `src/components/student/ExamTestingEngine.tsx` | **INCLUDE** | Exam attempt, autosave & submission integrity (Phases 2B–2D) |
| 16 | `src/components/student/StudentDashboard.tsx` | **INCLUDE** | Student portal materials/exams hydration fixes (Phases 1F, 2D) |
| 17 | `src/components/teacher/BulkQuestionUploadModal.tsx` | **INCLUDE** | Bulk question upload validation (Phase 2C) |
| 18 | `src/components/teacher/ExamBuilderModal.tsx` | **INCLUDE** | Exam builder scheduling & question types (Phases 2B–2C) |
| 19 | `src/components/teacher/QuestionBankManager.tsx` | **INCLUDE** | Question bank CRUD & filtering (Phase 2C) |
| 20 | `src/components/teacher/SubmissionManagement.tsx` | **INCLUDE** | Teacher submission evaluation & crash fix (Phases 1F, 2C) |
| 21 | `src/components/teacher/TeacherDashboard.tsx` | **INCLUDE** | Teacher portal workflow updates (Phases 2B–2D) |
| 22 | `src/components/teacher/TeacherStudentManagement.tsx` | **INCLUDE** | Teacher student roster/reschedule updates (Phase 2B) |
| 23 | `src/types.ts` | **INCLUDE** | Shared frontend TypeScript types (Phases 2B–2C) |
| 24 | `tests/admin.test.ts` | **INCLUDE** | Admin QA suite updates (Phases 1–3) |
| 25 | `tests/ai-routes.test.ts` | **INCLUDE** | AI service test updates (Phases 1–3) |
| 26 | `tests/auth.test.ts` | **INCLUDE** | Authentication test updates (Phase 1B) |
| 27 | `tests/credentials.test.ts` | **INCLUDE** | Credentials test updates (Phases 1A–1C) |
| 28 | `tests/cross-portal-integration.test.ts` | **INCLUDE** | Cross-portal integration test updates (Phases 1–3) |
| 29 | `tests/faculty.test.ts` | **INCLUDE** | Faculty workflow test updates (Phases 2B–2C) |
| 30 | `tests/hardening.test.ts` | **INCLUDE** | Server hardening & health endpoint test updates (Phases 1A, 3) |
| 31 | `tests/helpers/harness.ts` | **INCLUDE** | Shared test harness updates (Phases 1–4) |
| 32 | `tests/notices-reset.test.ts` | **INCLUDE** | Notices & reset test updates (Phases 1–3) |
| 33 | `tests/notifications-tickets.test.ts` | **INCLUDE** | Notifications & tickets test updates (Phase 2D) |
| 34 | `tests/parent.test.ts` | **INCLUDE** | Parent portal test updates (Phases 1–3) |
| 35 | `tests/security-hardening.test.ts` | **INCLUDE** | Security hardening test updates (Phase 1A) |
| 36 | `tests/storage.test.ts` | **INCLUDE** | Storage test updates (Phases 1–3) |
| 37 | `tests/student.test.ts` | **INCLUDE** | Student portal & exam test updates (Phases 2B–2D) |
| 38 | `tests/tickets.test.ts` | **INCLUDE** | Support tickets test updates (Phases 1–3) |

---

## 3. Untracked Files (`113` Total: `112` `INCLUDE`, `1` `EXCLUDE`)

### Excluded Untracked File (`1`)
| # | File | Decision | Reason |
|---|---|---|---|
| 1 | `backups/phase2a/nexus_ranaji_phase1_browser_test-2026-12-05T07-16-14-316Z-6657de.dump` | **EXCLUDE** | Local PostgreSQL backup archive binary; must never be committed to Git (Phase 2A local artifact). |

### Included Untracked Files (`112`)

#### Deployment, Schema & Ops (`31`)
| # | File | Decision | Purpose & Phase Association |
|---|---|---|---|
| 1 | `railway.json` | **INCLUDE** | Railway build/start/healthcheck config (Phase 4 Stage 2) |
| 2 | `migrations/postgres/001_initial_schema.sql` | **INCLUDE** | Authoritative 25-table PostgreSQL schema DDL (Phase 4A-1) |
| 3 | `server/ops/logger.ts` | **INCLUDE** | Structured JSON logger & secret redaction (Phase 3) |
| 4 | `server/ops/metrics.ts` | **INCLUDE** | In-memory operational & security metrics collector (Phase 3) |
| 5 | `server/postgres/academic-structure.repository.ts` | **INCLUDE** | PostgreSQL academic structure repository (Phase 4A-4B1) |
| 6 | `server/postgres/adapter.ts` | **INCLUDE** | `PostgresAdapter` implementing `StorageAdapter` (Phase 4A-4A) |
| 7 | `server/postgres/attempt-submission.repository.ts` | **INCLUDE** | PostgreSQL attempt & submission repository (Phase 4A-4B5) |
| 8 | `server/postgres/audit.repository.ts` | **INCLUDE** | PostgreSQL audit repository (Phase 4A-4B6) |
| 9 | `server/postgres/communication.repository.ts` | **INCLUDE** | PostgreSQL communication repository (Phase 4A-4B6) |
| 10 | `server/postgres/config.ts` | **INCLUDE** | PostgreSQL config & SSL validation (Phase 4A-4A) |
| 11 | `server/postgres/errors.ts` | **INCLUDE** | Safe PostgreSQL error mapping (Phase 4A-4A) |
| 12 | `server/postgres/exam.repository.ts` | **INCLUDE** | PostgreSQL exam repository (Phase 4A-4B4) |
| 13 | `server/postgres/index.ts` | **INCLUDE** | PostgreSQL module exports (Phase 4A-4A) |
| 14 | `server/postgres/migrations.ts` | **INCLUDE** | `MigrationTracker` with advisory lock & checksums (Phase 4A-4A) |
| 15 | `server/postgres/notification.repository.ts` | **INCLUDE** | PostgreSQL notification repository (Phase 4A-4B6) |
| 16 | `server/postgres/pool.ts` | **INCLUDE** | `PostgresPoolManager` & sanitized `getPoolStats()` (Phases 4A-4A, 3) |
| 17 | `server/postgres/question-bank.repository.ts` | **INCLUDE** | PostgreSQL question bank repository (Phase 4A-4B3) |
| 18 | `server/postgres/repositories.ts` | **INCLUDE** | Repository bundle interfaces (Phase 4A-4A) |
| 19 | `server/postgres/school-notice.repository.ts` | **INCLUDE** | PostgreSQL school notice repository (Phase 4A-4B7) |
| 20 | `server/postgres/storage-metadata.repository.ts` | **INCLUDE** | PostgreSQL storage metadata repository (Phase 4A-4B7) |
| 21 | `server/postgres/study-material.repository.ts` | **INCLUDE** | PostgreSQL study material repository (Phase 4A-4B6) |
| 22 | `server/postgres/support-ticket.repository.ts` | **INCLUDE** | PostgreSQL support ticket repository (Phase 4A-4B6) |
| 23 | `server/postgres/transaction.ts` | **INCLUDE** | Atomic `withTransaction` helper (Phase 4A-4A) |
| 24 | `server/postgres/user-auth.repository.ts` | **INCLUDE** | PostgreSQL user/auth repository (Phase 4A-4B2) |
| 25 | `server/storage/config.ts` | **INCLUDE** | `STORAGE_MODE` resolver (Phase 4B) |
| 26 | `server/storage/index.ts` | **INCLUDE** | Storage module exports (Phase 4B) |
| 27 | `server/storage/json-adapter.ts` | **INCLUDE** | JSON `StorageAdapter` wrapper (Phase 4B) |
| 28 | `server/storage/pg-error-http.ts` | **INCLUDE** | HTTP error mapper for PG routes (Phase 4C) |
| 29 | `server/storage/runtime-storage.ts` | **INCLUDE** | `RuntimeStorageManager` single boundary (Phases 4B, 3) |
| 30 | `src/lib/dateTime.ts` | **INCLUDE** | Frontend date/time helper (Phases 2–3) |
| 31 | `src/lib/questionTypes.ts` | **INCLUDE** | Shared question type normalization/grading (Phase 2C) |

*(Note: 31 items above covering `railway.json`, `migrations/postgres/`, `server/ops/`, `server/postgres/`, `server/storage/`, and `src/lib/`.)*

#### Scripts (`13`)
| # | File | Decision | Purpose & Phase Association |
|---|---|---|---|
| 32 | `scripts/backup/pg-backup-restore.ts` | **INCLUDE** | PostgreSQL custom-format backup/restore & parity utility (Phase 2A) |
| 33 | `scripts/migrate-postgres.ts` | **INCLUDE** | Dedicated staging PostgreSQL migration CLI (Phase 4 Stage 4E) |
| 34 | `scripts/migration/build-mapping.ts` | **INCLUDE** | Synthetic JSON-to-PG ID mapping builder (Phase 4D) |
| 35 | `scripts/migration/dry-run.ts` | **INCLUDE** | Synthetic migration dry-run validator (Phase 4D) |
| 36 | `scripts/migration/import.ts` | **INCLUDE** | Synthetic migration importer (Phase 4D) |
| 37 | `scripts/migration/phase4d-rehearsal.ts` | **INCLUDE** | Phase 4D synthetic migration rehearsal runner (Phase 4D) |
| 38 | `scripts/migration/rollback.ts` | **INCLUDE** | Synthetic migration rollback helper (Phase 4D) |
| 39 | `scripts/migration/transform-data.ts` | **INCLUDE** | Synthetic JSON-to-PG data transformer (Phase 4D) |
| 40 | `scripts/migration/types.ts` | **INCLUDE** | Migration rehearsal TypeScript types (Phase 4D) |
| 41 | `scripts/migration/validate-source.ts` | **INCLUDE** | Source JSON schema validator (Phase 4D) |
| 42 | `scripts/migration/verify-parity.ts` | **INCLUDE** | 25-table parity verifier (Phase 4D) |
| 43 | `scripts/seed-staging.ts` | **INCLUDE** | Staging synthetic seed helper (Phase 4/UAT) |
| 44 | `scripts/verify-staging.ts` | **INCLUDE** | Staging smoke verification helper (Phase 4/UAT) |

#### Test Suites (`27`)
| # | File | Decision | Purpose & Phase Association |
|---|---|---|---|
| 45 | `tests/phase1a-security-containment.test.ts` | **INCLUDE** | Security containment regression suite (Phase 1A) |
| 46 | `tests/phase1b-auth-lifecycle.test.ts` | **INCLUDE** | Auth & portal role lifecycle suite (Phase 1B) |
| 47 | `tests/phase1c-authorization.test.ts` | **INCLUDE** | RBAC & ownership authorization suite (Phase 1C) |
| 48 | `tests/phase1f-browser-defect-remediation.test.ts` | **INCLUDE** | Browser defect remediation suite (Phase 1F) |
| 49 | `tests/phase2a-backup-restore.test.ts` | **INCLUDE** | PostgreSQL backup/restore readiness suite (Phase 2A) |
| 50 | `tests/phase2b-exam-integrity.test.ts` | **INCLUDE** | Exam lifecycle & integrity suite (Phase 2B) |
| 51 | `tests/phase2c-question-grading.test.ts` | **INCLUDE** | Question bank & grading suite (Phase 2C) |
| 52 | `tests/phase2d-reliability.test.ts` | **INCLUDE** | Notifications & reliability suite (Phase 2D) |
| 53 | `tests/phase3-security-reliability.test.ts` | **INCLUDE** | Logging, metrics, health & timeout suite (Phase 3) |
| 54 | `tests/phase3c-uat-defects.test.ts` | **INCLUDE** | UAT defect regression suite (Phase 3C) |
| 55 | `tests/phase4a-schema-design.test.ts` | **INCLUDE** | Schema design verification suite (Phase 4A-1) |
| 56 | `tests/phase4a3-adapter-design.test.ts` | **INCLUDE** | Adapter design verification suite (Phase 4A-3) |
| 57 | `tests/phase4a4a-postgres-foundation.test.ts` | **INCLUDE** | Pool, transaction & MigrationTracker suite (Phase 4A-4A) |
| 58 | `tests/phase4a4b1-academic-structure.test.ts` | **INCLUDE** | Academic structure repo suite (Phase 4A-4B1) |
| 59 | `tests/phase4a4b2-user-auth.test.ts` | **INCLUDE** | User/auth repo suite (Phase 4A-4B2) |
| 60 | `tests/phase4a4b3-question-bank.test.ts` | **INCLUDE** | Question bank repo suite (Phase 4A-4B3) |
| 61 | `tests/phase4a4b4-exam-repository.test.ts` | **INCLUDE** | Exam repo suite (Phase 4A-4B4) |
| 62 | `tests/phase4a4b5-attempt-submission.test.ts` | **INCLUDE** | Attempt/submission repo suite (Phase 4A-4B5) |
| 63 | `tests/phase4a4b6-remaining-repositories.test.ts` | **INCLUDE** | Remaining repos suite (Phase 4A-4B6) |
| 64 | `tests/phase4a4b7-storage-notices.test.ts` | **INCLUDE** | Storage & notices repo suite (Phase 4A-4B7) |
| 65 | `tests/phase4a4b8-repository-integration.test.ts` | **INCLUDE** | Full repository integration suite (Phase 4A-4B8) |
| 66 | `tests/phase4a5-migration.test.ts` | **INCLUDE** | Migration validation suite (Phase 4A-5) |
| 67 | `tests/phase4b-runtime-storage.test.ts` | **INCLUDE** | RuntimeStorageManager suite (Phase 4B) |
| 68 | `tests/phase4c-postgres-runtime.test.ts` | **INCLUDE** | PostgreSQL HTTP runtime suite (Phase 4C) |
| 69 | `tests/phase4d-synthetic-migration.test.ts` | **INCLUDE** | Synthetic migration rehearsal suite (Phase 4D) |
| 70 | `tests/phase4e-migration-cli.test.ts` | **INCLUDE** | Dedicated PostgreSQL migration CLI suite (Phase 4 Stage 4E) |
| 71 | `tests/phase4e-route-parity.test.ts` | **INCLUDE** | Secondary route parity suite (Phase 4E) |

*(Note: 27 test files above, #45–#71.)*

#### Runbooks & Phase Reports (`41`)
| # | File | Decision | Purpose & Phase Association |
|---|---|---|---|
| 72 | `POSTGRESQL-BACKUP-RESTORE-RUNBOOK.md` | **INCLUDE** | PostgreSQL backup/restore runbook (Phase 2A) |
| 73 | `PRODUCTION-INCIDENT-RESPONSE-RUNBOOK.md` | **INCLUDE** | Production incident response runbook (Phase 3) |
| 74 | `PHASE-1-POSTGRESQL-BROWSER-VERIFICATION.md` | **INCLUDE** | Live PG browser verification report (Phase 1) |
| 75 | `PHASE-1F-DEFECT-REMEDIATION-REPORT.md` | **INCLUDE** | Browser defect remediation report (Phase 1F) |
| 76 | `PHASE-2A-BACKUP-RESTORE-VERIFICATION.md` | **INCLUDE** | Backup/restore verification report (Phase 2A) |
| 77 | `PHASE-3-SECURITY-RELIABILITY-VERIFICATION.md` | **INCLUDE** | Security & reliability report (Phase 3) |
| 78 | `PHASE-4-DEPLOYMENT-PREPARATION-REPORT.md` | **INCLUDE** | Updated deployment prep report referencing `migrate-postgres.ts` (Phase 4 Stage 2 / 4E) |
| 79 | `PHASE-4-STAGE-4-STAGING-INFRASTRUCTURE-REPORT.md` | **INCLUDE** | Railway staging infrastructure report (Phase 4 Stage 4) |
| 80 | `PHASE-4-STAGE-4B-PREDEPLOYMENT-READINESS.md` | **INCLUDE** | Pre-deployment readiness report (Phase 4 Stage 4B) |
| 81 | `PHASE-4-STAGE-4C-GIT-REVIEW.md` | **INCLUDE** | Git review report (Phase 4 Stage 4C) |
| 82 | `PHASE-4-STAGE-4D-MIGRATION-PATH-INVESTIGATION.md` | **INCLUDE** | Migration path investigation report (Phase 4 Stage 4D) |
| 83 | `PHASE-4-STAGE-4E-MIGRATION-CLI-IMPLEMENTATION.md` | **INCLUDE** | Migration CLI implementation report (Phase 4 Stage 4E) |
| 84 | `PHASE-4-STAGE-4F-FINAL-GIT-REVIEW.md` | **INCLUDE** | Final Git change review report (Phase 4 Stage 4F) |
| 85 | `PHASE-4-STAGE-4G-EXACT-COMMIT-MANIFEST.md` | **INCLUDE** | Exact commit file manifest (Phase 4 Stage 4G) |
| 86 | `PHASE-4E-IMPLEMENTATION-REPORT.md` | **INCLUDE** | Phase 4E implementation report (Phase 4E) |
| 87 | `PHASE-4E-ROUTE-PARITY-MAPPING.md` | **INCLUDE** | Phase 4E route parity mapping (Phase 4E) |
| 88 | `docs/LONG-TERM-ROADMAP.md` | **INCLUDE** | Long-term architecture & scalability roadmap (Phase 4) |
| 89 | `docs/PHASE-4A-2-POSTGRESQL-VALIDATION.md` | **INCLUDE** | Phase 4A-2 validation report (Phase 4A) |
| 90 | `docs/PHASE-4A-3-MIGRATION-MAPPING.md` | **INCLUDE** | Phase 4A-3 migration mapping (Phase 4A) |
| 91 | `docs/PHASE-4A-3-REPOSITORY-ADAPTER-DESIGN.md` | **INCLUDE** | Phase 4A-3 adapter design (Phase 4A) |
| 92 | `docs/PHASE-4A-4A-FOUNDATION-IMPLEMENTATION.md` | **INCLUDE** | Phase 4A-4A foundation report (Phase 4A) |
| 93 | `docs/PHASE-4A-4B-1-ACADEMIC-STRUCTURE-REPOSITORY.md` | **INCLUDE** | Phase 4A-4B1 repo doc (Phase 4A) |
| 94 | `docs/PHASE-4A-4B-2-USER-AUTH-REPOSITORY.md` | **INCLUDE** | Phase 4A-4B2 repo doc (Phase 4A) |
| 95 | `docs/PHASE-4A-4B-3-QUESTION-BANK-REPOSITORY.md` | **INCLUDE** | Phase 4A-4B3 repo doc (Phase 4A) |
| 96 | `docs/PHASE-4A-4B-4-EXAM-REPOSITORY.md` | **INCLUDE** | Phase 4A-4B4 repo doc (Phase 4A) |
| 97 | `docs/PHASE-4A-4B-5-ATTEMPT-SUBMISSION-REPOSITORY.md` | **INCLUDE** | Phase 4A-4B5 repo doc (Phase 4A) |
| 98 | `docs/PHASE-4A-4B-6-REMAINING-REPOSITORIES.md` | **INCLUDE** | Phase 4A-4B6 repo doc (Phase 4A) |
| 99 | `docs/PHASE-4A-4B-7-STORAGE-METADATA-NOTICES.md` | **INCLUDE** | Phase 4A-4B7 repo doc (Phase 4A) |
| 100 | `docs/PHASE-4A-4B-8-REPOSITORY-INTEGRATION.md` | **INCLUDE** | Phase 4A-4B8 repo doc (Phase 4A) |
| 101 | `docs/PHASE-4A-5-MIGRATION-PLAN.md` | **INCLUDE** | Phase 4A-5 migration plan (Phase 4A) |
| 102 | `docs/PHASE-4A-5-MIGRATION-VALIDATION-REPORT.md` | **INCLUDE** | Phase 4A-5 migration validation (Phase 4A) |
| 103 | `docs/PHASE-4A-DATABASE-DESIGN.md` | **INCLUDE** | Phase 4A database design (Phase 4A) |
| 104 | `docs/PHASE-4B-RUNTIME-STORAGE-INTEGRATION.md` | **INCLUDE** | Phase 4B integration doc (Phase 4B) |
| 105 | `docs/PHASE-4C-POSTGRESQL-RUNTIME.md` | **INCLUDE** | Phase 4C runtime doc (Phase 4C) |
| 106 | `docs/PHASE-4D-MIGRATION-MAPPING.md` | **INCLUDE** | Phase 4D mapping doc (Phase 4D) |
| 107 | `docs/PHASE-4D-SYNTHETIC-MIGRATION-REHEARSAL.md` | **INCLUDE** | Phase 4D rehearsal doc (Phase 4D) |
| 108 | `docs/PRODUCTION-DEPLOYMENT-ROADMAP.md` | **INCLUDE** | Production deployment roadmap (Phase 4) |
| 109 | `docs/PRODUCTION-READINESS-REPORT.md` | **INCLUDE** | Production readiness report (Phase 4) |
| 110 | `docs/STAGING-RUNBOOK.md` | **INCLUDE** | Staging runbook (Phase 4) |
| 111 | `docs/UAT-PLAN.md` | **INCLUDE** | UAT plan (Phase 3) |
| 112 | `docs/UAT-RESULTS.md` | **INCLUDE** | UAT results (Phase 3) |

---

## 4. `.gitignore` Proposed Diff (Not Applied)

```diff
 # Ephemeral test, staging, scratch, and upload artifacts
 staging/
 scratch/
 uploads/
+backups/
+*.dump
```

---

## 5. Verification & Safety Checks

- **`scripts/migrate-postgres.ts`**, **`tests/phase4e-migration-cli.test.ts`**, and **`PHASE-4-DEPLOYMENT-PREPARATION-REPORT.md`** are all verified **INCLUDE**.
- **Secrets & School Data:** Zero real secrets, credentials, or school data appear in any proposed included file. `data/nexus_school_db.json` SHA-256 remains `D1A9F51A650CA67695CE525EBAB9416AE6870207BB5CA40F9735B32ED870A2B9`.
- **`server.js` Consistency:** Built via `npm run build` from current `server.ts` (`722.7kb`).
- **Existing Test/Build Evidence:** `npm test` `282/282` passed (`41` suites), `npm run lint` `0` errors, `npm run build` passed, `git diff --check` clean.

---

## 6. Exact Proposed Commit Message

```text
feat(release): integrate PostgreSQL storage, ops hardening, migration CLI, and Railway staging config (Phases 1A-4)
```
