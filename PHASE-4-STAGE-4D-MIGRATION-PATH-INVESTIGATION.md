# PHASE 4 — STAGE 4D: POSTGRESQL MIGRATION PATH INVESTIGATION

**Repository:** `C:\Users\malpa\Projects\nexus-github-release`  
**Scope:** Strictly read-only investigation. No files (other than this report) were modified, and no migrations or database operations were executed.

---

## 1. Executive Finding

**`node --import tsx scripts/migrate.ts` is INCORRECT for the Phase 4A+ PostgreSQL architecture.**

Executing `scripts/migrate.ts` against the empty staging `Postgres` database would:
1. Apply the **legacy** pre-Phase-4A SQL files in `db/migrations/` (`001_init.sql`, `002_system_state.sql`) instead of the authoritative Phase 4A schema at `migrations/postgres/001_initial_schema.sql`.
2. Create an incompatible `schema_migrations (version, applied_at)` table **without** the `name` and `checksum` columns required by `MigrationTracker`.

A **narrowly scoped code correction is required** before running staging migrations.

---

## 2. File Paths, Functions & Observed Behavior

1. **Legacy Migration Script ([scripts/migrate.ts](file:///C:/Users/malpa/Projects/nexus-github-release/scripts/migrate.ts)):**
   - Line 67: `const migrationsDir = path.resolve(__dirname, '../db/migrations');`
   - Reads `db/migrations/001_init.sql` (legacy schema with `user_role` ENUM) and `db/migrations/002_system_state.sql`.
   - Creates `schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ)` (missing `name` and `checksum`).
   - Blocks `DROP`, `TRUNCATE`, and `DELETE` without `WHERE` unless `--allow-destructive` is passed.
2. **Legacy Runtime Helper ([server/db.ts](file:///C:/Users/malpa/Projects/nexus-github-release/server/db.ts#L433-L475)):**
   - `runAllMigrations()` (also called by `POST /api/database/run-migrations` in `server.ts`) similarly reads `db/migrations/` and inserts `(version)` only into `schema_migrations`.
3. **Authoritative Phase 4A Schema ([migrations/postgres/001_initial_schema.sql](file:///C:/Users/malpa/Projects/nexus-github-release/migrations/postgres/001_initial_schema.sql)):**
   - Defines all 25 normalized relational tables used by `server/postgres/*.repository.ts` (`academic_years`, `classes`, `divisions`, `users`, `exams`, `submissions`, etc.), wrapped in `BEGIN; ... COMMIT;`.
4. **Authoritative Migration Tracker ([server/postgres/migrations.ts](file:///C:/Users/malpa/Projects/nexus-github-release/server/postgres/migrations.ts)):**
   - `computeSqlChecksum(sql)`: Normalizes `\r\n` -> `\n` and computes SHA-256 hex digest.
   - `planMigrations(available, applied)`: Sorts by `version`, refuses missing applied versions (unsafe downgrade protection), and throws on checksum mismatch (`Refusing silent reapplication`).
   - `MigrationTracker.ensureTrackingTable(client)`: Creates `schema_migrations (version TEXT PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`.
   - `MigrationTracker.applyPendingMigrations(pool, available)`: Executes inside `withTransaction(pool, ...)` with `SELECT pg_advisory_xact_lock(94820173)`, applies each pending SQL migration, and records `(version, name, checksum)`.
5. **`package.json` & `railway.json`:**
   - Neither `package.json` nor `railway.json` defines a migration script or pre-deploy migration command.

---

## 3. Database Isolation & Safety Gaps Found

1. **No Authoritative CLI Runner:** No CLI script in `scripts/` currently loads `migrations/postgres/*.sql` and executes `MigrationTracker.applyPendingMigrations(...)`.
2. **No Target-DB Guard in `scripts/migrate.ts`:** `scripts/migrate.ts` has no guard preventing accidental execution against `nexus_ranaji_dev` or an unintended target, and its SSL check (`sslmode=require` or `supabase.co`) does not use `validatePostgresConfig` / `PG_SSL`.
3. **`POST /api/database/run-migrations` Legacy Path:** `server/db.ts` `runAllMigrations()` still points to `db/migrations/` rather than `migrations/postgres/`.

---

## 4. Recommended Narrowly Scoped Correction (Not Implemented Yet)

1. **Create a dedicated PostgreSQL migration CLI (`scripts/migrate-postgres.ts`)** (and add `"migrate:pg": "node --import tsx scripts/migrate-postgres.ts"` to `package.json` if desired):
   - Uses `PostgresPoolManager` (`server/postgres/pool.ts`) so `DATABASE_URL`, `PG_SSL`, and pool timeouts follow the exact runtime configuration.
   - Loads `migrations/postgres/*.sql` sorted by filename (e.g., `version: '001'`, `name: '001_initial_schema'`).
   - Runs `MigrationTracker.applyPendingMigrations(pool, migrations)` inside an advisory-locked transaction.
   - Logs sanitized target host/database label (never credentials) and applied/skipped versions.
2. **Staging Migration Command (Once `scripts/migrate-postgres.ts` is added & pushed):**
   ```bash
   node --import tsx scripts/migrate-postgres.ts
   ```
   Executed inside the Railway staging environment (`railway run` or Railway one-off command) where `DATABASE_URL` resolves to the empty staging `Postgres` service (`postgres.railway.internal:5432`) and `PG_SSL=false`.

---

## 5. Database Non-Modification Confirmation

- No database (`nexus_ranaji_dev`, `nexus_ranaji_phase1_browser_test`, `nexus_ranaji_phase2a_recovery_test`, staging `Postgres`, or production) was connected to or modified during this investigation.
