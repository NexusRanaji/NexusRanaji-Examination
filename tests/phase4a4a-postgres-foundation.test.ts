import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  validatePostgresConfig,
  PostgresPoolManager,
  PoolLike,
  withTransaction,
  mapPostgresError,
  isRetryableTransactionError,
  AppDatabaseError,
  computeSqlChecksum,
  planMigrations,
  MigrationTracker,
} from '../server/postgres/index.ts';

function createMockClient(queryHandler: (sql: string, params?: any[]) => Promise<any>) {
  const queries: Array<{ sql: string; params?: any[] }> = [];
  let released = false;
  const client: any = {
    queries,
    get released() {
      return released;
    },
    async query(sql: string, params?: any[]) {
      queries.push({ sql: sql.trim(), params });
      return queryHandler(sql.trim(), params);
    },
    release() {
      released = true;
    },
  };
  return client;
}

describe('Phase 4A-4A PostgreSQL Foundation Infrastructure Tests', () => {
  test('1. validatePostgresConfig validates URL, pool bounds, SSL, and rejects missing/invalid settings', () => {
    assert.equal(validatePostgresConfig({}).ok, false);
    assert.equal(validatePostgresConfig({ DATABASE_URL: '   ' }).ok, false);
    assert.equal(validatePostgresConfig({ DATABASE_URL: 'http://localhost:5432/db' }).ok, false);
    assert.equal(
      validatePostgresConfig({ DATABASE_URL: 'postgresql://postgres:[YOUR-PASSWORD]@localhost:5432/db' }).ok,
      false
    );
    assert.equal(validatePostgresConfig({ DATABASE_URL: 'postgresql://postgres:pw@localhost:5432/' }).ok, false);
    assert.equal(
      validatePostgresConfig({ DATABASE_URL: 'postgresql://postgres:pw@localhost:5432/dev', PG_POOL_MAX: '0' }).ok,
      false
    );
    assert.equal(
      validatePostgresConfig({
        DATABASE_URL: 'postgresql://postgres:pw@localhost:5432/dev',
        PG_CONNECTION_TIMEOUT_MS: '100',
      }).ok,
      false
    );

    const localValid = validatePostgresConfig({
      DATABASE_URL: 'postgres://devuser:devpass@localhost:5432/nexus_ranaji_dev',
      PG_POOL_MAX: '12',
    });
    assert.equal(localValid.ok, true);
    if (localValid.ok) {
      assert.equal(localValid.config.hostLabel, 'localhost:5432');
      assert.equal(localValid.config.max, 12);
      assert.equal(localValid.config.ssl, false);
      assert.ok(localValid.config.connectionString.startsWith('postgresql://'));
    }

    const remoteValid = validatePostgresConfig({
      DATABASE_URL: 'postgresql://appuser:secret@db.example.com:5432/nexus_prod',
    });
    assert.equal(remoteValid.ok, true);
    if (remoteValid.ok) {
      assert.deepEqual(remoteValid.config.ssl, { rejectUnauthorized: true });
    }
  });

  test('2. PostgresPoolManager initializes lazily, probes SELECT 1, reports health, and shuts down cleanly', async () => {
    let ended = false;
    let queryCount = 0;
    const mockPool: PoolLike = {
      async connect() {
        throw new Error('not needed');
      },
      async query() {
        queryCount++;
        return { rows: [{ '?column?': 1 }] } as any;
      },
      async end() {
        ended = true;
      },
      on() {
        return this;
      },
    };

    const manager = new PostgresPoolManager(() => mockPool);
    assert.equal(manager.isInitialized(), false);
    assert.equal((await manager.healthCheck()).ok, false);

    await manager.initialize({ DATABASE_URL: 'postgresql://u:p@localhost:5432/nexus_ranaji_dev' });
    assert.equal(manager.isInitialized(), true);
    assert.equal(queryCount, 1);

    const health = await manager.healthCheck();
    assert.equal(health.ok, true);
    assert.equal(health.host, 'localhost:5432');

    await manager.shutdown();
    assert.equal(ended, true);
    assert.equal(manager.isInitialized(), false);
    await manager.shutdown(); // idempotent
  });

  test('3. PostgresPoolManager cleans up pool if initial SELECT 1 fails', async () => {
    let ended = false;
    const failingPool: PoolLike = {
      async connect() {
        throw new Error('unused');
      },
      async query() {
        const err: any = new Error('connect ECONNREFUSED');
        err.code = 'ECONNREFUSED';
        throw err;
      },
      async end() {
        ended = true;
      },
      on() {
        return this;
      },
    };

    const manager = new PostgresPoolManager(() => failingPool);
    await assert.rejects(
      () => manager.initialize({ DATABASE_URL: 'postgresql://u:p@localhost:5432/nexus_ranaji_dev' }),
      (err: any) => err instanceof AppDatabaseError && err.httpStatus === 503
    );
    assert.equal(ended, true);
    assert.equal(manager.isInitialized(), false);
  });

  test('4. withTransaction commits on success, rolls back on failure, releases client, and preserves original error when rollback fails', async () => {
    // Success path
    const okClient = createMockClient(async () => ({ rows: [{ id: '1' }] }));
    const okPool: PoolLike = {
      connect: async () => okClient,
      query: async () => ({ rows: [] } as any),
      end: async () => {},
      on: () => {},
    };
    const res = await withTransaction(okPool, async (c) => {
      await c.query('INSERT INTO test VALUES ($1)', ['a']);
      return 'done';
    });
    assert.equal(res, 'done');
    assert.equal(okClient.released, true);
    assert.deepEqual(
      okClient.queries.map((q: any) => q.sql),
      ['BEGIN', 'INSERT INTO test VALUES ($1)', 'COMMIT']
    );

    // Failure + rollback failure preserves ORIGINAL error
    const failClient = createMockClient(async (sql) => {
      if (sql === 'ROLLBACK') throw new Error('Rollback socket closed');
      return { rows: [] };
    });
    const failPool: PoolLike = {
      connect: async () => failClient,
      query: async () => ({ rows: [] } as any),
      end: async () => {},
      on: () => {},
    };
    await assert.rejects(
      () =>
        withTransaction(failPool, async () => {
          throw new Error('ORIGINAL_BUSINESS_ERROR');
        }),
      (err: Error) => err.message === 'ORIGINAL_BUSINESS_ERROR'
    );
    assert.equal(failClient.released, true);
  });

  test('5. withTransaction retries ONLY opt-in 40001/40P01 before COMMIT, never non-retryable errors or uncertain commits', async () => {
    // Opt-in retry succeeds on 2nd attempt for 40001
    let attempt = 0;
    const retryPool: PoolLike = {
      connect: async () =>
        createMockClient(async (sql) => {
          if (sql === 'DO_WORK') {
            attempt++;
            if (attempt === 1) {
              const e: any = new Error('serialization failure');
              e.code = '40001';
              throw e;
            }
          }
          return { rows: [] };
        }),
      query: async () => ({ rows: [] } as any),
      end: async () => {},
      on: () => {},
    };
    const out = await withTransaction(
      retryPool,
      async (c) => {
        await c.query('DO_WORK');
        return 'ok-after-retry';
      },
      { retryOnSerializationFailure: true, maxRetries: 2 }
    );
    assert.equal(out, 'ok-after-retry');
    assert.equal(attempt, 2);

    // Never retries 23505 even if opt-in enabled
    let uniqueAttempts = 0;
    const uniquePool: PoolLike = {
      connect: async () =>
        createMockClient(async (sql) => {
          if (sql === 'DO_UNIQUE') {
            uniqueAttempts++;
            const e: any = new Error('duplicate key');
            e.code = '23505';
            throw e;
          }
          return { rows: [] };
        }),
      query: async () => ({ rows: [] } as any),
      end: async () => {},
      on: () => {},
    };
    await assert.rejects(
      () =>
        withTransaction(
          uniquePool,
          async (c) => c.query('DO_UNIQUE'),
          { retryOnSerializationFailure: true, maxRetries: 2 }
        ),
      (err: any) => err.code === '23505'
    );
    assert.equal(uniqueAttempts, 1);

    // Never retries if COMMIT itself throws 40001 (uncertain commit outcome)
    let commitAttempts = 0;
    const commitErrPool: PoolLike = {
      connect: async () =>
        createMockClient(async (sql) => {
          if (sql === 'COMMIT') {
            commitAttempts++;
            const e: any = new Error('serialization failure on commit');
            e.code = '40001';
            throw e;
          }
          return { rows: [] };
        }),
      query: async () => ({ rows: [] } as any),
      end: async () => {},
      on: () => {},
    };
    await assert.rejects(
      () =>
        withTransaction(
          commitErrPool,
          async () => 'committed?',
          { retryOnSerializationFailure: true, maxRetries: 2 }
        ),
      (err: any) => err.code === '40001'
    );
    assert.equal(commitAttempts, 1);
  });

  test('6. mapPostgresError maps SQLSTATE codes safely without leaking raw SQL or secrets', () => {
    const cases: Array<{ code: string; expectedStatus: number; expectedCode: string; retryable: boolean }> = [
      { code: '23505', expectedStatus: 409, expectedCode: 'DB_UNIQUE_VIOLATION', retryable: false },
      { code: '23503', expectedStatus: 400, expectedCode: 'DB_FOREIGN_KEY_VIOLATION', retryable: false },
      { code: '23514', expectedStatus: 400, expectedCode: 'DB_CHECK_VIOLATION', retryable: false },
      { code: '40001', expectedStatus: 409, expectedCode: 'DB_SERIALIZATION_CONFLICT', retryable: true },
      { code: '40P01', expectedStatus: 409, expectedCode: 'DB_DEADLOCK_DETECTED', retryable: true },
      { code: 'ECONNREFUSED', expectedStatus: 503, expectedCode: 'DB_CONNECTION_UNAVAILABLE', retryable: false },
    ];

    for (const c of cases) {
      const raw = Object.assign(new Error('SECRET_SQL_OR_PASSWORD_TEXT'), { code: c.code });
      const mapped = mapPostgresError(raw);
      assert.equal(mapped.httpStatus, c.expectedStatus);
      assert.equal(mapped.code, c.expectedCode);
      assert.equal(mapped.retryable, c.retryable);
      assert.equal(isRetryableTransactionError(raw), c.retryable);
      assert.equal(mapped.message.includes('SECRET_SQL_OR_PASSWORD_TEXT'), false);
      assert.equal(mapped.cause, raw);
    }
  });

  test('7. MigrationTracker detects checksum mismatch, refuses unsafe downgrade, and tracks new migrations atomically', async () => {
    const sql1 = 'CREATE TABLE t1 (id TEXT PRIMARY KEY);';
    const sum1 = computeSqlChecksum(sql1);

    // Checksum mismatch throws
    assert.throws(
      () =>
        planMigrations(
          [{ version: '001', name: 'init', sql: sql1 + ' -- edited' }],
          [{ version: '001', name: 'init', checksum: sum1, applied_at: '2026-12-04T00:00:00Z' }]
        ),
      /checksum mismatch/i
    );

    // Unsafe downgrade / missing applied version throws
    assert.throws(
      () =>
        planMigrations(
          [{ version: '001', name: 'init', sql: sql1 }],
          [
            { version: '001', name: 'init', checksum: sum1, applied_at: '2026-12-04T00:00:00Z' },
            { version: '002', name: 'extra', checksum: 'abc', applied_at: '2026-12-04T00:01:00Z' },
          ]
        ),
      /unsafe migration state/i
    );

    // Mock advisory-locked migration execution
    const mockClient = createMockClient(async (sql) => {
      if (sql.startsWith('SELECT version, name, checksum')) {
        return { rows: [{ version: '001', name: 'init', checksum: sum1, applied_at: '2026-12-04T00:00:00Z' }] };
      }
      return { rows: [] };
    });
    const mockPool: PoolLike = {
      connect: async () => mockClient,
      query: async () => ({ rows: [] } as any),
      end: async () => {},
      on: () => {},
    };

    const tracker = new MigrationTracker();
    const sql2 = 'CREATE TABLE t2 (id TEXT PRIMARY KEY);';
    const result = await tracker.applyPendingMigrations(mockPool, [
      { version: '001', name: 'init', sql: sql1 },
      { version: '002', name: 'second', sql: sql2 },
    ]);

    assert.deepEqual(result.skipped, ['001']);
    assert.deepEqual(result.appliedNow, ['002']);
    assert.ok(mockClient.queries.some((q: any) => q.sql.includes('pg_advisory_xact_lock')));
    assert.ok(mockClient.queries.some((q: any) => q.sql.includes('INSERT INTO schema_migrations')));
  });

  test('8. All 8 planned repository interfaces exist in server/postgres/repositories.ts', () => {
    const repoSrc = fs.readFileSync(path.resolve('server/postgres/repositories.ts'), 'utf8');
    const expectedInterfaces = [
      'AcademicStructureRepo',
      'UserAuthRepo',
      'QuestionBankRepo',
      'ExamRepo',
      'AttemptSubmissionRepo',
      'NotificationRepo',
      'CommunicationRepo',
      'StorageMetadataRepo',
    ];
    for (const iface of expectedInterfaces) {
      assert.ok(repoSrc.includes(`export interface ${iface}`), `Missing interface ${iface}`);
    }
  });
});
