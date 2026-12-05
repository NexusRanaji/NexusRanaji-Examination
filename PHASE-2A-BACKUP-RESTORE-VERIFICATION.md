# PHASE 2A — POSTGRESQL BACKUP & RESTORE VERIFICATION

**Executive Verdict**: **ACCEPTED WITH GAPS**  
**Repository**: `C:\Users\malpa\Projects\nexus-github-release`  
**Branch**: `main`  
**HEAD**: `b434a2304d366c9a069599e8d59a6877111bd218`  
**PostgreSQL Version**: `PostgreSQL 17.12 on x86_64-windows` (`pg_dump`, `pg_restore`, `psql` `17.12`)

---

## 1. Database Identities & Isolation Evidence

- **Source Synthetic Database**: `nexus_ranaji_phase1_browser_test` (`users: 5`, `exams: 1`, `submissions: 1`, `tickets: 1`).
- **Isolated Recovery Database**: `nexus_ranaji_phase2a_recovery_test` (verified non-existent prior to drill; created via `CREATE DATABASE`).
- **Protected Development Database (`nexus_ranaji_dev`)**:
  - Before drill: `tup_inserted: 2560`, `tup_updated: 269`, `tup_deleted: 2`, `table_count: 25`, `total_rows: 0`.
  - After drill: verified identical (`0` data mutations).
- **Production Database**: Never connected to or accessed.

---

## 2. Backup Creation & Archive Integrity

