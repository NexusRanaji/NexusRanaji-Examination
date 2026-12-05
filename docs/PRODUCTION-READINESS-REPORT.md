# Nexus Ranaji Examination System — Phase 3D Production Readiness & Architecture Report

**Assessment Date:** 2026-12-04  
**Repository:** `C:\Users\malpa\Projects\nexus-github-release`  
**Branch / HEAD:** `main` (`b434a2304d366c9a069599e8d59a6877111bd218`)  
**Assessment Mode:** Read-Only Architectural & Operational Assessment (no code, test, config, or database modifications)

---

## 1. Executive Readiness Verdict

**Verdict:** **NOT READY FOR MULTI-USER PRODUCTION** *(Ready for controlled single-instance staging/UAT only)*

While application security (Phases 1A–1C), examination engine integrity & notifications (Phases 2A–2D), and browser UAT + defect remediation (Phases 3A–3C) are verified and solid in single-instance JSON-backed execution, **production launch is blocked** by `P0` persistence and storage limitations:
1. Runtime state lives in 20 in-memory arrays serialized as a monolithic JSON blob (`saveStateToDisk()`), with `saveStateToPostgres()` executing asynchronously (fire-and-forget) rather than using normalized relational tables, ACID transactions, row-level locking, or unique constraints.
2. Uploaded files (`uploads/`) are stored on the local server filesystem rather than durable object storage.
3. No automated off-host backups, restore verification, external monitoring/alerting, CI/CD pipeline (`.github/` absent), or measured load/concurrency evidence (100–1,000 users) exist yet.

---

## 2. Verified Release Inventory

| Component | Verified Implementation |
|---|---|
| **Application Architecture** | Single-process Node.js/Express backend (`server.ts`, bundled to `server.js`) serving a React 19 SPA (`dist/`) in `NODE_ENV=production`. |
| **Frontend Stack** | React 19, Vite 8, Tailwind CSS 4, Lucide icons, KaTeX (`katex`, `rehype-katex`, `remark-math`), Recharts, jsPDF, XLSX (`src/App.tsx`, `src/components/*`). |
| **Backend Stack** | Express 4, TypeScript (`tsx` / `esbuild`), `jsonwebtoken`, `bcryptjs`, `cors`, `dotenv`, `pg`, `@supabase/supabase-js`, `@google/genai`. |
| **Entry Points & Build** | `npm run dev` (`tsx server.ts`), `npm run build` (`vite build && esbuild server.ts --platform=node --format=esm --packages=external --bundle --outfile=server.js`), `npm run lint` (`tsc --noEmit`). |
| **Authentication & Authorization** | JWT (`HS256`, `JWT_SECRET >= 32` chars enforced in `NODE_ENV=production`), `expectedRole` validation on login, `bcryptjs` password hashing, `mustChangePassword` enforcement (`403 PASSWORD_CHANGE_REQUIRED`), `requireAuth` & `requireRole`, strict parent-child and teacher-class/subject/ownership checks (`server.ts`). |
| **User Roles** | `superadmin`, `teacher`, `student`, `parent`. |
| **Examination Lifecycle** | `draft` -> `published` -> `cancelled` / `completed` / deleted; server-authoritative personal timer + transmission grace (`examAttempts`), autosave (`PUT /api/exams/:id/attempt/answers`), proctoring (`cheatingAudits`), idempotent submission (`POST /api/exams/:id/submit`), teacher reschedule (`POST /api/teacher/reschedule`), and subjective evaluation (`PATCH /api/teacher/submissions/:id/evaluate`). |
| **Question Types & Grading** | 7 canonical types (`single`, `true_false`, `multi`, `short`, `numerical`, `fill_blank`, `subjective`) via isomorphic `src/lib/questionTypes.ts`; exact objective match, numerical tolerance (`0.01` default), subjective `pending_manual` queue. |
| **Notification Architecture** | Targeted, deduplicated (`eventKey`) in-app notifications (`appNotifications`) with per-user `readBy[]` tracking, emitted on publish, schedule change, cancel, delete, approaching (<24h on poll), submit, evaluate, and reschedule. No external email/SMS provider. |
| **File & Document Storage** | Local disk `uploads/` directory (`UPLOAD_DIR`, 1 MB limit) with metadata in `uploadedFiles` JSON array (`server.ts` L1101–1118, L2390–2440). |
| **Current Persistence** | 20 in-memory collections persisted atomically to `STATE_FILE` (`DB_FILE` or `data/nexus_school_db.json`) via temp-file + `renameSync`; optional async JSON snapshot sync to PostgreSQL (`saveStateToPostgres`). |
| **Environment Config** | `.env*` gitignored; `.env.example` & `.env.staging.example` tracked; runtime DB connect endpoint disabled (`403` in `server.ts` L8503). |
| **Health Endpoints** | `GET /healthz` and `GET /api/health` returning `200 {"status":"ok"}`. |
| **Backup & Restore** | `POST /api/database/sync` (`superadmin`) triggers manual `saveStateToPostgres` snapshot; no automated scheduled backup or verified restore pipeline exists. |
| **Logging & Error Handling** | Structured JSON logs for startup/shutdown (`SIGTERM`/`SIGINT` graceful close with 10s timeout, `server.ts` L8667–8693) and request errors with `requestId`. No external APM/log aggregation. |
| **Tests & UAT Evidence** | 13 automated test suites (134+ isolated tests across `hardening`, `phase1a`–`1c`, `phase2b`–`2d`, `phase3c`, and modernized legacy suites) + Phase 3B/3C browser UAT (`docs/UAT-RESULTS.md`). |

