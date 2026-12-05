import crypto from 'node:crypto';
import pg from 'pg';
import { PoolLike } from './pool.ts';
import { withTransaction } from './transaction.ts';

export interface SqlMigration {
  version: string;
  name: string;
  sql: string;
  checksum?: string;
}

export interface AppliedMigrationRecord {
  version: string;
  name: string;
  checksum: string;
  applied_at: string;
}

export interface MigrationPlan {
  alreadyApplied: SqlMigration[];
  pending: SqlMigration[];
}

const MIGRATION_LOCK_ID = 94820173; // Fixed advisory lock key for schema_migrations coordination

export function computeSqlChecksum(sql: string): string {
  return crypto.createHash('sha256').update(sql.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

export function planMigrations(
  available: SqlMigration[],
  applied: AppliedMigrationRecord[]
): MigrationPlan {
  const sortedAvailable = [...available].sort((a, b) => a.version.localeCompare(b.version));
  const appliedMap = new Map(applied.map((r) => [r.version, r]));
  const availableSet = new Set(sortedAvailable.map((m) => m.version));

  // Refuse unsafe downgrade or missing applied migration files
  for (const rec of applied) {
    if (!availableSet.has(rec.version)) {
      throw new Error(`Unsafe migration state: applied version "${rec.version}" is missing from available migrations.`);
    }
  }

  const alreadyApplied: SqlMigration[] = [];
  const pending: SqlMigration[] = [];

  for (const mig of sortedAvailable) {
    const expectedChecksum = mig.checksum || computeSqlChecksum(mig.sql);
    const existing = appliedMap.get(mig.version);
    if (existing) {
      if (existing.checksum !== expectedChecksum) {
        throw new Error(
          `Migration checksum mismatch for version "${mig.version}" (${mig.name}). Refusing silent reapplication.`
        );
      }
      alreadyApplied.push({ ...mig, checksum: expectedChecksum });
    } else {
      pending.push({ ...mig, checksum: expectedChecksum });
    }
  }

  return { alreadyApplied, pending };
}

export class MigrationTracker {
  public async ensureTrackingTable(client: pg.PoolClient): Promise<void> {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version     TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        checksum    TEXT NOT NULL,
        applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  }

  public async getAppliedMigrations(client: pg.PoolClient): Promise<AppliedMigrationRecord[]> {
    await this.ensureTrackingTable(client);
    const res = await client.query<AppliedMigrationRecord>(
      'SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version ASC'
    );
    return res.rows;
  }

  /**
   * Executes pending migrations inside an advisory-locked transaction.
   * Refuses checksum mismatches and unsafe downgrades.
   */
  public async applyPendingMigrations(
    pool: PoolLike,
    available: SqlMigration[]
  ): Promise<{ appliedNow: string[]; skipped: string[] }> {
    return withTransaction(pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_ID]);
      const applied = await this.getAppliedMigrations(client);
      const plan = planMigrations(available, applied);

      const appliedNow: string[] = [];
      for (const mig of plan.pending) {
        const checksum = mig.checksum || computeSqlChecksum(mig.sql);
        await client.query(mig.sql);
        await client.query(
          'INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
          [mig.version, mig.name, checksum]
        );
        appliedNow.push(mig.version);
      }

      return {
        appliedNow,
        skipped: plan.alreadyApplied.map((m) => m.version),
      };
    });
  }
}
