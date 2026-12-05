import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeLogText } from '../server/ops/logger.ts';
import { validatePostgresConfig } from '../server/postgres/config.ts';
import { computeSqlChecksum, MigrationTracker, SqlMigration } from '../server/postgres/migrations.ts';
import { PoolFactory, PostgresPoolManager } from '../server/postgres/pool.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_MIGRATIONS_DIR = path.resolve(__dirname, '../migrations/postgres');
const FORBIDDEN_EXACT_DBS = new Set(['postgres', 'template0', 'template1', 'nexus_ranaji_dev']);
const FORBIDDEN_PATTERN = /(^|[_-])(prod|production|live|dev|development)([_-]|$)/i;

export interface RunPostgresMigrationsOptions {
  env?: Record<string, string | undefined>;
  args?: string[];
  migrationsDir?: string;
  poolFactory?: PoolFactory;
  log?: (line: string) => void;
}

export interface RunPostgresMigrationsResult {
  targetDatabase: string;
  hostLabel: string;
  discovered: string[];
  appliedNow: string[];
  skipped: string[];
}

/**
 * Discovers and loads SQL migrations from migrations/postgres/ in deterministic order.
 */
export function loadPostgresMigrations(migrationsDir = DEFAULT_MIGRATIONS_DIR): SqlMigration[] {
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`PostgreSQL migrations directory not found: ${migrationsDir}`);
  }

  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));

  if (files.length === 0) {
    throw new Error(`No .sql migration files found in: ${migrationsDir}`);
  }

  return files.map((file) => {
    const baseName = file.replace(/\.sql$/i, '');
    const versionMatch = baseName.match(/^(\d+)_/);
    const version = versionMatch ? versionMatch[1] : baseName;
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    return {
      version,
      name: baseName,
      sql,
      checksum: computeSqlChecksum(sql),
    };
  });
}

/**
 * Validates DATABASE_URL and enforces explicit staging target confirmation.
 * Fails closed on missing/invalid config, forbidden DB names, or missing confirmation.
 */
export function assertSafeStagingMigrationTarget(
  env: Record<string, string | undefined>,
  args: string[] = []
): { databaseName: string; hostLabel: string } {
  const validation = validatePostgresConfig(env);
  if (!validation.ok) {
    throw new Error(sanitizeLogText((validation as { ok: false; error: string }).error));
  }

  const parsed = new URL(validation.config.connectionString);
  const databaseName = parsed.pathname.replace(/^\//, '').trim();
  const normalizedDb = databaseName.toLowerCase();

  if (!databaseName || FORBIDDEN_EXACT_DBS.has(normalizedDb) || FORBIDDEN_PATTERN.test(normalizedDb)) {
    throw new Error(
      `Refusing migration: database "${databaseName}" is forbidden (production, development, and default databases are blocked).`
    );
  }

  const hasCliConfirm = args.includes('--confirm-staging');
  const argTargetDb = args.find((a) => a.startsWith('--target-db='))?.slice('--target-db='.length)?.trim();
  const envTargetDb = env.STAGING_MIGRATION_TARGET_DB?.trim();
  const confirmedTargetDb = argTargetDb || envTargetDb;

  if (!hasCliConfirm || !confirmedTargetDb) {
    throw new Error(
      'Staging confirmation required: pass --confirm-staging and --target-db=<database_name> (or STAGING_MIGRATION_TARGET_DB).'
    );
  }

  if (confirmedTargetDb !== databaseName) {
    throw new Error(
      `Target database mismatch: confirmed "${confirmedTargetDb}" does not match DATABASE_URL target "${databaseName}".`
    );
  }

  return {
    databaseName,
    hostLabel: validation.config.hostLabel,
  };
}

/**
 * Executes pending PostgreSQL migrations via PostgresPoolManager + MigrationTracker.
 */
export async function runPostgresMigrations(
  options: RunPostgresMigrationsOptions = {}
): Promise<RunPostgresMigrationsResult> {
  const env = options.env ?? process.env;
  const args = options.args ?? process.argv.slice(2);
  const log = options.log ?? ((line: string) => console.log(line));

  const target = assertSafeStagingMigrationTarget(env, args);
  const migrations = loadPostgresMigrations(options.migrationsDir);

  const poolManager = options.poolFactory
    ? new PostgresPoolManager(options.poolFactory)
    : new PostgresPoolManager();

  try {
    await poolManager.initialize(env);
    const tracker = new MigrationTracker();
    const result = await tracker.applyPendingMigrations(poolManager.getPool(), migrations);

    log(
      JSON.stringify({
        event: 'POSTGRES_MIGRATION_COMPLETE',
        host: target.hostLabel,
        database: target.databaseName,
        appliedNow: result.appliedNow,
        skipped: result.skipped,
      })
    );

    return {
      targetDatabase: target.databaseName,
      hostLabel: target.hostLabel,
      discovered: migrations.map((m) => m.name),
      appliedNow: result.appliedNow,
      skipped: result.skipped,
    };
  } catch (err: any) {
    throw new Error(sanitizeLogText(err?.message || String(err)));
  } finally {
    await poolManager.shutdown().catch(() => {});
  }
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectExecution) {
  runPostgresMigrations().catch((err) => {
    console.error(
      JSON.stringify({
        event: 'POSTGRES_MIGRATION_FAILED',
        error: sanitizeLogText(err?.message || String(err)),
      })
    );
    process.exit(1);
  });
}