- **Method**: PostgreSQL custom-format archive (`pg_dump --format=custom --no-owner --no-privileges`).
- **Tooling**: [pg-backup-restore.ts](file:///C:/Users/malpa/Projects/nexus-github-release/scripts/backup/pg-backup-restore.ts).
- **Backup Artifact**: `backups/phase2a/nexus_ranaji_phase1_browser_test-2026-12-05T07-16-14-316Z-6657de.dump`
- **Size**: `68,145` bytes
- **SHA-256**: `B215C723F941F214823E4A8D879B93FDF11EC4ECB9FE6D34C55ED97CD6EBDE3E`
- **Archive Integrity (`pg_restore --list`)**:
  - `tocEntriesCount`: `159`
  - `tablesCount`: `26`
  - `dataEntriesCount`: `26`
  - `constraintsCount`: `69`
  - `warnings`: `[]`

---

## 3. Restore Execution & Consistency Comparison

- **Restore Command**: `pg_restore --no-owner --no-privileges --exit-on-error` into `nexus_ranaji_phase2a_recovery_test` (`warnings: []`).
- **Schema & Row Count Parity (`26/26` tables matched)**:
  - `users`: `5 / 5`, `classes`: `2 / 2`, `divisions`: `2 / 2`, `subjects`: `1 / 1`, `exams`: `1 / 1`, `exam_questions`: `2 / 2`, `submissions`: `1 / 1`, `support_tickets`: `1 / 1`, `study_materials`: `1 / 1`, `login_audits`: `4 / 4`, `parent_children`: `1 / 1`, `teacher_assignments`: `1 / 1`, `academic_years`: `1 / 1`, `schema_migrations`: `1 / 1`, remaining `12` tables: `0 / 0`.
- **Constraints, Indexes, Migrations & Sequences**:
  - Primary keys: `26` (source) === `26` (recovery)
  - Foreign keys: `41` (source) === `41` (recovery)
  - Indexes: `58` (source) === `58` (recovery)
  - `schema_migrations`: `["001"]` === `["001"]`
  - `pg_sequences`: `submission_audits_audit_id_seq: null`, `teacher_assignments_id_seq: "1"` (exact match).

---

## 4. Application-Level Recovery & Automated Tests

- **Phase 2A Automated Suite** ([phase2a-backup-restore.test.ts](file:///C:/Users/malpa/Projects/nexus-github-release/tests/phase2a-backup-restore.test.ts)): **2/2 passed** (`2043.65 ms`):
  - Verified backup repeatability (non-overwriting files), archive integrity, missing/corrupt archive rejection, target DB isolation guards (`nexus_ranaji_dev`, `postgres`, `*prod*`, source DB), secret redaction, and live `server.ts` startup against `nexus_ranaji_phase2a_recovery_test` with nonexistent `DB_FILE` (`/healthz` -> `storageMode: "postgres"`, 4-role login, restored exam/submission/material/ticket reads).
- **TypeScript Lint (`npm run lint`)**: **0 errors**.
- **Production Build (`npm run build`)**: **passed**.
- **Whitespace Check (`git diff --check`)**: **clean**.

---

## 5. Source JSON & Limitations

- **Source JSON SHA-256 (`data/nexus_school_db.json`)**: `D1A9F51A650CA67695CE525EBAB9416AE6870207BB5CA40F9735B32ED870A2B9` (unchanged).
- **Limitations**: Drill exercised synthetic test data (`68 KB` archive), not production-scale volume; RTO/RPO benchmarks under production load remain to be measured in Phase 6/7.

---

## 6. Final Preservation Evidence Review

| Requirement | Classification | Supporting Evidence / Gap Details |
|---|---|---|
| **Source Synthetic DB (`nexus_ranaji_phase1_browser_test`)** | **NOT VERIFIED** | Read-only inspection confirms `26` tables and `22` total rows matching the Phase 2A backup snapshot (`users: 5`, `classes: 2`, `divisions: 2`, `subjects: 1`, `exams: 1`, `exam_questions: 2`, `submissions: 1`, `support_tickets: 1`, `study_materials: 1`, `login_audits: 4`, `parent_children: 1`, `teacher_assignments: 1`, `academic_years: 1`, `schema_migrations: 1`, `12` tables at `0`; current `pg_stat_user_tables`: `tup_inserted: 185`, `tup_updated: 19`, `tup_deleted: 0`, `total_live_tup: 141`). However, no pre-Phase-2A `pg_stat_user_tables` baseline was recorded. **Source database non-modification could not be independently proven from available historical evidence.** |
| **Development DB (`nexus_ranaji_dev`)** | **NOT VERIFIED** | Pre-drill baseline recorded `table_count: 25`, `total_rows: 0`, `tup_inserted: 2560`, `tup_updated: 269`, `tup_deleted: 2`. Immediately after the Phase 2A drill, those counters were unchanged. However, after running the full `npm test` suite (`274/274`), `nexus_ranaji_dev` reported `table_count: 25`, `total_rows: 0`, `tup_inserted: 8`, `tup_updated: 0`, `tup_deleted: 0` (`stats_reset: null`). While `total_rows` remained `0` and Phase 2A tooling explicitly blocks `nexus_ranaji_dev`, the change in cumulative tuple counters across `npm test` prevents verifying zero-mutation across the full session. |
| **Production Isolation** | **VERIFIED** *(with local-scope limitation)* | Code inspection of [pg-backup-restore.ts](file:///C:/Users/malpa/Projects/nexus-github-release/scripts/backup/pg-backup-restore.ts) and [phase2a-backup-restore.test.ts](file:///C:/Users/malpa/Projects/nexus-github-release/tests/phase2a-backup-restore.test.ts) confirms all connections targeted `localhost:5432` synthetic/isolated databases and `assertIsolatedTargetDatabase` rejects `postgres`, `nexus_ranaji_dev`, `*prod*`, and source DBs. No external production server audit log exists to independently prove non-connection beyond workspace configuration and execution records. |
| **Source JSON (`data/nexus_school_db.json`)** | **VERIFIED** | Current SHA-256 `D1A9F51A650CA67695CE525EBAB9416AE6870207BB5CA40F9735B32ED870A2B9` matches the initial baseline SHA-256 identically. |
| **Repository Integrity** | **VERIFIED** | Branch `main`, HEAD `b434a2304d366c9a069599e8d59a6877111bd218`; `git status --short` shows only prior accepted Phase 1A–1F work and Phase 2A deliverables (`PHASE-2A-BACKUP-RESTORE-VERIFICATION.md`, `POSTGRESQL-BACKUP-RESTORE-RUNBOOK.md`, `backups/`, `scripts/backup/`, `tests/phase2a-backup-restore.test.ts`), with no commits, pushes, or unexpected modifications. |
| **Full Automated Regression (`npm test`, `lint`, `build`)** | **VERIFIED** | `npm test`: `274/274` passed across `39` suites (`0` failed, `0` skipped); `npm run lint`: `0` errors; `npm run build`: passed (`server.js 713.4kb`). |

**Final Phase 2A Verdict:** **ACCEPTED WITH GAPS** — Backup, archive verification, isolated restore, schema/data parity, live application recovery, and full regression (`274/274`, lint, build) succeeded; however, `nexus_ranaji_phase1_browser_test` non-modification lacks a pre-Phase-2A tuple-counter baseline and `nexus_ranaji_dev` tuple statistics changed after `npm test` (even though `total_rows` remained `0`).
