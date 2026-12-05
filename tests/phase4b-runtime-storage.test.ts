import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  resolveStorageConfig,
  RuntimeStorageManager,
  JsonStorageAdapter,
} from '../server/storage/index.ts';
import { PoolLike } from '../server/postgres/index.ts';
import { startTestServer, getFreePort } from './helpers/harness.ts';

function createMockPgPool() {
  const committed: Array<{ id: string; name: string; level: number; archived: boolean }> = [];
  let endCalls = 0;
  let poolCreateCount = 0;

  const pool: PoolLike = {
    async query(sql: string) {
      if (sql.trim() === 'SELECT 1') return { rows: [{ '?column?': 1 }], rowCount: 1 } as any;
      return { rows: [], rowCount: 0 } as any;
    },
    async connect() {
      let working: typeof committed | null = null;
      return {
        async query(sql: string, params?: any[]) {
          const clean = sql.replace(/\s+/g, ' ').trim();
          if (clean.startsWith('BEGIN')) {
            working = structuredClone(committed);
            return { rows: [], rowCount: 0 } as any;
          }
          if (clean === 'COMMIT') {
            if (working) {
              committed.length = 0;
              committed.push(...working);
              working = null;
            }
            return { rows: [], rowCount: 0 } as any;
          }
          if (clean === 'ROLLBACK') {
            working = null;
            return { rows: [], rowCount: 0 } as any;
          }
          if (clean.startsWith('INSERT INTO classes')) {
            const target = working ?? committed;
            const row = { id: params![0], name: params![1], level: params![2], archived: Boolean(params![3]) };
            target.push(row);
            return { rows: [row], rowCount: 1 } as any;
          }
          return { rows: [], rowCount: 0 } as any;
        },
        release() {},
      } as any;
    },
    async end() {
      endCalls++;
    },
    on() {
      return this;
    },
  };

  return {
    factory: () => {
      poolCreateCount++;
      return pool;
    },
    getMetrics: () => ({ poolCreateCount, endCalls, committedCount: committed.length }),
  };
}

