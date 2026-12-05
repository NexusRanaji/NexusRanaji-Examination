# Nexus Ranaji Examination System — Production Deployment Roadmap

**Baseline:** Phases 1A–3D Complete on `main` (`b434a2304d366c9a069599e8d59a6877111bd218`)  
**Rule:** Each milestone requires explicit stakeholder/user approval before execution. Do not start any Phase 4 work without approval.

---

## Milestone 1 (Phase 4A): PostgreSQL Relational Migration
- **Objective:** Replace JSON-file + async blob persistence with normalized, transactional PostgreSQL persistence.
- **Scope:** Design & apply SQL migrations for all 20 collections, rewrite `server.ts` data access to synchronous `pg` transactions, build & dry-run JSON->PostgreSQL ETL script, and update `/healthz`/`/readyz` to verify DB connectivity.
- **Prerequisites:** Managed PostgreSQL instance provisioned (staging & prod); approved schema design.
- **Deliverables:** Versioned SQL migrations, transactional repository layer, idempotent ETL script, rollback SQL/procedure.
- **Tests:** Full isolated test suite (134+ tests) running against PostgreSQL test DB + concurrency/race tests on `submit`, `reschedule`, `evaluate`, and `idempotencyKey`.
- **Acceptance Criteria:** Zero JSON state writes in production mode; all existing suites pass against PostgreSQL; ETL parity check (row counts, scores, hashes, parent-child links) 100% matched.
- **Risks:** Legacy JSON edge cases (`read: true`, `marks` vs `points`, dual parent-child links) causing constraint failures during ETL.
- **Approval Required:** Explicit approval of PostgreSQL provider/tier and schema migration start.

---

## Milestone 2 (Phase 4B): Object Storage & Automated Encrypted Backups
- **Objective:** Eliminate local disk `uploads/` dependency and establish verified encrypted backups & DR.
- **Scope:** Migrate `uploads/` to private S3-compatible object storage, enable automated daily DB snapshots + PITR WAL archiving, configure object versioning, and execute an isolated restore drill.
- **Prerequisites:** Phase 4A complete; object storage bucket provisioned.
- **Deliverables:** Object storage adapter, upload migration script, backup schedule config, tested restore runbook with measured RPO/RTO.
- **Tests:** Upload/download/delete auth tests; full DB + file restore drill into a clean verification environment.
- **Acceptance Criteria:** Container replacement loses zero uploaded files; restore drill meets approved RPO (`<= 15 min` proposed) and RTO (`<= 60 min` proposed).
- **Risks:** Broken legacy `/uploads/...` URLs if existing exam image references are not migrated.
- **Approval Required:** Explicit approval of storage provider and backup retention policy.

---

## Milestone 3 (Phase 4C): Production Hosting & CI/CD Pipeline
- **Objective:** Provision provider-neutral staging/production hosting, HTTPS/domain, secret management, and automated CI/CD.
- **Scope:** Configure TLS domain, environment-separated secret manager (`JWT_SECRET`, `DATABASE_URL`, storage keys), reverse proxy, and `.github/workflows` CI/CD with branch protection and manual prod approval gate.
- **Prerequisites:** Phases 4A–4B complete; hosting provider selected & approved.
- **Deliverables:** `.github/workflows/ci.yml` & `deploy.yml`, branch protection rules, staging & production environment configs.
- **Tests:** Automated PR checks (`tsc --noEmit`, isolated tests, `npm audit`, `npm run build`), staging deploy smoke test (`verify-staging.ts` equivalent).
- **Acceptance Criteria:** PRs blocked on failing checks; staging deploys cleanly over HTTPS with zero secrets in repo.
- **Risks:** Misconfigured CORS/CSP origins or missing secret injection causing startup failure.
- **Approval Required:** Explicit approval before provisioning or purchasing hosting resources.

---

## Milestone 4 (Phase 4D): Monitoring, Alerting & Operational Runbooks
- **Objective:** Establish real-time visibility into application health, errors, DB performance, and disk/storage usage.
- **Scope:** Ship structured JSON logs to log aggregation, add `/readyz` DB/storage check, configure 5xx/latency/DB-pool/uptime alerts, and finalize incident response & maintenance runbooks.
- **Prerequisites:** Phase 4C staging hosting live.
- **Deliverables:** Alert rules, dashboard metrics (RPS, latency, error rate, DB connections), production incident & rollback runbook.
- **Tests:** Synthetic alert-trigger drill (simulated 5xx spike / DB disconnect) on staging.
- **Acceptance Criteria:** Alerts fire within configured threshold; logs exclude PII, passwords, and JWTs.
- **Risks:** Alert fatigue or missing `requestId` correlation across proxy and app logs.
- **Approval Required:** Explicit approval of monitoring/alerting channels and on-call contacts.

