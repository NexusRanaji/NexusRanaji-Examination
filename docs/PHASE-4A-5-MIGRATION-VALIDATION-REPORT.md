# Phase 4A-5: Migration Validation Report (Synthetic Fixture Verification)

## 1. Scope & Honesty Notice

This report documents **isolated synthetic fixture testing** of the Phase 4A-5 migration tooling against a stateful mock `PoolLike` in `tests/phase4a5-migration.test.ts`.
- **Actual school data migrated:** None (`data/nexus_school_db.json` untouched; SHA-256 verified).
- **Live PostgreSQL tested:** No (`nexus_ranaji_dev` untouched; live PostgreSQL validation is Phase 4A-6).

## 2. Parity & Safety Results (Synthetic Fixture)

| Check | Result | Notes |
|---|---|---|
| Mapping Completeness | Passed | All 20 persisted collections mapped to 25 tables; 3 runtime-only keys excluded |
| Source Validation | Passed | Validated synthetic fixture; detected injected parent-child contradiction; preserved historical audit orphan |
| Dry-Run | Passed | Zero writes (`writeCount === 0`); detected read-only target ID conflicts |
| Transactional Import & Rollback | Passed | Refused `data/nexus_school_db.json` and `nexus_ranaji_dev`; rolled back on mid-import error; synced sequences |
| Data Parity | Passed | 25/25 tables matched row counts and canonical value SHA-256 hashes |
| Scoped Rollback | Passed | Deleted only `run-1` records in reverse dependency order; preserved pre-existing rows |