---

## 3. Production Readiness Assessment

### A. Application Reliability
| Area | Status | Evidence & Notes |
|---|---|---|
| Startup & graceful shutdown | **READY WITH LIMITATIONS** | `SIGTERM`/`SIGINT` handlers flush `saveStateToDisk()`, close HTTP server, end `pool` (`server.ts` L8667–8693). Single-process only. |
| Error handling & health checks | **READY WITH LIMITATIONS** | `/healthz` and `/api/health` return `200`; global error handler returns `requestId`. Health checks do not yet probe PostgreSQL connectivity. |
| Session handling | **READY** | Stateless JWT with `expectedRole`, deleted-user rejection (`401`), and `mustChangePassword` enforcement verified in Phases 1A–1B. |
| Exam timer, autosave & idempotency | **READY WITH LIMITATIONS** | Server-authoritative timer, reload persistence, and `idempotencyKey` verified in Phase 2B & UAT. Limited by in-memory/JSON persistence under multi-worker or crash mid-async-sync scenarios. |
| Result consistency & notifications | **READY WITH LIMITATIONS** | Authoritative server grading, `pending_manual` subjective workflow, and deduplicated notifications verified in Phases 2C–2D & UAT. Approaching-exam alerts trigger on `/api/notifications` poll rather than a background scheduler. |
| Recovery after restart | **READY WITH LIMITATIONS** | Verified on single-instance disk `DB_FILE` in Phases 2B–2D; async Postgres sync (`saveStateToPostgres`) is not awaited before HTTP response. |

### B. Security
| Area | Status | Evidence & Notes |
|---|---|---|
| JWT signing, verification & rotation | **READY WITH LIMITATIONS** | `NODE_ENV=production` exits if `JWT_SECRET` < 32 chars (`tests/hardening.test.ts`). No dual-key secret rotation mechanism implemented yet. |
| Password hashing & reset flows | **READY** | `bcryptjs` hashing, `rawPassword` purged/omitted, mandatory temp-password change verified in Phases 1A–1B. |
| RBAC, parent-child & teacher isolation | **READY** | Enforced server-side across all 4 portals; verified in Phase 1C, Phase 3B, and Phase 3C. |
| CORS & CSP | **READY** | `x-user-id` removed; strict CSP with `worker-src 'self' blob:;` verified in Phase 3C (`0` console CSP errors). |
| Rate limiting | **READY WITH LIMITATIONS** | `loginRateLimits` (`Map`, 5 failed attempts / 15 min -> `429`) is in-memory (`server.ts` L3521); resets on restart and is not shared across instances. General API endpoints lack rate limiting. |
| Input validation & audit trail | **READY** | Strict question/exam/user validation and `loginAudits`, `cheatingAudits`, `submissionAudits`, `deletedCredentialAudits` recorded. |
| File upload security | **READY WITH LIMITATIONS** | 1 MB limit & role restriction (`teacher`, `superadmin`) in `server.ts` L2391; stored on local `uploads/` disk without malware scanning. |
| Dependency vulnerabilities | **NOT VERIFIED** | `npm audit` has not been executed or gated in CI. |