---

## Milestone 5 (Phase 4E): Security Review & Dependency Audit
- **Objective:** Validate production security posture and dependency hygiene prior to load testing and launch.
- **Scope:** Run `npm audit --omit=dev`, resolve/mitigate high/critical CVEs, review rate-limiting persistence (Redis/Postgres if multi-instance), verify JWT secret rotation procedure, and perform focused security review of all new Phase 4A–4C infra.
- **Prerequisites:** Phases 4A–4D complete.
- **Deliverables:** Dependency audit report, rate-limiter scaling verification, JWT rotation runbook, security sign-off checklist.
- **Tests:** Automated security suites (`hardening`, `phase1a`–`1c`, `phase3c`) + dependency scan gate.
- **Acceptance Criteria:** Zero unresolved Critical/High dependency vulnerabilities; all security gates green.
- **Risks:** Major-version dependency upgrades introducing breaking changes.
- **Approval Required:** Explicit approval for any dependency upgrades or security-control changes.

---

## Milestone 6 (Phase 4F): Capacity & Load Testing (100–1,000 Concurrent Users)
- **Objective:** Measure and validate actual concurrency capacity before school-wide launch.
- **Scope:** Provision isolated load-test environment mirroring production; execute stepped load tests (`100`, `200`, `500`, `1,000` concurrent users) across login, exam start bursts, autosave, submission, and parent review; tune DB pool and indexes as needed.
- **Prerequisites:** Phases 4A–4E complete.
- **Deliverables:** Load-test scripts, measured p50/p95/p99 latency, RPS, error-rate, DB/CPU/memory report, and certified max concurrency ceiling.
- **Tests:** Stepped load runs with post-run data integrity verification (zero duplicate submissions, zero lost autosaves, exact score parity).
- **Acceptance Criteria:** Meets target SLAs (`< 0.5%` error rate, `0` submission `5xx`/corruption, `p95 < 500ms`) at the target school concurrency tier.
- **Risks:** Connection pool exhaustion or lock contention during simultaneous exam submit bursts.
- **Approval Required:** Explicit approval of load-test tooling and target concurrency tier.

---

## Milestone 7 (Phase 4G): Final School UAT on Production-Like Staging
- **Objective:** Conduct final end-to-end acceptance testing with school stakeholders on the PostgreSQL + Object Storage staging environment.
- **Scope:** Execute `docs/UAT-PLAN.md` across all 4 portals on HTTPS staging with synthetic data, verify backup/restore and monitoring alerts, and obtain written stakeholder sign-off.
- **Prerequisites:** Phases 4A–4F complete.
- **Deliverables:** Signed UAT sign-off report (`docs/UAT-RESULTS.md` updated for PostgreSQL staging).
- **Tests:** Full manual + browser UAT pass across Superadmin, Teacher, Student, and Parent workflows.
- **Acceptance Criteria:** Zero Critical/High/Medium open defects; formal client acceptance sign-off.
- **Risks:** Stakeholder workflow adjustments discovered late.
- **Approval Required:** Written school/client UAT sign-off.

---

## Milestone 8 (Phase 4H): Controlled Production Release & Post-Launch Verification
- **Objective:** Cut over safely to production with verified health, backups, and rollback readiness.
- **Scope:** Final pre-cutover backup, apply production migrations, deploy release tag, verify `/healthz` + `/api/health` + smoke logins, monitor initial live window, and keep rollback window ready.
- **Prerequisites:** Milestone 7 sign-off + explicit go-live authorization.
- **Deliverables:** Production release tag, cutover checklist log, post-launch 24h stability summary.
- **Tests:** Post-deployment health probes and read-only smoke verification.
- **Acceptance Criteria:** All health checks green, backups active, zero critical errors in initial live window.
- **Risks:** DNS/TLS propagation delays or unexpected live traffic spikes.
- **Approval Required:** Explicit final go-live sign-off from project owner.
