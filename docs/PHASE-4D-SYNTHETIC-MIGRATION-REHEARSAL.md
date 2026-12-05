# Phase 4D — Synthetic JSON-to-PostgreSQL Migration Rehearsal

## 1. Rehearsal Scope & Safety Isolation

- **Source fixture**: `staging/migration-fixtures/synthetic-school-db.json` (SHA-256: `465B54C2F3D1CB8479B9D27A7903B52B51802BBA33A697E6A47AA0C9B8B76561`) and extended synthetic fixtures in `tests/phase4d-synthetic-migration.test.ts`.
- **Target database**: Isolated PostgreSQL database `nexus_ranaji_phase4d_test` (`localhost:5432`, `PG_SSL=false`).
- **Protected assets untouched**:
  - `data/nexus_school_db.json` was never opened for writing or used as a migration source (`D1A9F51A650CA67695CE525EBAB9416AE6870207BB5CA40F9735B32ED870A2B9`).
  - `nexus_ranaji_dev` remained untouched (`0` rows).

## 2. Source-to-Destination Mapping & Unmapped Entities

- Full mapping documented in `docs/PHASE-4D-MIGRATION-MAPPING.md`.
- **Supported persistent collections (20 JSON collections -> 25 PostgreSQL tables)**:
  `academicYears -> academic_years`, `classes -> classes`, `divisions -> divisions`, `subjects -> subjects`, `classSubjects -> class_subjects`, `users -> users + parent_children + teacher_assignments`, `questionBank -> question_bank`, `exams -> exams + exam_questions`, `examAttempts -> exam_attempts`, `submissions -> submissions`, `submissionAudits -> submission_audits`, `loginAudits -> login_audits`, `cheatingAudits -> cheating_audits`, `deletedCredentialAudits -> deleted_credential_audits`, `appNotifications -> notifications + notification_reads`, `studyMaterials -> study_materials`, `supportTickets -> support_tickets + ticket_replies`, `schoolNotices -> school_notices`, `uploadedFiles -> uploaded_files`, `academicConfig -> academic_config`.
- **Unsupported / excluded entities**:
  - `loginRateLimits`, `aiThreads`, `GeminiServicePool` (`RUNTIME_EXCLUDED_COLLECTION` INFO findings).
  - Any unknown top-level keys (e.g. `legacyScratchpad` in test) are explicitly reported as `UNMAPPED_COLLECTION` INFO findings by `validateSourceData` and never silently discarded.
  - Denormalized display labels (`examTitle`, `subjectName`, `className`, `divisionName`, `teacherName`, `studentName`, `parentName`, `recipientName`) are normalized to foreign-key IDs in PostgreSQL.

## 3. Observed Synthetic Rehearsal Counts & Parity Results

Executed via `runPhase4dRehearsal` against `nexus_ranaji_phase4d_test` (`runId: phase4d-doc-evidence-run`, elapsed: `166 ms`):

| Target Table | Source Rows | Target Rows | Count Match | Value Hash Match | Rollback Deleted |
|---|---:|---:|---|---|---:|
| `academic_years` | 1 | 1 | `true` | `true` | 1 |
| `classes` | 1 | 1 | `true` | `true` | 1 |
| `divisions` | 1 | 1 | `true` | `true` | 1 |
| `subjects` | 1 | 1 | `true` | `true` | 1 |
| `class_subjects` | 1 | 1 | `true` | `true` | 1 |
| `users` | 4 | 4 | `true` | `true` | 4 |
| `parent_children` | 1 | 1 | `true` | `true` | 1 |
| `teacher_assignments` | 1 | 1 | `true` | `true` | 1 |
| `question_bank` | 1 | 1 | `true` | `true` | 1 |
| `exams` | 1 | 1 | `true` | `true` | 1 |
| `exam_questions` | 1 | 1 | `true` | `true` | 1 |
| `exam_attempts` | 1 | 1 | `true` | `true` | 1 |
| `submissions` | 1 | 1 | `true` | `true` | 1 |
| `submission_audits` | 1 | 1 | `true` | `true` | 1 |
| `login_audits` | 1 | 1 | `true` | `true` | 1 |
| `cheating_audits` | 1 | 1 | `true` | `true` | 1 |
| `deleted_credential_audits` | 1 | 1 | `true` | `true` | 1 |
| `notifications` | 1 | 1 | `true` | `true` | 1 |
| `notification_reads` | 1 | 1 | `true` | `true` | 1 |
| `study_materials` | 1 | 1 | `true` | `true` | 1 |
| `support_tickets` | 1 | 1 | `true` | `true` | 1 |
| `ticket_replies` | 1 | 1 | `true` | `true` | 1 |
| `school_notices` | 1 | 1 | `true` | `true` | 1 |
| `uploaded_files` | 1 | 1 | `true` | `true` | 1 |
| `academic_config` | 1 | 1 | `true` | `true` | 1 |

## 4. Independent Verification Outcomes

- **Dry-run**: `dryRun.ok === true`; `SELECT COUNT(*)` across all 25 tables remained `0`.
- **Relationship SQL checks**:
  - `divisions INNER JOIN classes`: `1`
  - `parent_children` (`parent_id <> student_id`): `1`
  - `teacher_assignments` (`users` + `classes` + `subjects`): `1`
  - `exam_questions INNER JOIN exams`: `1`
  - `submissions` (`exams` + `users` + `classes`): `1`
  - `notification_reads` (`notifications` + `users`): `1`
  - `ticket_replies INNER JOIN support_tickets`: `1`
  - `exams WHERE is_all_divisions = TRUE AND division_id IS NULL`: `1`
- **Duplicate & invalid record handling**: Duplicate user ID/username (`DUPLICATE_ID`) and inline `data:` study material (`INLINE_DATA_URI`) were rejected with explicit `recordId` findings and `0` rows inserted.
- **Timezone & nullable preservation**: `2026-06-01T10:00:00+05:30` stored and retrieved as `2026-06-01T04:30:00.000Z`; `pending_manual` submission preserved `passed = NULL`.
- **Injected mid-transaction failure**: Duplicate `exam_questions` primary key mid-import rolled back the entire transaction (`0` rows remaining).
- **Repeatability**:
  - Re-running `runTransactionalImport` against a populated DB failed cleanly on primary key collision without overwriting or duplicating rows.
  - Running `rollbackMigrationRun` followed by `runTransactionalImport` (`phase4d-run-2`) succeeded with `100%` count and value-hash parity.

## 5. Known Limitations

- Rehearsal verified synthetic data (`28` total rows across `25` tables), not production-scale volume.
- Runtime-only collections (`aiThreads`, `loginRateLimits`, `GeminiServicePool`) are excluded by design and not persisted to PostgreSQL.
- As documented in Phase 4C, `38` secondary admin/roster/reporting HTTP routes in `server.ts` still use in-memory JSON state until future parity work.

## 6. Exact Verification Commands

- `node --import tsx --test tests/phase4d-synthetic-migration.test.ts`
- `node --import tsx --test tests/phase4c-postgres-runtime.test.ts`
- `npm test`
- `npm run lint`
- `npm run build`
- `git diff --check`
- `Get-FileHash "C:\Users\malpa\Projects\nexus-github-release\data\nexus_school_db.json" -Algorithm SHA256`
