# POSTGRESQL BACKUP & RESTORE RUNBOOK

**System:** Nexus Ranaji English School Examination System  
**Target Engine:** PostgreSQL 17.x (`pg_dump`, `pg_restore`, `psql`)

---

## 1. Prerequisites & Required Utilities

- PostgreSQL client utilities matching server major version (`PostgreSQL 17.12` verified):
  - `pg_dump`
  - `pg_restore`
  - `psql`
- Read-only / backup-role network access to the target PostgreSQL instance.
- Dedicated, non-public backup directory with restricted filesystem permissions.

## 2. Credential Handling

- **Never** embed database passwords in CLI arguments (`-W` or `postgresql://user:pass@...`), scripts, logs, or reports.
- Supply credentials via environment variables (`PGPASSWORD` or `.pgpass` with strict file permissions) only at process execution time.
- Redact any connection strings before logging or reporting (`sanitizeSecrets`).

## 3. Safe Backup Procedure

Use PostgreSQL custom-format (`--format=custom`) via `createPgBackup` in `scripts/backup/pg-backup-restore.ts` or `pg_dump` directly:

```bash
pg_dump --format=custom --no-owner --no-privileges \
  -h <host> -p <port> -U <user> -d <database> \
  -f "<output_dir>/<database>-<timestamp>.dump"
```

- Always write to a unique timestamped filename so previous backups are never overwritten.
- Treat any non-zero exit code as a failed backup and remove partial/incomplete temporary files.

## 4. Backup Verification Procedure

A file existing on disk is **not** sufficient proof of a valid backup. Every backup must pass:

1. File existence and `sizeBytes > 0`.
2. SHA-256 checksum generation and comparison (`Get-FileHash` / `sha256sum`).
3. Archive TOC verification:

```bash
pg_restore --list "<backup_file.dump>"
```

Confirm that `TABLE`, `TABLE DATA`, and `CONSTRAINT` entries are present and `pg_restore --list` exits `0`.

## 5. Restore Procedure (Isolated Target First)

1. Confirm target database name is **not** production, **not** `nexus_ranaji_dev`, and **not** the source database unless executing an approved disaster-recovery cutover.
2. Create a fresh empty target database (never `DROP DATABASE` on an existing populated database without explicit executive sign-off):

```sql
CREATE DATABASE <recovery_database>;
```

3. Verify the backup checksum and TOC before restoring.
4. Restore with `--exit-on-error` so any schema/data failure aborts immediately:

```bash
pg_restore --no-owner --no-privileges --exit-on-error \
  -h <host> -p <port> -U <user> -d <recovery_database> "<backup_file.dump>"
```

## 6. Recovery Validation Checklist

- [ ] `pg_restore` exited `0` with zero fatal errors.
- [ ] Table inventory matches source (`pg_tables WHERE schemaname = 'public'`).
- [ ] Row counts match across all tables.
- [ ] Primary key (`26`), foreign key (`41`), and index (`58`) counts match.
- [ ] `schema_migrations` version matches (`001`).
- [ ] Sequence `last_value` matches (`pg_sequences`).
- [ ] Representative user, exam, submission, and ticket records query cleanly.
- [ ] Application health check (`/healthz` -> `storageMode: "postgres"`) and test login succeed against the restored database.

## 7. Failure Handling

- If `pg_dump` fails or produces a 0-byte/invalid archive: alert immediately, retain prior valid backups, and do not mark backup job successful.
- If `pg_restore` fails: inspect stderr (redacted), do not switch application traffic to the partial database, and provision a clean recovery target before retrying.

## 8. Backup Storage & Retention Recommendations

- Store backups off-host (encrypted object storage or separate backup volume) in addition to local staging.
- **Retention policy targets** *(recommendations requiring operational validation)*:
  - Daily automated backups retained for 14–30 days.
  - Pre-migration / pre-release snapshots retained for 90 days.
  - Never automate unverified destructive deletion of the last known good backup.
- **Recovery Time Objective (RTO) & Recovery Point Objective (RPO)**: Target thresholds must be established and measured under production data volumes during Phase 6/7 operational readiness; no SLA is claimed prior to production load validation.

## 9. Recovery Responsibilities & Production Warnings

- **Operators**: Only designated infrastructure administrators may run production restores.
- **Production Warning**: Never run `pg_restore --clean` or `DROP DATABASE` against a live production database while application servers have active connections. Always quiesce writes, take a pre-restore snapshot, and validate in an isolated recovery database first.
