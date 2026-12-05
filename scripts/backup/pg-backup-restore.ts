import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PoolLike } from '../../server/postgres/pool.ts';

const execFileAsync = promisify(execFile);

const PROTECTED_DATABASES = new Set([
  'postgres',
  'template0',
  'template1',
  'nexus_ranaji_dev',
  'nexus_dev',
  'nexus_production',
  'production',
]);

export interface BackupResult {
  ok: boolean;
  backupPath: string;
  sizeBytes: number;
  sha256: string;
  tocEntriesCount: number;
  tablesCount: number;
  databaseName: string;
  createdAt: string;
  warnings: string[];
}

export interface ArchiveVerificationResult {
  ok: boolean;
  backupPath: string;
  sizeBytes: number;
  sha256: string;
  tocEntriesCount: number;
  tablesCount: number;
  dataEntriesCount: number;
  constraintsCount: number;
}

export interface RestoreResult {
  ok: boolean;
  backupPath: string;
  targetDatabase: string;
  restoredAt: string;
  warnings: string[];
}

export interface ConsistencyComparisonResult {
  ok: boolean;
  tableInventoryMatch: boolean;
  rowCountsMatch: boolean;
  pkCountMatch: boolean;
  fkCountMatch: boolean;
  indexCountMatch: boolean;
  migrationMatch: boolean;
  tableCounts: Array<{ table: string; sourceCount: number; recoveryCount: number; match: boolean }>;
  sourcePkCount: number;
  recoveryPkCount: number;
  sourceFkCount: number;
  recoveryFkCount: number;
  sourceIndexCount: number;
  recoveryIndexCount: number;
  sourceMigrations: string[];
  recoveryMigrations: string[];
  mismatches: string[];
}

export function sanitizeSecrets(text: string): string {
  return String(text || '')
    .replace(/(postgres(?:ql)?:\/\/[^:\s]+:)([^@\s]+)(@)/gi, '$1***REDACTED***$3')
    .replace(/(PGPASSWORD=)([^\s;]+)/gi, '$1***REDACTED***');
}

export function assertIsolatedTargetDatabase(targetDatabase: string, sourceDatabase?: string): void {
  const clean = (targetDatabase || '').trim();
  const lower = clean.toLowerCase();
  if (!clean || !/^[a-zA-Z0-9_]+$/.test(clean)) {
    throw new Error(`Invalid target database name "${clean}".`);
  }
  if (PROTECTED_DATABASES.has(lower) || lower.includes('prod')) {
    throw new Error(`Refusing protected or production-like target database "${clean}".`);
  }
  if (sourceDatabase && lower === sourceDatabase.trim().toLowerCase()) {
    throw new Error(`Refusing to restore into the source database "${clean}".`);
  }
}

