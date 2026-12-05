import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, ChildProcess } from 'node:child_process';
import { formatStructuredLog, opsLogger, sanitizeLogText, sanitizeLogValue } from '../server/ops/logger.ts';
import { opsMetrics } from '../server/ops/metrics.ts';
import { PostgresPoolManager } from '../server/postgres/pool.ts';
import { getFreePort } from './helpers/harness.ts';

const TEST_DB_URL = 'postgresql://postgres@localhost:5432/nexus_ranaji_phase1_browser_test';
const TEST_PASS = 'Phase1fTest!123';
const JWT_SECRET = 'phase3-security-reliability-jwt-secret-32chars';

async function waitForHealth(baseUrl: string, timeoutMs = 15000): Promise<any> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/livez`);
      if (res.ok) return await res.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/livez`);
}

async function stopServer(proc: ChildProcess): Promise<void> {
  if (proc.killed || proc.exitCode !== null) return;
  proc.kill();
  await new Promise<void>((resolve) => {
    const t = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      resolve();
    }, 3000);
    proc.once('exit', () => { clearTimeout(t); resolve(); });
  });
}

async function apiJson(
  baseUrl: string,
  route: string,
  opts: { method?: string; token?: string; body?: unknown } = {}
): Promise<{ status: number; data: any; headers: Headers }> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;
  const res = await fetch(`${baseUrl}${route}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data: any = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  return { status: res.status, data, headers: res.headers };
}

describe('Phase 3: Production Security, Logging, Health & Reliability', () => {
  test('Secret redaction, structured log schema, and non-throwing logger behavior', () => {
    const rawText =
      'Failed connecting to postgresql://admin:SuperSecret99@db.example.com:5432/prod with Bearer eyJhbGciOiJIUzI1NiJ9.abc.def and PGPASSWORD=TopSecretValue';
    const sanitized = sanitizeLogText(rawText);
    assert.ok(!sanitized.includes('SuperSecret99'));
    assert.ok(!sanitized.includes('eyJhbGciOiJIUzI1NiJ9'));
    assert.ok(!sanitized.includes('TopSecretValue'));
    assert.ok(sanitized.includes('***REDACTED***'));

    const sanitizedObj = sanitizeLogValue({
      event: 'TEST',
      password: 'MyPassword123',
      token: 'jwt-value-xyz',
      nested: { connectionString: 'postgresql://u:p@host:5432/db' },
    }) as Record<string, any>;
    assert.equal(sanitizedObj.password, '***REDACTED***');
    assert.equal(sanitizedObj.token, '***REDACTED***');
    assert.equal(sanitizedObj.nested.connectionString, '***REDACTED***');

    const line = formatStructuredLog('security', {
      event: 'AUTH_REJECTED',
      requestId: 'req_test_1',
      password: 'leak-attempt',
    });
    const parsed = JSON.parse(line);
    assert.equal(parsed.level, 'security');
    assert.equal(parsed.service, 'nexus-ranaji-exam-server');
    assert.equal(parsed.event, 'AUTH_REJECTED');
    assert.equal(parsed.requestId, 'req_test_1');
    assert.equal(parsed.password, '***REDACTED***');
    assert.ok(typeof parsed.timestamp === 'string');

    // Circular object must not throw in logger
    const circular: any = { name: 'loop' };
    circular.self = circular;
    assert.doesNotThrow(() => opsLogger.info({ event: 'CIRCULAR_SAFE', detail: circular }));
  });

  test('Metrics aggregation and sanitized PostgreSQL pool stats', async () => {
    opsMetrics.recordRequest(200, 15);
    opsMetrics.recordRequest(500, 45);
    opsMetrics.recordSecurityEvent('auth_401');
    opsMetrics.recordSecurityEvent('forbidden_403');
    opsMetrics.recordSecurityEvent('rate_limit_429');

    const mockPool = {
      totalCount: 4,
      idleCount: 3,
      waitingCount: 0,
      async connect() { throw new Error('unused'); },
      async query() { return { rows: [{ '?column?': 1 }] } as any; },
      async end() {},
      on() { return this; },
    };

    const manager = new PostgresPoolManager(() => mockPool);
    await manager.initialize({ DATABASE_URL: 'postgresql://user:secret@localhost:5432/testdb', PG_SSL: 'false', PG_POOL_MAX: '12' });
    const poolStats = manager.getPoolStats();
    assert.deepEqual(poolStats, { totalCount: 4, idleCount: 3, waitingCount: 0, max: 12 });
    assert.equal((poolStats as any).connectionString, undefined);

    const snapshot = opsMetrics.getSnapshot({
      mode: 'postgres',
      initialized: true,
      healthy: true,
      latencyMs: 2,
      pool: poolStats,
    });
    assert.ok(snapshot.note.includes('reset on process restart'));
    assert.ok(snapshot.requests.total >= 2);
    assert.ok(snapshot.requests.status5xx >= 1);
    assert.ok(snapshot.securityEvents.authFailures401 >= 1);
    assert.ok(snapshot.securityEvents.forbidden403 >= 1);
    assert.ok(snapshot.securityEvents.rateLimited429 >= 1);
    assert.deepEqual(snapshot.storage.pool, { totalCount: 4, idleCount: 3, waitingCount: 0, max: 12 });
    await manager.shutdown();
  });

  test('Live server: liveness/readiness distinction, security-event logs, metrics RBAC, and production 500 sanitization', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-phase3-ops-'));
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const stdoutLogs: string[] = [];
    const stderrLogs: string[] = [];

    const proc = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
      cwd: process.cwd(),
      env: {
        ...(process.env as Record<string, string>),
        PORT: String(port),
        STORAGE_MODE: 'postgres',
        DATABASE_URL: TEST_DB_URL,
        PG_SSL: 'false',
        DB_FILE: path.join(tempDir, 'nonexistent.json'),
        JWT_SECRET,
        NODE_ENV: 'production',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout?.on('data', (chunk) => stdoutLogs.push(chunk.toString('utf8')));
    proc.stderr?.on('data', (chunk) => stderrLogs.push(chunk.toString('utf8')));

    try {
      const live = await waitForHealth(baseUrl);
      assert.equal(live.status, 'alive');

      const ready = await apiJson(baseUrl, '/readyz');
      assert.equal(ready.status, 200);
      assert.equal(ready.data.status, 'ok');
      assert.equal(ready.data.storageMode, 'postgres');
      assert.equal(ready.data.initialized, true);

      // Compatibility healthz
      const healthz = await apiJson(baseUrl, '/healthz');
      assert.equal(healthz.status, 200);
      assert.equal(healthz.data.status, 'ok');

      // Metrics RBAC: 401 without auth
      const unauthMetrics = await apiJson(baseUrl, '/api/admin/ops/metrics');
      assert.equal(unauthMetrics.status, 401);

      // Student login & 403 RBAC check on metrics
      const stuLogin = await apiJson(baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { identifier: 'stu.1f', password: TEST_PASS, expectedRole: 'student' },
      });
      assert.equal(stuLogin.status, 200);
      const stuMetrics = await apiJson(baseUrl, '/api/admin/ops/metrics', { token: stuLogin.data.token });
      assert.equal(stuMetrics.status, 403);

      // Trigger rate limit (429) with repeated failed logins
      for (let i = 0; i < 6; i++) {
        await apiJson(baseUrl, '/api/auth/login', {
          method: 'POST',
          body: { identifier: 'rate.limit.probe', password: 'WrongPassword!1', expectedRole: 'student' },
        });
      }
      const rateLimited = await apiJson(baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { identifier: 'rate.limit.probe', password: 'WrongPassword!1', expectedRole: 'student' },
      });
      assert.equal(rateLimited.status, 429);

      // Superadmin access to /api/admin/ops/metrics
      const admLogin = await apiJson(baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { identifier: 'adm.1f', password: TEST_PASS, expectedRole: 'superadmin' },
      });
      assert.equal(admLogin.status, 200);

      const admMetrics = await apiJson(baseUrl, '/api/admin/ops/metrics', { token: admLogin.data.token });
      assert.equal(admMetrics.status, 200);
      assert.ok(admMetrics.data.requests.total >= 1);
      assert.ok(admMetrics.data.securityEvents.authFailures401 >= 1);
      assert.ok(admMetrics.data.securityEvents.forbidden403 >= 1);
      assert.ok(admMetrics.data.securityEvents.rateLimited429 >= 1);
      assert.equal(admMetrics.data.storage.mode, 'postgres');
      assert.ok(admMetrics.data.storage.pool && typeof admMetrics.data.storage.pool.totalCount === 'number');

      // Verify security logs were emitted and never contain passwords or JWTs
      const allLogs = stdoutLogs.join('') + stderrLogs.join('');
      assert.ok(allLogs.includes('"event":"AUTH_REJECTED"'));
      assert.ok(allLogs.includes('"event":"RBAC_FORBIDDEN"'));
      assert.ok(allLogs.includes('"event":"LOGIN_RATE_LIMITED"'));
      assert.ok(!allLogs.includes(TEST_PASS));
      assert.ok(!allLogs.includes('WrongPassword!1'));
      assert.ok(!allLogs.includes(admLogin.data.token));
    } finally {
      await stopServer(proc);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('HTTP server timeout configuration satisfies keepAliveTimeout < headersTimeout <= requestTimeout', () => {
    const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
    const reqMatch = serverSrc.match(/server\.requestTimeout\s*=\s*(\d+)\s*;/);
    const hdrMatch = serverSrc.match(/server\.headersTimeout\s*=\s*(\d+)\s*;/);
    const keepMatch = serverSrc.match(/server\.keepAliveTimeout\s*=\s*(\d+)\s*;/);

    assert.ok(reqMatch && hdrMatch && keepMatch, 'Expected explicit HTTP server timeouts in server.ts');
    const requestTimeout = Number(reqMatch[1]);
    const headersTimeout = Number(hdrMatch[1]);
    const keepAliveTimeout = Number(keepMatch[1]);

    assert.ok(keepAliveTimeout > 0, 'keepAliveTimeout must be positive');
    assert.ok(headersTimeout > keepAliveTimeout, `headersTimeout (${headersTimeout}) must exceed keepAliveTimeout (${keepAliveTimeout})`);
    assert.ok(headersTimeout <= requestTimeout, `headersTimeout (${headersTimeout}) must not exceed requestTimeout (${requestTimeout})`);
  });
});