### C. Data Integrity
| Area | Status | Evidence & Notes |
|---|---|---|
| Concurrent writes & transactions | **BLOCKED** | Entire state is serialized via `saveStateToDisk()` (`server.ts` L2589–2614); no SQL transactions, row locks, or optimistic concurrency control. |
| Unique constraints & referential integrity | **BLOCKED** | Enforced in JS array lookups only; no PostgreSQL foreign keys, unique indexes, or check constraints. |
| Backup consistency & restore verification | **BLOCKED** | No automated scheduled backup or tested point-in-time restore procedure exists. |
| Migration safety | **BLOCKED** | No relational schema or versioned migration tool (`node-pg-migrate` / Prisma / SQL migrations) exists. |
| Data retention & exam history | **READY WITH LIMITATIONS** | Audit trails (`submissionAudits`, `cheatingAudits`) preserved in JSON state; formal retention/archival policy not yet automated. |

### D. Operational Readiness
| Area | Status | Evidence & Notes |
|---|---|---|
| Monitoring & alerting | **BLOCKED** | No metrics endpoint, uptime alerting, or error-rate alerts configured. |
| Application & DB logs | **READY WITH LIMITATIONS** | Console JSON logs exist for lifecycle/errors (`requestId`), but no centralized log shipping/retention. |
| Disk, storage & DB monitoring | **BLOCKED** | No alerts for disk usage (`uploads/` / `data/`), DB pool saturation, or slow queries. |
| Incident response & maintenance | **READY WITH LIMITATIONS** | Staging runbook exists (`docs/STAGING-RUNBOOK.md`); production incident/maintenance runbooks pending hosting selection. |

---

## 4. PostgreSQL Migration Plan (Provider-Neutral)

- **Target Architecture:** Replace monolithic JSON state (`saveStateToDisk` + async `saveStateToPostgres` blob) with normalized PostgreSQL tables accessed via a pooled `pg` data access layer using explicit `BEGIN ... COMMIT` transactions.
- **Schema Mapping (20 JSON Collections -> Normalized Tables):**
  - *Core Identity & Structure:* `academic_years`, `classes`, `divisions` (FK -> `classes`), `subjects`, `class_subjects` (composite PK `(class_id, subject_id)`), `users` (unique `username`, normalized `email`, `phone`, `role` check, `must_change_password`), `parent_children` (M:N join table with FKs to `users`, replacing `parentId`/`childrenIds` drift), `teacher_assignments` (FK -> `users`, `classes`, `divisions`, `subjects`).
  - *Assessment & Grading:* `question_bank` (FK -> `classes`, `subjects`, `users`, JSONB `options` + canonical `type` check), `exams` (FK -> `classes`, `subjects`, `users`; `division_id` nullable or `'all'` check; `status` check), `exam_questions` (FK -> `exams`, ordered), `exam_attempts` (unique `(exam_id, student_id)` for active attempt, `started_at`, `saved_answers` JSONB, `status`), `submissions` (partial unique index on `(exam_id, student_id) WHERE NOT rescheduled AND NOT deleted`, optional unique `idempotency_key` per student/exam, `manual_grades` JSONB, `question_evaluations` JSONB), `submission_audits`, `cheating_audits`.
  - *Operations & Communications:* `notifications` + `notification_reads` (PK `(notification_id, user_id)` replacing `readBy[]` array), `school_notices`, `study_materials`, `support_tickets` + `ticket_replies`, `uploaded_files`, `login_audits`, `deleted_credential_audits`, `academic_config`.
- **Transaction Boundaries:**
  - `POST /api/exams/:id/submit`: `SERIALIZABLE` or `SELECT ... FOR UPDATE` on `exam_attempts` + insert `submissions` + update `users.bonus_points` + insert `notifications` in one transaction.
  - `POST /api/teacher/reschedule`: update `submissions` (`rescheduled = true`) + insert `submission_audits` + reset `exam_attempts` + supersede `cheating_audits` + reverse `users.bonus_points` + insert `notifications` in one transaction.
  - `PATCH /api/teacher/submissions/:id/evaluate`: lock `submissions` row, recompute score/bonus delta, update `users.bonus_points`, insert `notifications` in one transaction.
  - `DELETE /api/teacher/exams/:id` & parent-child linking: atomic multi-table transactions.
