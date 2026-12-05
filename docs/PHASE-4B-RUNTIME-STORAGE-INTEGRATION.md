# Phase 4B: Runtime Storage Adapter Integration

## 1. Objective

Integrate the accepted `StorageAdapter` / `PostgresAdapter` boundary into `server.ts` via `RuntimeStorageManager` (`server/storage/`) while preserving JSON mode for local development/rollback and preventing mixed JSON/PostgreSQL writes.

## 2. Architecture Before vs. After

- **Before:** `server.ts` called `loadStateFromDisk()` and `saveStateToDisk()` directly at module load and across routes, with an unawaited legacy `saveStateToPostgres()` dual-write when `DATABASE_URL` was set.
- **After:** `RuntimeStorageManager` (`server/storage/runtime-storage.ts`) selects exactly one `StorageAdapter` (`JsonStorageAdapter` or `PostgresAdapter`) via `resolveStorageConfig(env)`:
  - `STORAGE_MODE=json` (default): uses `JsonStorageAdapter` with atomic `STATE_FILE` persistence and zero PostgreSQL writes.
  - `STORAGE_MODE=postgres`: validates `validatePostgresConfig(env)` (`DATABASE_URL`, pool bounds, SSL), initializes `PostgresAdapter` with one shared `PostgresPoolManager` pool before `app.listen()`, fails startup (`exit 1`) on invalid/unreachable DB, disables JSON reads/writes, and closes the pool cleanly on `SIGTERM`/`SIGINT`.
  - Unrecognized `STORAGE_MODE` values fail closed.

## 3. Files Created & Modified

- **Created:** `server/storage/config.ts`, `server/storage/json-adapter.ts`, `server/storage/runtime-storage.ts`, `server/storage/index.ts`, `tests/phase4b-runtime-storage.test.ts`, `docs/PHASE-4B-RUNTIME-STORAGE-INTEGRATION.md`.
- **Modified:** `server.ts` (`runtimeStorage` initialization, `saveStateToDisk()`/`loadStateFromDisk()` mode guards, `/healthz`, `/api/health`, `/api/database/status`, `gracefulShutdown`).
