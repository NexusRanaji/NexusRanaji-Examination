# Nexus Ranaji English School — Operations, Backup, Incident & Maintenance Guide

---

## 1. Health & Operational Monitoring
- **Liveness:** `GET /livez` → `200 {"status":"alive","uptimeSeconds":...}` (independent of DB).
- **Readiness:** `GET /readyz` → `200 {"status":"ok","storageMode":"postgres","initialized":true}` (verifies PostgreSQL connectivity).
- **Protected Ops Metrics (Superadmin JWT required):** `GET /api/admin/ops/metrics` returns:
  - `requests`: total, 2xx/3xx, 4xx, 5xx, `avgLatencyMs`, `maxLatencyMs`
  - `securityEvents`: `authFailures401`, `forbidden403`, `rateLimited429`, `adminActions`
  - `submissions`: `attempted`, `succeeded`, `failed`
  - `storage.pool`: `totalCount`, `idleCount`, `waitingCount`, `max`
  - `uploadStorage`: `fileCount`, `totalBytes` in `UPLOAD_DIR`
  - `backupStatus`: last recorded backup status (`backups/last-backup-status.json` if configured)
  - `processMemory`: `rssMb`, `heapUsedMb`
  - `alerts`: active `SEV-1`/`SEV-2` alert conditions (`STORAGE_UNHEALTHY`, `PG_POOL_SATURATION`, `HTTP_5XX_ERRORS`, `SUBMISSION_FAILURES_DETECTED`, `LOGIN_RATE_LIMIT_SPIKE`, `BACKUP_FAILED`)
- **Automated Ops Check CLI:**
  ```bash
  NEXUS_ADMIN_TOKEN=<jwt> node --import tsx scripts/phase7-ops-check.ts --execute --target <url>
  ```

---

## 2. Backup & Recovery
- Full procedure: [POSTGRESQL-BACKUP-RESTORE-RUNBOOK.md](file:///C:/Users/malpa/Projects/nexus-github-release/POSTGRESQL-BACKUP-RESTORE-RUNBOOK.md)
- Utilities: [pg-backup-restore.ts](file:///C:/Users/malpa/Projects/nexus-github-release/scripts/backup/pg-backup-restore.ts)
- **Key Rules:**
  - Always use `pg_dump --format=custom --no-owner --no-privileges` with `PGPASSWORD` via environment (never in CLI args).
  - Verify every archive with `verifyPgBackupArchive` (non-zero size, SHA-256, `pg_restore --list` TOC check).
  - Always test restores into an isolated fresh database first (`CREATE DATABASE <recovery_db>`) and run `compareDatabaseConsistency`.

---

## 3. Incident Response & Rollback
- Full runbook: [PRODUCTION-INCIDENT-RESPONSE-RUNBOOK.md](file:///C:/Users/malpa/Projects/nexus-github-release/PRODUCTION-INCIDENT-RESPONSE-RUNBOOK.md)
- **Quick Triage:**
  1. Check `/livez` and `/readyz`.
  2. Correlate any error `requestId` / `X-Request-Id` in structured JSON logs.
  3. Inspect `GET /api/admin/ops/metrics` for `storage.pool.waitingCount > 0`, `status5xx`, or `submissions.failed`.
  4. For failed deployments, roll back to the previous verified Railway deployment / Git commit (`38da722` or prior known-good tag) and re-verify `/livez` and `/readyz`.

---

## 4. Deployment & Maintenance Checklist
1. Run `npm run lint`, `npm run build`, and `npm test` before committing.
2. Verify `data/nexus_school_db.json` SHA-256 is unchanged if untouched.
3. Deploy via GitHub `main` → Railway (`Build: npm run build`, `Start: node server.js`, `Healthcheck: /readyz`, `UPLOAD_DIR: /app/uploads`).
4. Verify `/livez`, `/readyz`, and `GET /api/admin/ops/metrics` after every release.