describe('Phase 4B: Runtime Storage Adapter Integration', () => {
  test('1. resolves storage mode deterministically and fails closed on invalid mode or postgres config', () => {
    const def = resolveStorageConfig({});
    assert.equal(def.ok, true);
    if (def.ok) assert.equal(def.mode, 'json');

    const explicitJson = resolveStorageConfig({ STORAGE_MODE: 'json' });
    assert.equal(explicitJson.ok, true);
    if (explicitJson.ok) assert.equal(explicitJson.mode, 'json');

    const badMode = resolveStorageConfig({ STORAGE_MODE: 'hybrid' });
    assert.equal(badMode.ok, false);

    const missingUrl = resolveStorageConfig({ STORAGE_MODE: 'postgres', DATABASE_URL: '' });
    assert.equal(missingUrl.ok, false);

    const placeholderUrl = resolveStorageConfig({
      STORAGE_MODE: 'postgres',
      DATABASE_URL: 'postgresql://user:[YOUR-PASSWORD]@localhost:5432/db',
    });
    assert.equal(placeholderUrl.ok, false);

    const validPg = resolveStorageConfig({
      STORAGE_MODE: 'postgres',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/test_db',
    });
    assert.equal(validPg.ok, true);
    if (validPg.ok) assert.equal(validPg.mode, 'postgres');
  });

  test('2. JSON mode initializes, supports transactional rollback, prevents PG repo access, and shuts down', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-4b-json-'));
    const dbFile = path.join(tmpDir, 'state.json');
    let memState: Record<string, any> = { items: ['a'] };
    let persistCalls = 0;

    const mgr = new RuntimeStorageManager();
    const adapter = await mgr.initialize({
      env: { STORAGE_MODE: 'json' },
      stateFilePath: dbFile,
      jsonHooks: {
        getSnapshot: () => memState,
        restoreSnapshot: (snap) => {
          memState = snap;
        },
        persistToDisk: () => {
          persistCalls++;
          fs.writeFileSync(dbFile, JSON.stringify(memState), 'utf8');
        },
      },
    });

    assert.equal(adapter.mode, 'json');
    assert.ok(adapter instanceof JsonStorageAdapter);
    const health = await mgr.healthCheck();
    assert.equal(health.ok, true);
    assert.equal(health.mode, 'json');

    // Prevents accidental PostgreSQL repository usage in JSON mode
    assert.throws(() => adapter.repositories.exams, /unavailable in json storage mode/);

    // Transaction rollback restores in-memory JSON state
    await assert.rejects(
      () =>
        mgr.withTransaction(async () => {
          memState.items.push('should-rollback');
          throw new Error('ABORT_JSON_TX');
        }),
      /ABORT_JSON_TX/
    );
    assert.deepEqual(memState.items, ['a']);

    // Transaction commit persists to disk
    await mgr.withTransaction(async () => {
      memState.items.push('b');
    });
    assert.deepEqual(JSON.parse(fs.readFileSync(dbFile, 'utf8')).items, ['a', 'b']);

    await mgr.shutdown();
    assert.equal(persistCalls, 2);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('3. PostgreSQL mode initializes with one shared pool, commits/rolls back transactions, and closes pool on shutdown', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-4b-pg-'));
    const dbFile = path.join(tmpDir, 'never-created.json');
    const mock = createMockPgPool();

    const mgr = new RuntimeStorageManager();
    const adapter = await mgr.initialize({
      env: {
        STORAGE_MODE: 'postgres',
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/synthetic_db',
      },
      stateFilePath: dbFile,
      postgresPoolFactory: mock.factory,
    });

    assert.equal(adapter.mode, 'postgres');
    assert.equal(mock.getMetrics().poolCreateCount, 1);
    assert.equal(fs.existsSync(dbFile), false); // Zero JSON writes in postgres mode

    const health = await mgr.healthCheck();
    assert.equal(health.ok, true);
    assert.equal(health.mode, 'postgres');

    const repos = mgr.getRepositories();
    assert.ok(repos.academicStructure && repos.userAuth && repos.exams && repos.audits);

    // Transaction rollback
    await assert.rejects(
      () =>
        mgr.withTransaction(async (tx) => {
          await repos.academicStructure.createClass({ id: 'c-rb', name: 'RB', level: 1, archived: false }, tx);
          throw new Error('PG_TX_ABORT');
        }),
      /PG_TX_ABORT/
    );
    assert.equal(mock.getMetrics().committedCount, 0);

    // Transaction commit
    await mgr.withTransaction(async (tx) => {
      await repos.academicStructure.createClass({ id: 'c-ok', name: 'OK', level: 10, archived: false }, tx);
    });
    assert.equal(mock.getMetrics().committedCount, 1);

    await mgr.shutdown();
    assert.equal(mock.getMetrics().endCalls, 1);
    assert.equal((await mgr.healthCheck()).ok, false);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('4. server.ts fails startup clearly when STORAGE_MODE=postgres has invalid DATABASE_URL', async () => {
    const port = await getFreePort();
    const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PORT: String(port),
        STORAGE_MODE: 'postgres',
        DATABASE_URL: '',
        JWT_SECRET: 'nexus_super_test_jwt_secret_32_characters_minimum_len!',
        NODE_ENV: 'test',
        DISABLE_HMR: 'true',
      },
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stderr = '';
    child.stderr?.on('data', (d) => {
      stderr += d.toString();
    });

    const exitCode = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve(null);
      }, 10000);
      child.on('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    assert.equal(exitCode, 1, `Expected exit code 1, got ${exitCode}. stderr=${stderr}`);
    assert.match(stderr, /STORAGE_INITIALIZATION_FAILED/);
  });

  test('5. server.ts in JSON mode reports storageMode=json on /healthz and /api/database/status and preserves auth', async () => {
    const server = await startTestServer({ STORAGE_MODE: 'json' });
    try {
      const healthRes = await server.request('/healthz');
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.body.status, 'ok');
      assert.equal(healthRes.body.storageMode, 'json');

      const { token } = await server.login('admin', 'Admin@Nexus2026', 'superadmin');
      const statusRes = await server.request('/api/database/status', {
        headers: server.authHeaders(token),
      });
      assert.equal(statusRes.status, 200);
      assert.equal(statusRes.body.storageMode, 'json');
      assert.equal(statusRes.body.engine, 'local_json_adapter');
      assert.equal(statusRes.body.healthy, true);
    } finally {
      await server.stop();
    }
  });
});
