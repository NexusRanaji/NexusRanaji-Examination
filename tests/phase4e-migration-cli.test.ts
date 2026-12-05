import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertSafeStagingMigrationTarget,
  loadPostgresMigrations,
  runPostgresMigrations,
} from '../scripts/migrate-postgres.ts';
import { computeSqlChecksum } from '../server/postgres/migrations.ts';
import { PoolLike } from '../server/postgres/pool.ts';

function createMockMigrationPool(options: { failOnSql?: boolean } = {}) {
  const executedQueries: Array<{ sql: string; params?: any[] }> = [];
  const appliedRows: Array<{ version: string; name: string; checksum: string; applied_at: string }> = [];
  let endCalls = 0;

  const client: any = {
    async query(sql: string, params?: any[]) {
      executedQueries.push({ sql, params });
      if (sql.startsWith('SELECT version, name, checksum')) {
        return { rows: [...appliedRows] };
      }
      if (sql.startsWith('INSERT INTO schema_migrations')) {
        appliedRows.push({
          version: params?.[0],
          name: params?.[1],
          checksum: params?.[2],
          applied_at: new Date().toISOString(),
        });
        return { rows: [] };
      }
      if (options.failOnSql && sql.includes('CREATE TABLE')) {
        throw new Error('Simulated SQL failure against postgresql://admin:SuperSecret99@db:5432/staging_db');
      }
      return { rows: [] };
    },
    release() {},
  };

  const pool: PoolLike = {
    async connect() {
      return client;
    },
    async query(sql: string, params?: any[]) {
      executedQueries.push({ sql, params });
      return { rows: [{ '?column?': 1 }] } as any;
    },
    async end() {
      endCalls += 1;
    },
    on() {
      return this;
    },
  };

  return {
    pool,
    executedQueries,
    appliedRows,
    getEndCalls: () => endCalls,
  };
}

describe('Phase 4 Stage 4E: Dedicated PostgreSQL Migration CLI', () => {
  test('Discovers migrations/postgres/*.sql in deterministic order', () => {
    const migrations = loadPostgresMigrations();
    assert.ok(migrations.length >= 1);
    assert.equal(migrations[0].version, '001');
    assert.equal(migrations[0].name, '001_initial_schema');
    assert.ok(migrations[0].sql.includes('CREATE TABLE academic_years'));
    assert.equal(migrations[0].checksum, computeSqlChecksum(migrations[0].sql));
  });

  test('Rejects missing/invalid DATABASE_URL and forbidden/unconfirmed targets', () => {
    assert.throws(
      () => assertSafeStagingMigrationTarget({}, ['--confirm-staging', '--target-db=railway']),
      /DATABASE_URL is required/i
    );
    assert.throws(
      () =>
        assertSafeStagingMigrationTarget(
          { DATABASE_URL: 'postgresql://user:pass@localhost:5432/postgres', PG_SSL: 'false' },
          ['--confirm-staging', '--target-db=postgres']
        ),
      /forbidden/i
    );
    assert.throws(
      () =>
        assertSafeStagingMigrationTarget(
          { DATABASE_URL: 'postgresql://user:pass@localhost:5432/nexus_ranaji_dev', PG_SSL: 'false' },
          ['--confirm-staging', '--target-db=nexus_ranaji_dev']
        ),
      /forbidden/i
    );
    assert.throws(
      () =>
        assertSafeStagingMigrationTarget(
          { DATABASE_URL: 'postgresql://user:pass@localhost:5432/nexus_production', PG_SSL: 'false' },
          ['--confirm-staging', '--target-db=nexus_production']
        ),
      /forbidden/i
    );
    assert.throws(
      () =>
        assertSafeStagingMigrationTarget(
          { DATABASE_URL: 'postgresql://user:pass@localhost:5432/railway', PG_SSL: 'false' },
          []
        ),
      /Staging confirmation required/i
    );
    assert.throws(
      () =>
        assertSafeStagingMigrationTarget(
          { DATABASE_URL: 'postgresql://user:pass@localhost:5432/railway', PG_SSL: 'false' },
          ['--confirm-staging', '--target-db=other_db']
        ),
      /Target database mismatch/i
    );
  });

  test('Applies pending migrations via MigrationTracker, skips already-applied, and closes pool', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-mig-cli-'));
    try {
      fs.writeFileSync(path.join(tempDir, '002_second.sql'), 'CREATE TABLE t2 (id TEXT PRIMARY KEY);', 'utf8');
      fs.writeFileSync(path.join(tempDir, '001_first.sql'), 'CREATE TABLE t1 (id TEXT PRIMARY KEY);', 'utf8');

      const mock = createMockMigrationPool();
      const logs: string[] = [];
      const env = {
        DATABASE_URL: 'postgresql://postgres:TopSecret123@postgres.railway.internal:5432/railway',
        PG_SSL: 'false',
      };
      const args = ['--confirm-staging', '--target-db=railway'];

      const firstRun = await runPostgresMigrations({
        env,
        args,
        migrationsDir: tempDir,
        poolFactory: () => mock.pool,
        log: (l) => logs.push(l),
      });

      assert.deepEqual(firstRun.discovered, ['001_first', '002_second']);
      assert.deepEqual(firstRun.appliedNow, ['001', '002']);
      assert.deepEqual(firstRun.skipped, []);
      assert.equal(mock.getEndCalls(), 1);
      assert.ok(mock.executedQueries.some((q) => q.sql.includes('pg_advisory_xact_lock')));
      assert.ok(!logs.join('\n').includes('TopSecret123'));

      // Second run skips already-applied migrations cleanly
      const secondRun = await runPostgresMigrations({
        env,
        args,
        migrationsDir: tempDir,
        poolFactory: () => mock.pool,
        log: (l) => logs.push(l),
      });
      assert.deepEqual(secondRun.appliedNow, []);
      assert.deepEqual(secondRun.skipped, ['001', '002']);
      assert.equal(mock.getEndCalls(), 2);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('Closes pool on failure and redacts secrets from thrown errors', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-mig-fail-'));
    try {
      fs.writeFileSync(path.join(tempDir, '001_first.sql'), 'CREATE TABLE t1 (id TEXT PRIMARY KEY);', 'utf8');
      const mock = createMockMigrationPool({ failOnSql: true });

      await assert.rejects(
        () =>
          runPostgresMigrations({
            env: {
              DATABASE_URL: 'postgresql://postgres:SecretPass99@postgres.railway.internal:5432/railway',
              PG_SSL: 'false',
            },
            args: ['--confirm-staging', '--target-db=railway'],
            migrationsDir: tempDir,
            poolFactory: () => mock.pool,
          }),
        (err: Error) => {
          assert.ok(!err.message.includes('SuperSecret99'));
          assert.ok(!err.message.includes('SecretPass99'));
          assert.ok(err.message.includes('***REDACTED***'));
          return true;
        }
      );

      assert.equal(mock.getEndCalls(), 1);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
