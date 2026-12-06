import fs from 'node:fs';
import path from 'node:path';
import { verifyPgBackupArchive } from './backup/pg-backup-restore.ts';

export interface OpsHealthCheckResult {
  targetUrl: string;
  checkedAt: string;
  livezStatus: number | null;
  readyzStatus: number | null;
  readyzBody: any;
  opsMetricsStatus: number | null;
  poolWaitingCount: number | null;
  alerts: Array<{ code: string; severity: string; message: string }>;
  ok: boolean;
  warnings: string[];
}

export async function checkOpsHealth(
  targetUrl: string,
  adminToken?: string
): Promise<OpsHealthCheckResult> {
  const warnings: string[] = [];
  let livezStatus: number | null = null;
  let readyzStatus: number | null = null;
  let readyzBody: any = null;
  let opsMetricsStatus: number | null = null;
  let poolWaitingCount: number | null = null;
  let alerts: Array<{ code: string; severity: string; message: string }> = [];

  try {
    const liveRes = await fetch(`${targetUrl}/livez`);
    livezStatus = liveRes.status;
  } catch (err: any) {
    warnings.push(`Failed to reach /livez: ${err?.message || err}`);
  }

  try {
    const readyRes = await fetch(`${targetUrl}/readyz`);
    readyzStatus = readyRes.status;
    readyzBody = await readyRes.json().catch(() => null);
  } catch (err: any) {
    warnings.push(`Failed to reach /readyz: ${err?.message || err}`);
  }

  if (adminToken) {
    try {
      const opsRes = await fetch(`${targetUrl}/api/admin/ops/metrics`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      opsMetricsStatus = opsRes.status;
      if (opsRes.ok) {
        const opsBody = await opsRes.json().catch(() => null);
        poolWaitingCount = opsBody?.storage?.pool?.waitingCount ?? null;
        if (typeof poolWaitingCount === 'number' && poolWaitingCount > 0) {
          warnings.push(`PostgreSQL pool waitingCount is ${poolWaitingCount} (> 0).`);
        }
        if (Array.isArray(opsBody?.alerts)) {
          alerts = opsBody.alerts;
          for (const al of alerts) {
            warnings.push(`[${al.severity}] ${al.code}: ${al.message}`);
          }
        }
      }
    } catch (err: any) {
      warnings.push(`Failed to reach /api/admin/ops/metrics: ${err?.message || err}`);
    }
  }

  const hasSev1 = alerts.some((a) => a.severity === 'SEV-1');
  const ok = livezStatus === 200 && readyzStatus === 200 && !hasSev1 && (adminToken ? opsMetricsStatus === 200 : true);
  return {
    targetUrl,
    checkedAt: new Date().toISOString(),
    livezStatus,
    readyzStatus,
    readyzBody,
    opsMetricsStatus,
    poolWaitingCount,
    alerts,
    ok,
    warnings,
  };
}

export function buildPhase7DryRunChecklist(targetUrl: string) {
  return {
    mode: 'DRY_RUN (No live check or backup mutation executed)',
    targetUrl,
    monitoringChecks: [
      'GET /livez === 200',
      'GET /readyz === 200 (storageMode=postgres, initialized=true)',
      'GET /api/admin/ops/metrics (pool.waitingCount === 0, status5xx tracked)',
    ],
    backupVerificationChecks: [
      'pg_dump --format=custom --no-owner --no-privileges (never embed password in CLI)',
      'Archive sizeBytes > 0 and SHA-256 recorded',
      'pg_restore --list TOC check exits 0 with TABLE, TABLE DATA, CONSTRAINT entries',
      'Isolated recovery restore verification via scripts/backup/pg-backup-restore.ts',
    ],
    runbooks: [
      'POSTGRESQL-BACKUP-RESTORE-RUNBOOK.md',
      'PRODUCTION-INCIDENT-RESPONSE-RUNBOOK.md',
    ],
  };
}

export interface SanitizedBackupStatus {
  ok: boolean;
  status: 'ok' | 'failed';
  lastBackupAt: string;
  sizeBytes: number | null;
  sha256: string | null;
}

export function recordBackupStatus(
  statusInput: SanitizedBackupStatus,
  statusFilePath = path.resolve(process.cwd(), 'backups', 'last-backup-status.json')
): void {
  fs.mkdirSync(path.dirname(statusFilePath), { recursive: true });
  const sanitized: SanitizedBackupStatus = {
    ok: Boolean(statusInput.ok),
    status: statusInput.ok ? 'ok' : 'failed',
    lastBackupAt: statusInput.lastBackupAt,
    sizeBytes: typeof statusInput.sizeBytes === 'number' ? statusInput.sizeBytes : null,
    sha256: typeof statusInput.sha256 === 'string' ? statusInput.sha256 : null,
  };
  fs.writeFileSync(statusFilePath, JSON.stringify(sanitized, null, 2), 'utf-8');
}

async function main() {
  const args = process.argv.slice(2);
  const execute = args.includes('--execute');
  const recordStatus = args.includes('--record-status');
  const targetIdx = args.indexOf('--target');
  const targetUrl = targetIdx >= 0 && args[targetIdx + 1] ? args[targetIdx + 1] : 'http://127.0.0.1:3000';
  const backupIdx = args.indexOf('--backup');
  const backupPath = backupIdx >= 0 && args[backupIdx + 1] ? path.resolve(args[backupIdx + 1]) : '';

  if (!execute && !backupPath) {
    console.log(JSON.stringify(buildPhase7DryRunChecklist(targetUrl), null, 2));
    return;
  }

  const report: Record<string, any> = {};
  if (execute) {
    report.opsHealth = await checkOpsHealth(targetUrl, process.env.NEXUS_ADMIN_TOKEN);
  }
  if (backupPath) {
    if (!fs.existsSync(backupPath)) {
      if (recordStatus) {
        recordBackupStatus({
          ok: false,
          status: 'failed',
          lastBackupAt: new Date().toISOString(),
          sizeBytes: null,
          sha256: null,
        });
      }
      console.error(`Backup file not found: ${backupPath}`);
      process.exit(1);
    }
    const ver = await verifyPgBackupArchive(backupPath);
    report.backupVerification = ver;
    if (recordStatus) {
      recordBackupStatus({
        ok: Boolean(ver.ok),
        status: ver.ok ? 'ok' : 'failed',
        lastBackupAt: new Date().toISOString(),
        sizeBytes: typeof ver.sizeBytes === 'number' ? ver.sizeBytes : null,
        sha256: typeof ver.sha256 === 'string' ? ver.sha256 : null,
      });
    }
  }

  console.log(JSON.stringify(report, null, 2));
  const healthOk = report.opsHealth ? report.opsHealth.ok : true;
  const backupOk = report.backupVerification ? report.backupVerification.ok : true;
  if (!healthOk || !backupOk) process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('phase7-ops-check.ts')) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