export function resolvePgToolPath(toolName: 'pg_dump' | 'pg_restore' | 'psql'): string {
  const exe = process.platform === 'win32' ? `${toolName}.exe` : toolName;
  if (process.platform === 'win32') {
    const pgRoot = 'C:\\Program Files\\PostgreSQL';
    if (fs.existsSync(pgRoot)) {
      const versions = fs
        .readdirSync(pgRoot)
        .filter((d) => /^\d+$/.test(d))
        .sort((a, b) => Number(b) - Number(a));
      for (const v of versions) {
        const candidate = path.join(pgRoot, v, 'bin', exe);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return exe;
}

function parsePgConnection(connectionString: string): {
  host: string;
  port: string;
  user: string;
  password?: string;
  database: string;
} {
  const url = new URL(connectionString);
  const database = url.pathname.replace(/^\/+/, '');
  if (!database) throw new Error('Connection string must include a database name.');
  return {
    host: url.hostname || 'localhost',
    port: url.port || '5432',
    user: decodeURIComponent(url.username || 'postgres'),
    password: url.password ? decodeURIComponent(url.password) : undefined,
    database,
  };
}

function computeFileSha256(filePath: string): string {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex').toUpperCase();
}

export async function verifyPgBackupArchive(
  backupPath: string,
  expectedSha256?: string
): Promise<ArchiveVerificationResult> {
  if (!backupPath || !fs.existsSync(backupPath)) {
    throw new Error(`Backup archive does not exist: ${backupPath}`);
  }
  const stat = fs.statSync(backupPath);
  if (stat.size <= 0) {
    throw new Error(`Backup archive is empty (0 bytes): ${backupPath}`);
  }
  const sha256 = computeFileSha256(backupPath);
  if (expectedSha256 && sha256 !== expectedSha256.toUpperCase()) {
    throw new Error(`Backup SHA-256 mismatch: expected ${expectedSha256.toUpperCase()}, got ${sha256}.`);
  }

  const pgRestore = resolvePgToolPath('pg_restore');
  let stdout = '';
  try {
    const res = await execFileAsync(pgRestore, ['--list', backupPath], {
      maxBuffer: 10 * 1024 * 1024,
    });
    stdout = res.stdout || '';
  } catch (err: any) {
    throw new Error(`Invalid PostgreSQL backup archive (${backupPath}): ${sanitizeSecrets(err?.message || String(err))}`);
  }

  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith(';'));

  const tablesCount = lines.filter((l) => /\bTABLE\b/i.test(l) && !/\bTABLE DATA\b/i.test(l)).length;
  const dataEntriesCount = lines.filter((l) => /\bTABLE DATA\b/i.test(l)).length;
  const constraintsCount = lines.filter((l) => /\bCONSTRAINT\b/i.test(l)).length;

  if (lines.length === 0 || tablesCount === 0 || dataEntriesCount === 0) {
    throw new Error(`Backup archive "${backupPath}" is incomplete (tables=${tablesCount}, data=${dataEntriesCount}).`);
  }

  return {
    ok: true,
    backupPath,
    sizeBytes: stat.size,
    sha256,
    tocEntriesCount: lines.length,
    tablesCount,
    dataEntriesCount,
    constraintsCount,
  };
}

export async function createPgBackup(options: {
  connectionString: string;
  outputDir: string;
  prefix?: string;
}): Promise<BackupResult> {
  const conn = parsePgConnection(options.connectionString);
  fs.mkdirSync(options.outputDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const entropy = crypto.randomBytes(3).toString('hex');
  const fileName = `${options.prefix || conn.database}-${stamp}-${entropy}.dump`;
  const backupPath = path.join(options.outputDir, fileName);

  const pgDump = resolvePgToolPath('pg_dump');
  const env = { ...process.env };
  if (conn.password) env.PGPASSWORD = conn.password;

  let stderr = '';
  try {
    const res = await execFileAsync(
      pgDump,
      [
        '--format=custom',
        '--no-owner',
        '--no-privileges',
        '-h',
        conn.host,
        '-p',
        conn.port,
        '-U',
        conn.user,
        '-d',
        conn.database,
        '-f',
        backupPath,
      ],
      { env, maxBuffer: 10 * 1024 * 1024 }
    );
    stderr = res.stderr || '';
  } catch (err: any) {
    if (fs.existsSync(backupPath)) {
      try { fs.unlinkSync(backupPath); } catch { /* ignore */ }
    }
    throw new Error(`pg_dump failed: ${sanitizeSecrets(err?.stderr || err?.message || String(err))}`);
  }

  const verified = await verifyPgBackupArchive(backupPath);
  const warnings = stderr
    .split(/\r?\n/)
    .map((l) => sanitizeSecrets(l.trim()))
    .filter(Boolean);

  return {
    ok: true,
    backupPath,
    sizeBytes: verified.sizeBytes,
    sha256: verified.sha256,
    tocEntriesCount: verified.tocEntriesCount,
    tablesCount: verified.tablesCount,
    databaseName: conn.database,
    createdAt: new Date().toISOString(),
    warnings,
  };
}

export async function restorePgBackup(options: {
  backupPath: string;
  targetConnectionString: string;
  sourceDatabase?: string;
  expectedSha256?: string;
}): Promise<RestoreResult> {
  const conn = parsePgConnection(options.targetConnectionString);
  assertIsolatedTargetDatabase(conn.database, options.sourceDatabase);
  await verifyPgBackupArchive(options.backupPath, options.expectedSha256);

  const pgRestore = resolvePgToolPath('pg_restore');
  const env = { ...process.env };
  if (conn.password) env.PGPASSWORD = conn.password;

  let stderr = '';
  try {
    const res = await execFileAsync(
      pgRestore,
      [
        '--no-owner',
        '--no-privileges',
        '--exit-on-error',
        '-h',
        conn.host,
        '-p',
        conn.port,
        '-U',
        conn.user,
        '-d',
        conn.database,
        options.backupPath,
      ],
      { env, maxBuffer: 10 * 1024 * 1024 }
    );
    stderr = res.stderr || '';
  } catch (err: any) {
    throw new Error(`pg_restore failed: ${sanitizeSecrets(err?.stderr || err?.message || String(err))}`);
  }

  const warnings = stderr
    .split(/\r?\n/)
    .map((l) => sanitizeSecrets(l.trim()))
    .filter(Boolean);

  return {
    ok: true,
    backupPath: options.backupPath,
    targetDatabase: conn.database,
    restoredAt: new Date().toISOString(),
    warnings,
  };
}

export async function compareDatabaseConsistency(
  sourcePool: PoolLike,
  recoveryPool: PoolLike
): Promise<ConsistencyComparisonResult> {
  const tblQuery = `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`;
  const [srcTblRes, recTblRes] = await Promise.all([
    sourcePool.query(tblQuery),
    recoveryPool.query(tblQuery),
  ]);
  const srcTables = srcTblRes.rows.map((r: any) => String(r.tablename));
  const recTables = recTblRes.rows.map((r: any) => String(r.tablename));
  const tableInventoryMatch = JSON.stringify(srcTables) === JSON.stringify(recTables);

  const tableCounts: Array<{ table: string; sourceCount: number; recoveryCount: number; match: boolean }> = [];
  const mismatches: string[] = [];
  if (!tableInventoryMatch) {
    mismatches.push(`Table inventory mismatch: source=${srcTables.length}, recovery=${recTables.length}`);
  }

  for (const tbl of srcTables) {
    if (!recTables.includes(tbl)) {
      tableCounts.push({ table: tbl, sourceCount: -1, recoveryCount: 0, match: false });
      continue;
    }
    const [sRes, rRes] = await Promise.all([
      sourcePool.query(`SELECT COUNT(*)::int AS cnt FROM "${tbl}"`),
      recoveryPool.query(`SELECT COUNT(*)::int AS cnt FROM "${tbl}"`),
    ]);
    const sourceCount = Number(sRes.rows[0]?.cnt ?? 0);
    const recoveryCount = Number(rRes.rows[0]?.cnt ?? 0);
    const match = sourceCount === recoveryCount;
    if (!match) {
      mismatches.push(`Row count mismatch on ${tbl}: source=${sourceCount}, recovery=${recoveryCount}`);
    }
    tableCounts.push({ table: tbl, sourceCount, recoveryCount, match });
  }

  const rowCountsMatch = tableCounts.every((t) => t.match);

  const constraintCountSql = (type: 'PRIMARY KEY' | 'FOREIGN KEY') =>
    `SELECT COUNT(*)::int AS cnt FROM information_schema.table_constraints WHERE constraint_schema = 'public' AND constraint_type = '${type}'`;
  const indexCountSql = `SELECT COUNT(*)::int AS cnt FROM pg_indexes WHERE schemaname = 'public'`;
  const migSql = `SELECT version FROM schema_migrations ORDER BY version ASC`;

  const [sPk, rPk, sFk, rFk, sIdx, rIdx, sMig, rMig] = await Promise.all([
    sourcePool.query(constraintCountSql('PRIMARY KEY')),
    recoveryPool.query(constraintCountSql('PRIMARY KEY')),
    sourcePool.query(constraintCountSql('FOREIGN KEY')),
    recoveryPool.query(constraintCountSql('FOREIGN KEY')),
    sourcePool.query(indexCountSql),
    recoveryPool.query(indexCountSql),
    sourcePool.query(migSql),
    recoveryPool.query(migSql),
  ]);

  const sourcePkCount = Number(sPk.rows[0]?.cnt ?? 0);
  const recoveryPkCount = Number(rPk.rows[0]?.cnt ?? 0);
  const sourceFkCount = Number(sFk.rows[0]?.cnt ?? 0);
  const recoveryFkCount = Number(rFk.rows[0]?.cnt ?? 0);
  const sourceIndexCount = Number(sIdx.rows[0]?.cnt ?? 0);
  const recoveryIndexCount = Number(rIdx.rows[0]?.cnt ?? 0);
  const sourceMigrations = sMig.rows.map((r: any) => String(r.version));
  const recoveryMigrations = rMig.rows.map((r: any) => String(r.version));

  const pkCountMatch = sourcePkCount === recoveryPkCount;
  const fkCountMatch = sourceFkCount === recoveryFkCount;
  const indexCountMatch = sourceIndexCount === recoveryIndexCount;
  const migrationMatch = JSON.stringify(sourceMigrations) === JSON.stringify(recoveryMigrations);

  if (!pkCountMatch) mismatches.push(`PK count mismatch: source=${sourcePkCount}, recovery=${recoveryPkCount}`);
  if (!fkCountMatch) mismatches.push(`FK count mismatch: source=${sourceFkCount}, recovery=${recoveryFkCount}`);
  if (!indexCountMatch) mismatches.push(`Index count mismatch: source=${sourceIndexCount}, recovery=${recoveryIndexCount}`);
  if (!migrationMatch) mismatches.push(`Migration version mismatch`);

  return {
    ok: tableInventoryMatch && rowCountsMatch && pkCountMatch && fkCountMatch && indexCountMatch && migrationMatch,
    tableInventoryMatch,
    rowCountsMatch,
    pkCountMatch,
    fkCountMatch,
    indexCountMatch,
    migrationMatch,
    tableCounts,
    sourcePkCount,
    recoveryPkCount,
    sourceFkCount,
    recoveryFkCount,
    sourceIndexCount,
    recoveryIndexCount,
    sourceMigrations,
    recoveryMigrations,
    mismatches,
  };
}
