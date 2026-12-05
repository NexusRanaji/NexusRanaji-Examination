# PRODUCTION INCIDENT RESPONSE RUNBOOK

**System:** Nexus Ranaji English School Examination System  
**Scope:** Application Availability, PostgreSQL Connectivity, Security Events, and Backup/Recovery Escalation

---

## 1. Monitoring Signals & Health Endpoints

| Signal / Endpoint | Purpose | Expected Healthy State |
|---|---|---|
| `GET /livez` or `GET /api/health/live` | Process liveness (independent of DB) | `200 { status: "alive", uptimeSeconds }` |
| `GET /readyz` or `GET /api/health/ready` | Storage initialization + DB readiness | `200 { status: "ok", storageMode, initialized: true }` |
| `GET /healthz` or `GET /api/health` | Compatibility readiness probe | `200 { status: "ok", storageMode }` |
| `GET /api/admin/ops/metrics` | Superadmin-only aggregate ops metrics | `200` with request counts, 4xx/5xx, latency, security counts, sanitized pool stats |
| Structured JSON logs (`stdout`/`stderr`) | Request, error, lifecycle, and security events | `level`, `timestamp`, `service`, `environment`, `requestId`, `event` |

> **Note:** `/api/admin/ops/metrics` tracks in-memory aggregate counters that **reset on process restart**. Persistent external log/metric aggregation should be configured at the hosting platform layer without transmitting raw student/parent PII or credentials.

---

## 2. Recommended Alert Conditions & Escalation

| Condition | Severity | Immediate Action |
|---|---|---|
| `/livez` non-200 or process restart loop | **SEV-1** | Inspect `UNCAUGHT_EXCEPTION`, `UNHANDLED_REJECTION`, or `STORAGE_INITIALIZATION_FAILED` logs; verify `JWT_SECRET` (>= 32 chars) and `DATABASE_URL`. |
| `/readyz` returns `503` | **SEV-1** | Check PostgreSQL availability, network/SSL settings (`PG_SSL`), and `PG_IDLE_CLIENT_ERROR` logs. Do **not** switch production to JSON fallback. |
| Sustained `5xx` spike or elevated `avgLatencyMs` | **SEV-2** | Correlate `requestId` in `GLOBAL_ERROR_HANDLER` logs; inspect `/api/admin/ops/metrics` `storage.pool` (`waitingCount > 0` indicates pool saturation). |
| Spike in `LOGIN_RATE_LIMITED` (`429`) or `AUTH_REJECTED` (`401`) / `RBAC_FORBIDDEN` (`403`) | **SEV-2** | Review `login_audits` via Superadmin portal; verify whether an account is under brute-force attack or misconfigured client traffic. |
| Backup job failure or checksum mismatch | **SEV-2** | Escalate to infrastructure administrator; follow [POSTGRESQL-BACKUP-RESTORE-RUNBOOK.md](file:///C:/Users/malpa/Projects/nexus-github-release/POSTGRESQL-BACKUP-RESTORE-RUNBOOK.md). |

---

## 3. Incident Investigation Procedure

1. **Triage:** Check `/livez` and `/readyz` first to isolate process crashes vs. database/storage outages.
2. **Correlate by `requestId`:** Every API error response returns `{ error, requestId }` and `X-Request-Id`. Search structured logs for that `requestId`.
3. **Verify Pool Saturation:** As Superadmin, query `GET /api/admin/ops/metrics` and inspect `storage.pool` (`totalCount`, `idleCount`, `waitingCount`, `max`).
4. **Preserve Evidence:** Capture sanitized logs before restarting services. Never disable `JWT_SECRET` checks, RBAC (`requireRole`), or rate limiting to mitigate an incident.

---

## 4. Backup & Recovery Escalation

- All backup verification, isolated restore testing, target-database safety rules, and recovery validation steps are governed by [POSTGRESQL-BACKUP-RESTORE-RUNBOOK.md](file:///C:/Users/malpa/Projects/nexus-github-release/POSTGRESQL-BACKUP-RESTORE-RUNBOOK.md).
- **Never** run `pg_restore --clean` or `DROP DATABASE` against a live production database with active connections. Always quiesce traffic, take a pre-change snapshot, and validate in an isolated recovery database first.
- No RPO or RTO guarantee is claimed prior to measured production-volume load validation.

---

## 5. Secret-Handling Requirements

- **Never** log or commit `JWT_SECRET`, `DATABASE_URL` passwords, `PGPASSWORD`, `Bearer` tokens, or Gemini API keys.
- All structured logs pass through `sanitizeLogText` / `sanitizeLogValue` ([logger.ts](file:///C:/Users/malpa/Projects/nexus-github-release/server/ops/logger.ts)).
- Rotate `JWT_SECRET` immediately if a secret exposure is suspected (invalidates all active sessions).

---

## 6. Operational Responsibilities

- **Application On-Call / Maintainer:** Monitor `/livez`, `/readyz`, 5xx rates, and application logs; coordinate hotfixes.
- **Database / Infrastructure Administrator:** Manage PostgreSQL availability, connection pool sizing (`PG_POOL_MAX`), backups, and isolated restore verification.
- **School Superadmin:** Monitor `login_audits` and `/api/admin/ops/metrics` for suspicious login or RBAC patterns; coordinate exam-window communication.
