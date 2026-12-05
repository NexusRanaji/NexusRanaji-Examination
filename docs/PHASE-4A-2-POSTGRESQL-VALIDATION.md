# Nexus Ranaji Examination System — Phase 4A-2 Local PostgreSQL Validation Report

**Date:** 2026-12-04  
**Repository:** `C:\Users\malpa\Projects\nexus-github-release` (`main`, `b434a2304d366c9a069599e8d59a6877111bd218`)  
**Scope:** Local PostgreSQL setup, isolated `nexus_ranaji_dev` creation, `001_initial_schema.sql` execution, and catalog verification only (application runtime remains JSON-backed).

---

## 1. Windows Environment Inspection
- **Service:** `postgresql-x64-17` — `Running` (`Automatic`)
- **CLI Binary:** `C:\Program Files\PostgreSQL\17\bin\psql.exe`
- **Free Disk Space (`C:`):** `388.13 GB` free (`86.58 GB` used)
- **Authentication:** Non-interactive `psql -w` via user-configured `%APPDATA%\postgresql\pgpass.conf` (no credentials stored in repository or documentation).

---

## 2. PostgreSQL Version & Installation Status
- **Version:** `PostgreSQL 17.12 on x86_64-windows, compiled by msvc-19.44.35229, 64-bit`
- **Installation:** Installed by user on Windows (`localhost:5432`) between initial Phase 4A-2 environment inspection and execution.

---

## 3. Database Name & Isolation Confirmation
- **Target Database:** `nexus_ranaji_dev` (created after confirming absence).
- **Pre-Execution Check:** Verified `nexus_ranaji_dev` contained `0` tables (`BEFORE_TABLE_COUNT=0`).
- **Isolation:** Application `.env` / `DATABASE_URL` unchanged; `server.ts` / `server.js` remain JSON-backed; `data/nexus_school_db.json` was not modified or imported.

---

## 4. SQL Execution Result & Correction Applied
- **Initial Run (Failed & Rolled Back Cleanly):**
  - `migrations/postgres/001_initial_schema.sql` failed at line 98 on `teacher_assignments`:
    `ERROR: syntax error at or near "("` on `PRIMARY KEY (teacher_id, class_id, subject_id, COALESCE(division_id, ''))`.
  - Because the migration is wrapped in `BEGIN; ... COMMIT;`, PostgreSQL rolled back cleanly (`POST_ROLLBACK_TABLE_COUNT=0`).
- **Approved Correction:**
  - Replaced the expression-based composite primary key on `teacher_assignments` with `id BIGSERIAL PRIMARY KEY` and `CREATE UNIQUE INDEX uq_teacher_assignments_scope ON teacher_assignments (teacher_id, class_id, subject_id, COALESCE(division_id, ''));`, preserving all foreign keys and nullable `division_id` semantics.
- **Re-Execution Result:**
  - `001_initial_schema.sql` executed cleanly against `nexus_ranaji_dev` (`BEGIN` -> 25 `CREATE TABLE` + index creations -> `COMMIT`, exit code `0`).

---

## 5. Catalog Verification Results (`nexus_ranaji_dev`)

| Metric | Verified Count | Notes |
|---|---:|---|
| Base Tables (`public`) | **25** | Matches all 25 tables in `001_initial_schema.sql` |
| Primary Keys (`contype = 'p'`) | **25** | 1 PK per table |
| Foreign Keys (`contype = 'f'`) | **41** | Referential integrity across core, assessment, and audit tables |
| Table Unique Constraints (`contype = 'u'`) | **2** | `academic_years(name)`, `divisions(class_id, name)` |
| Check Constraints (`contype = 'c'`) | **30** | Role, status, question type, score/percentage, and singleton checks |
| Total Indexes (`public`) | **57** | 35 unique indexes (25 PK + 2 unique constraints + 8 explicit `CREATE UNIQUE INDEX`) + 22 lookup indexes |
| JSONB Columns | **16** | `options`, `correct_answer`, `saved_answers`, `answers`, `manual_grades`, `feedback`, `question_evaluations`, `cheating_details`, `processed_event_ids`, `snapshot_payload`, `metadata`, `test_badges`, `overall_badges`, `standing_tiers` |
| Sequences | **2** | `teacher_assignments_id_seq`, `submission_audits_audit_id_seq` |

---

## 6. Synthetic Rollback Test
- Executed a `BEGIN; ... ROLLBACK;` synthetic insert chain (`classes` -> `divisions` -> `subjects` -> `users` -> `teacher_assignments` with `division_id = NULL` -> `exams` -> `submissions`) on `nexus_ranaji_dev`.
- Verified `SYNTHETIC_OK=1` and `POST_SYNTHETIC_SUBMISSIONS=0` after `ROLLBACK;` (zero persistent rows left in `nexus_ranaji_dev`).

---

## 7. Remaining Limitations
- Application runtime (`server.ts` / `server.js`) still uses JSON persistence (`saveStateToDisk()`); PostgreSQL repository layer and ETL import are not yet implemented.
- Concurrency/load behavior under PostgreSQL transactions (`SELECT ... FOR UPDATE`) has not yet been tested.

---

## 8. Next Recommended Checkpoint
- **Phase 4A-3 (upon approval):** Implement the PostgreSQL repository/data-access adapter and transactional exam-engine operations (`submit`, `autosave`, `reschedule`, `evaluate`, `delete`) behind an explicit feature/env flag, tested against `nexus_ranaji_dev`.