- **Indexing Strategy:** Indexes on `users(username)`, `users(role, class_id, division_id)`, `exams(class_id, status, start_time)`, `submissions(exam_id, student_id)`, `notifications(target_role, target_user_id, created_at DESC)`, `notification_reads(user_id)`.
- **JSON-Only Data & Risks:** Existing `data/nexus_school_db.json` contains legacy fields (`read: true` on old notifications, optional `marks` vs `points`, `parentId`/`childrenIds` links that must be reconciled into `parent_children` without duplicates).
- **Migration Validation & Rollback:** Dry-run ETL script comparing pre/post row counts, score sums, user/child link counts, and password hashes; versioned forward/down SQL migrations; snapshot DB before cutover for deterministic rollback.

---

## 5. Provider-Neutral Production Hosting Architecture

- **Frontend Hosting:** Static SPA (`dist/`) served via CDN/HTTPS or co-located behind reverse proxy with strict `Content-Security-Policy` and cache headers.
- **Backend Application Hosting:** Containerized or managed Node.js service (`node server.js`, `NODE_ENV=production`) behind TLS-terminating reverse proxy.
- **PostgreSQL Hosting:** Managed PostgreSQL with SSL/TLS required, connection pooling (e.g., `pg.Pool` max connections sized to DB tier), and automated snapshots.
- **File / Object Storage:** S3-compatible private object storage for `uploads/` (exam diagrams, study materials) accessed via authenticated backend proxy or short-lived signed URLs—never ephemeral container disk.
- **Domain, HTTPS & Secrets:** Mandatory HTTPS, HSTS, and platform secret manager injection (`JWT_SECRET`, `DATABASE_URL`, `GEMINI_API_KEY`, storage credentials) with zero secrets in Git.
- **Single-Instance vs. Horizontal Scaling:** A single backend instance paired with managed PostgreSQL + object storage is sufficient for initial school rollout once `DB` and `uploads/` are externalized. Horizontal scaling (>1 app instance) additionally requires moving `loginRateLimits` (`Map`) to a shared store (e.g., Redis or PostgreSQL) and sticky/stateless health checks.

---

## 6. Capacity & Load-Testing Plan (Future Validation Only)

*No load tests have been executed; no concurrency capacity (100–1,000 users) is claimed.*

- **Target Scenarios (Dedicated Load-Test Environment, Isolated DB):**
  - Tiers: `100`, `200`, `500`, and `1,000` concurrent authenticated users.
  - Workflow mix: Login (`10%`), Dashboard + Exam listing (`20%`), Simultaneous exam start burst (`GET /take`, `15%`), Periodic autosave (`PUT /attempt/answers`, `35%`), Exam submission (`POST /submit`, `10%`), Result/Parent review (`10%`).
- **Metrics & Acceptance Criteria (Proposed Targets):**
  - Error rate `< 0.5%` (0 `5xx` responses on submit/autosave).
  - Latency: `p50 < 150ms`, `p95 < 500ms`, `p99 < 1200ms` (autosave `p95 < 400ms`).
  - Zero duplicate submissions, zero lost autosaves, zero `NaN`/corrupted scores, DB pool wait `< 50ms`, CPU `< 75%`, memory stable without leaks.

---

## 7. Backup, Restore & Disaster Recovery (Proposed Targets)

- **Proposed Targets (Require Approval & Validation):**
  - **RPO:** `<= 15 minutes` during active exam windows (automated WAL archiving / PITR), `<= 24 hours` off-peak.
  - **RTO:** `<= 60 minutes` for full service restoration.
- **Backup Strategy:** Automated encrypted daily PostgreSQL snapshots + continuous WAL/PITR, versioned/replicated object storage backups (`uploads/`), 30-day daily + 12-month monthly retention, and monthly automated restore drills to an isolated verification DB.
- **Recovery Procedures:** Failed deployment -> revert container/release tag + run pre-checked down-migration only if backward-compatible (prefer expand-and-contract schema migrations); Incident response -> contain -> snapshot evidence -> restore -> verify `/healthz` + integrity checksums -> post-incident audit.

---

## 8. CI/CD & Release Management

*Inspection confirmed `.github/` does not currently exist in the repository.*

- **Proposed Pipeline Stages:**
  1. PR checks (`tsc --noEmit`, `git diff --check`)
  2. Automated isolated test suite (`DATABASE_URL=''`, all phase & legacy suites)
  3. Production build (`npm run build` + `node --check server.js`)
  4. Security & dependency review (`npm audit --omit=dev --audit-level=high`, secret scan)
  5. Staging deploy + automated health/smoke check (`scripts/verify-staging.ts` equivalent)
  6. Manual approval checkpoint
  7. Database migration step (expand-only before app rollout)
  8. Production deploy + post-deploy `/healthz` & `/api/health` verification + automatic rollback on health failure.
