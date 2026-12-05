# Phase 4A-5: JSON-to-PostgreSQL Migration Plan

## 1. Objective

Provide repeatable, auditable, transaction-safe tooling to validate, transform, dry-run, import, verify parity, and safely roll back JSON-to-PostgreSQL migrations without modifying `data/nexus_school_db.json` or `nexus_ranaji_dev`.

## 2. Tooling Architecture (`scripts/migration/`)

- `types.ts`: Shared report/dataset contracts, dependency order (`IMPORT_DEPENDENCY_ORDER`), and protected target guards.
- `build-mapping.ts`: Complete mapping of all 20 persisted collections in `server.ts` `getSystemStatePayload()` to all 25 PostgreSQL tables, plus 3 runtime-only exclusions (`loginRateLimits`, `aiThreads`, `GeminiServicePool`).
- `validate-source.ts`: Read-only source SHA-256 verification, structural/type validation, parent-child contradiction detection, teacher assignment validation, question/exam validation, and historical audit preservation.
- `transform-data.ts`: Deterministic ID/timestamp/JSONB transformations preserving zero values, canonical question types, exam snapshots, and reconciled relationships.
- `dry-run.ts`: Zero-write migration planner and read-only target conflict detector.
- `import.ts`: Transactional importer (`withTransaction`) with `migration_runs` / `migration_run_records` tracking and serial sequence synchronization (`setval`).
- `verify-parity.ts`: Source-to-target row count and canonical SHA-256 parity verifier (excluding sensitive `password_hash` from report output).
- `rollback.ts`: Scoped, transactional rollback of migration-owned records (`migration_run_records`) in reverse dependency order, preserving pre-existing rows.

## 3. Safety Boundaries

- Refuses `data/nexus_school_db.json` unless explicitly authorized.
- Refuses protected database names (`nexus_ranaji_dev`, `postgres`, `production`, `prod`, or any `*prod*` target).
- Requires explicit `confirmImport` / `confirmRollback` and `runId`.
