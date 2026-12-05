# PHASE 4 — STAGE 2: DEPLOYMENT PREPARATION REPORT

**Repository:** `C:\Users\malpa\Projects\nexus-github-release`  
**Branch:** `main`  
**HEAD:** `b434a2304d366c9a069599e8d59a6877111bd218`  
**Status:** **PREPARED FOR STAGING** *(No cloud resources provisioned, no DNS modified, no commits/pushes performed)*

---

## 1. Files Changed / Added

1. **[railway.json](file:///C:/Users/malpa/Projects/nexus-github-release/railway.json)** *(Created)*:
   - Single Railway deployment configuration specifying build (`npm ci && npm run build`), start (`node server.js`), health check (`/readyz`, timeout `300s`), and restart policy (`ON_FAILURE`, max `3` retries).
   - No `Dockerfile` or duplicate deployment configuration was added because Railway natively builds and runs the Node.js + Vite + esbuild stack.
2. **[server.ts](file:///C:/Users/malpa/Projects/nexus-github-release/server.ts#L1114-L1117)** *(Modified)* & **[server.js](file:///C:/Users/malpa/Projects/nexus-github-release/server.js)** *(Rebuilt)*:
   - Added `UPLOAD_DIR` environment variable override (`process.env.UPLOAD_DIR?.trim() ? path.resolve(process.env.UPLOAD_DIR.trim()) : path.join(process.cwd(), 'uploads')`), supporting Railway Persistent Volume mounts at `/app/uploads` cleanly.
3. **[PHASE-4-DEPLOYMENT-PREPARATION-REPORT.md](file:///C:/Users/malpa/Projects/nexus-github-release/PHASE-4-DEPLOYMENT-PREPARATION-REPORT.md)** *(Created)*:
   - This deployment preparation report.

---

## 2. Approved Deployment Architecture

- **Backend & Static Frontend:** Railway Node.js service (`node server.js`), where Express serves the Vite-built `dist/` frontend and `/api/*` backend on the same origin.
- **Database:** Railway Managed PostgreSQL (private network + SSL).
- **Persistent Uploads:** Railway Persistent Volume mounted at `/app/uploads` (`UPLOAD_DIR=/app/uploads`).
- **DNS & TLS:** GoDaddy remains the domain registrar; Cloudflare manages DNS and Full (Strict) HTTPS proxying.

---

## 3. Railway Build & Start Configuration

- **Build Command:** `npm ci && npm run build`
  - Compiles React/Vite assets to `dist/` (`dist/index.html`) and bundles Express backend to `server.js` (`722.7kb`).
- **Start Command:** `node server.js`
  - Confirmed in [server.ts](file:///C:/Users/malpa/Projects/nexus-github-release/server.ts#L12228-L12245): when `dist/index.html` exists, Express serves `dist/` directly and **does not** trigger `viteBuild()` during startup.
- **Health Check:** `GET /readyz` (returns `200` only when `!isShuttingDown`, `runtimeStorage.isInitialized()`, and `runtimeStorage.healthCheck().ok`; returns `503` otherwise). Liveness remains independent on `GET /livez`.

---

## 4. Environment-Variable Checklist (No Secret Values Included)

| Variable | Development | Staging | Production | Notes |
|---|---|---|---|---|
| `NODE_ENV` | `development` | `production` | `production` | Enables HSTS and production 500 error sanitization |
| `PORT` | `3000` | Injected by Railway | Injected by Railway | Server binds `0.0.0.0:$PORT` |
| `STORAGE_MODE` | `json` or `postgres` | `postgres` | `postgres` | Fails fast if PostgreSQL is unreachable; no silent JSON fallback |
| `DATABASE_URL` | Local test DB URI | Staging Railway PG URI | Production Railway PG private URI | Never commit or log |
| `PG_SSL` | `false` (local) | `true` | `true` | Required for managed/remote PostgreSQL |
| `PG_POOL_MAX` | `10` | `10` | `10`–`20` (tuned after load test) | Bounded `1..100` |
| `JWT_SECRET` | Dev secret | Unique staging 64-hex secret | Unique prod 64-hex secret | Enforced >= 32 chars in `production`; generate via `openssl rand -hex 32` |
| `APP_URL` / `CLIENT_URL` | `http://localhost:3000` | `https://staging.<domain>` | `https://exams.<domain>` | Controls strict CORS allowlist |
| `UPLOAD_DIR` | `./uploads` | `/app/uploads` | `/app/uploads` | Must match Railway Persistent Volume mount path |
| `GEMINI_API_KEY` | Optional | Optional | Optional | Enables GyanMitra AI features |

---

## 5. Controlled Database Migration Procedure

- **No Automatic Startup Migrations:** Application startup does **not** run DDL migrations automatically.
- **Execution Command (Isolated Staging PostgreSQL Database Only):**
  ```bash
  node --import tsx scripts/migrate-postgres.ts --confirm-staging --target-db=<staging_db_name>
  ```
- **Safety Controls ([migrate-postgres.ts](file:///C:/Users/malpa/Projects/nexus-github-release/scripts/migrate-postgres.ts) & [migrations.ts](file:///C:/Users/malpa/Projects/nexus-github-release/server/postgres/migrations.ts)):**
  - Discovers `migrations/postgres/*.sql` (`001_initial_schema.sql`, etc.) in deterministic ascending order.
  - Uses `MigrationTracker.applyPendingMigrations` inside a `pg_advisory_xact_lock(94820173)` transaction with SHA-256 checksum validation in `schema_migrations(version, name, checksum, applied_at)`.
  - Fails closed if `DATABASE_URL` is invalid, rejects production/development/default `postgres` targets, and requires explicit `--confirm-staging` + `--target-db=<staging_db_name>`.
- **Verification:** Confirm `schema_migrations` row exists and `GET /readyz` returns `200 { status: "ok", storageMode: "postgres" }`.
- **Rollback Limitations:** Forward-only SQL migrations cannot be automatically reversed by Railway app rollback. Any schema rollback requires restoring the pre-migration `pg_dump --format=custom` snapshot into an isolated recovery database per [POSTGRESQL-BACKUP-RESTORE-RUNBOOK.md](file:///C:/Users/malpa/Projects/nexus-github-release/POSTGRESQL-BACKUP-RESTORE-RUNBOOK.md).

---

## 6. Persistent Uploads (`/app/uploads`)

- **Mount Requirement:** Mount a Railway Persistent Volume at `/app/uploads` and set `UPLOAD_DIR=/app/uploads`.
- **Permissions:** Node process user must have read/write permissions on `/app/uploads` (default Railway volume mount is writable by the container user; `server.ts` creates `UPLOAD_DIR` recursively if missing).
- **Persistence & Backup:** PostgreSQL `storage_metadata` stores file metadata only; binary image files live in `UPLOAD_DIR`. Schedule periodic volume snapshots or off-host archive backups of `/app/uploads` alongside PostgreSQL backups.
- **Recovery:** Restoring PostgreSQL without restoring `/app/uploads` will leave `storage_metadata` rows pointing to missing files (`404` on `/api/storage/files/:filename`); restore both DB and `/app/uploads` together during disaster recovery.

---

## 7. Rollback Procedure

1. **Application Rollback (No Schema Change):** Use Railway's one-click rollback to the previous successful deployment (`node server.js`), then verify `GET /livez` and `GET /readyz`.
2. **Database Rollback:** Follow [POSTGRESQL-BACKUP-RESTORE-RUNBOOK.md](file:///C:/Users/malpa/Projects/nexus-github-release/POSTGRESQL-BACKUP-RESTORE-RUNBOOK.md) and [PRODUCTION-INCIDENT-RESPONSE-RUNBOOK.md](file:///C:/Users/malpa/Projects/nexus-github-release/PRODUCTION-INCIDENT-RESPONSE-RUNBOOK.md) — restore the pre-change backup into an isolated recovery database, validate parity, and switch traffic only after verification.

---

## 8. Remaining Staging Prerequisites

1. Export existing GoDaddy DNS zone records (especially `MX`, `SPF`, `DKIM`, `DMARC`).
2. Decide exact staging and production hostnames (`staging.<domain>`, `exams.<domain>`).
3. Create Railway staging project, Managed PostgreSQL service, and `/app/uploads` volume.
4. Configure staging environment variables, run `node --import tsx scripts/migrate-postgres.ts --confirm-staging --target-db=<staging_db_name>` against the isolated staging PostgreSQL database only, and verify `/livez`, `/readyz`, `/api/admin/ops/metrics`, and upload persistence across redeploy.

---

## 9. Estimated Infrastructure Costs & Assumptions

> **Disclaimer:** Estimates only, not confirmed invoices. Exchange rate assumption: **1 USD = ₹86 INR**.

- **Minimum Viable Production (Railway Hobby $5/mo + ~512MB App + ~512MB PG + 5GB Vol + Cloudflare Free DNS):** ~**₹860 – ₹1,290 / mo** *(+ GoDaddy domain renewal ~₹1,000–₹1,500/yr)*.
- **Recommended Initial School Production (Railway Pro $20/mo + 1GB App + 1GB PG + 10GB DB Vol + 1GB Uploads Vol + Off-host Backups + Cloudflare Free DNS):** ~**₹2,150 – ₹3,300 / mo**.

---

## 10. Verification Results (Local Repository)

- **Full Test Suite (`npm test`):** **278/278 passed** across **40** suites (`0` failed, `0` cancelled, `0` skipped, `0` todo, `158646.6142ms`).
- **Lint (`npm run lint`):** **0 errors**.
- **Build (`npm run build`):** **passed** (`server.js 722.7kb`).
- **Whitespace (`git diff --check`):** **clean** (only Git LF/CRLF notice on `server.js`).
- **Source JSON Integrity (`data/nexus_school_db.json`):** SHA-256 `D1A9F51A650CA67695CE525EBAB9416AE6870207BB5CA40F9735B32ED870A2B9` (unchanged).
- *Note:* Local test passes do not substitute for staging verification on Railway with managed PostgreSQL and a mounted `/app/uploads` volume.