- **Branch Protection:** Require PR review, status checks passing, signed/protected `main` branch, environment-scoped secrets.

---

## 9. Compliance & School Data Protection

- **Data Minimization & Role Isolation:** Student PII (`email`, `phone`, `rollNo`) restricted to authorized roles; `publicUser()` strips password hashes; notifications avoid leaking student marks/PII to unauthorized recipients; `parent-child` and `teacher-class` boundaries enforced server-side.
- **Operational Controls Needed:** Documented data retention/archival policy (graduated students, old audit logs), encrypted backups, formal breach/incident notification SOP, secure CSV/PDF export access logging, and school legal/privacy sign-off (DPDP/local education regulations) prior to go-live. *No legal certification is claimed.*

---

## 10. Prioritized Production Blocker Register

| ID | Priority | Category | Description & Evidence | Why It Matters | Required Remediation | Dependencies | Suggested Phase | Acceptance Criteria |
|---|---|---|---|---|---|---|---|---|
| **BLK-01** | **P0** | Data Integrity | Monolithic JSON state (`saveStateToDisk`) + async `saveStateToPostgres` blob (`server.ts` L2589–2614). | Concurrent exam writes/restarts risk lost updates or state divergence; no ACID transactions or FK/unique constraints. | Migrate all 20 collections to normalized PostgreSQL tables with FKs, unique indexes, and synchronous transactions. | Managed PostgreSQL | Phase 4A | All writes use synchronous SQL transactions; zero JSON state reliance in prod; migration parity verified. |
| **BLK-02** | **P0** | Storage | Uploaded files stored on local `uploads/` disk (`server.ts` L1101, L2391). | Ephemeral host restarts or multi-instance deployments lose uploaded diagrams/materials. | Migrate `uploads/` to private S3-compatible object storage with authenticated access. | Object storage bucket | Phase 4B | Uploads survive container replacement and are inaccessible without auth. |
| **BLK-03** | **P0** | Backups / DR | No automated scheduled DB/file backups or tested restore procedure (`server.ts` L8509 is manual sync only). | Hardware/DB failure or bad migration could permanently lose student exam submissions. | Enable encrypted automated DB snapshots + PITR, object storage versioning, and verify restore drill. | Phase 4A & 4B | Phase 4B | Successful isolated restore drill meeting proposed RPO/RTO targets. |
| **BLK-04** | **P1** | Operational | No external monitoring, alerting, or DB/disk health checks (`server.ts` `/healthz` checks HTTP only). | Silent DB outages, disk exhaustion, or 5xx spikes during exams go undetected. | Add DB connectivity readiness probe (`/readyz` or `/api/health`), structured log shipping, and alerts. | Hosting platform | Phase 4D | Alerts fire on 5xx spikes, DB failure, or high latency in staging drill. |
| **BLK-05** | **P1** | Capacity | Zero measured load-test evidence for 100–1,000 concurrent users. | Simultaneous exam starts/autosaves could exhaust DB pool, CPU, or event loop. | Execute isolated load tests (100/200/500/1,000 users) and tune DB pool/indexes. | Phases 4A–4D | Phase 4E | Meets p95/error-rate targets with zero duplicate/lost submissions. |
| **BLK-06** | **P1** | CI/CD & Security | No `.github/workflows` CI/CD pipeline and `npm audit` unverified. | Regressions or high/critical dependency CVEs could reach production unchecked. | Add CI pipeline (`lint`, `test`, `build`, `npm audit`) and branch protection. | GitHub repo settings | Phase 4C | PRs blocked on test/lint/audit failures. |
| **BLK-07** | **P2** | Security / Scaling | `loginRateLimits` is in-memory `Map` (`server.ts` L3521); no general API rate limit; no JWT key rotation. | Rate limits reset on restart and do not coordinate across >1 instance. | Move rate limiter to shared store (Redis/Postgres) before scaling >1 instance; document JWT rotation runbook. | Phase 4A / Redis | Phase 4E | Rate limits persist across restarts/instances. |
| **BLK-08** | **P3** | Notifications | Approaching-exam reminders fire on `/api/notifications` poll (`server.ts` L3427); no email/SMS delivery. | Users only see approaching reminders when logged in polling notifications. | Add scheduled worker/cron + optional email/SMS provider if required by school. | Phase 4A | Future | Reminders dispatch proactively on schedule. |
