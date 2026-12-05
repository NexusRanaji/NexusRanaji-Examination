import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, ChildProcess } from 'node:child_process';
import { Pool } from 'pg';
import {
  assertIsolatedTargetDatabase,
  compareDatabaseConsistency,
  createPgBackup,
  restorePgBackup,
  sanitizeSecrets,
  verifyPgBackupArchive,
} from '../scripts/backup/pg-backup-restore.ts';
import { getFreePort } from './helpers/harness.ts';

const SRC_DB = 'nexus_ranaji_phase1_browser_test';
const REC_DB = 'nexus_ranaji_phase2a_recovery_test';
const TEST_VERIFY_DB = 'nexus_ranaji_phase2a_test_verify';
const ADMIN_URL = 'postgresql://postgres@localhost:5432/postgres';
const SRC_URL = `postgresql://postgres@localhost:5432/${SRC_DB}`;
const REC_URL = `postgresql://postgres@localhost:5432/${REC_DB}`;
const TEST_VERIFY_URL = `postgresql://postgres@localhost:5432/${TEST_VERIFY_DB}`;
const TEST_PASS = 'Phase1fTest!123';
const JWT_SECRET = 'phase2a-recovery-test-jwt-secret-32-chars';

async function waitForHealth(baseUrl: string, timeoutMs = 15000): Promise<any> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/healthz`);
      if (res.ok) return await res.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/healthz`);
}

function spawnRecoveryServer(port: number, unusedJsonPath: string, databaseUrl = TEST_VERIFY_URL): ChildProcess {
  return spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: process.cwd(),
    env: {
      ...(process.env as Record<string, string>),
      PORT: String(port),
      STORAGE_MODE: 'postgres',
      DATABASE_URL: databaseUrl,
      PG_SSL: 'false',
      DB_FILE: unusedJsonPath,
      JWT_SECRET,
      NODE_ENV: 'test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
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
): Promise<{ status: number; data: any }> {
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
  return { status: res.status, data };
}

describe('Phase 2A: PostgreSQL Backup & Restore Readiness', () => {
  test('Backup repeatability, archive integrity, negative failure checks, isolation guards, and secret redaction', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-phase2a-'));
    try {
      // 1. Successful backup + integrity verification
      const b1 = await createPgBackup({ connectionString: SRC_URL, outputDir: tempDir, prefix: 'p2a-test' });
      assert.equal(b1.ok, true);
      assert.ok(b1.sizeBytes > 0);
      assert.ok(b1.tablesCount >= 25);

      const v1 = await verifyPgBackupArchive(b1.backupPath, b1.sha256);
      assert.equal(v1.ok, true);
      assert.equal(v1.sha256, b1.sha256);

      // 2. Repeat backup does not overwrite the first
      const b2 = await createPgBackup({ connectionString: SRC_URL, outputDir: tempDir, prefix: 'p2a-test' });
      assert.notEqual(b1.backupPath, b2.backupPath);
      assert.ok(fs.existsSync(b1.backupPath));
      assert.ok(fs.existsSync(b2.backupPath));

      // 3. Missing backup file rejected
      await assert.rejects(
        () => verifyPgBackupArchive(path.join(tempDir, 'nonexistent.dump')),
        /does not exist/i
      );

      // 4. Invalid/corrupt backup archive rejected
      const corruptPath = path.join(tempDir, 'corrupt.dump');
      fs.writeFileSync(corruptPath, 'NOT_A_VALID_PG_DUMP_ARCHIVE', 'utf8');
      await assert.rejects(
        () => verifyPgBackupArchive(corruptPath),
        /Invalid PostgreSQL backup archive/i
      );

      // 5. Restore target isolation guards
      assert.throws(() => assertIsolatedTargetDatabase('nexus_ranaji_dev'), /protected/i);
      assert.throws(() => assertIsolatedTargetDatabase('postgres'), /protected/i);
      assert.throws(() => assertIsolatedTargetDatabase('nexus_production_db'), /protected/i);
      assert.throws(() => assertIsolatedTargetDatabase(SRC_DB, SRC_DB), /source database/i);

      // 6. Restore failure reporting with corrupt archive does not damage source
      await assert.rejects(
        () =>
          restorePgBackup({
            backupPath: corruptPath,
            targetConnectionString: REC_URL,
            sourceDatabase: SRC_DB,
          }),
        /Invalid PostgreSQL backup archive/i
      );

      // 7. Secret redaction
      const redacted = sanitizeSecrets('postgresql://postgres:SuperSecret99@localhost:5432/db PGPASSWORD=AnotherSecret');
      assert.ok(!redacted.includes('SuperSecret99'));
      assert.ok(!redacted.includes('AnotherSecret'));
      assert.ok(redacted.includes('***REDACTED***'));
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('Restored recovery DB matches source DB and powers live application endpoints without JSON fallback', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-phase2a-app-'));
    const adminPool = new Pool({ connectionString: ADMIN_URL, ssl: false });
    let proc: ChildProcess | null = null;

    try {
      await adminPool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [TEST_VERIFY_DB]
      );
      await adminPool.query(`DROP DATABASE IF EXISTS "${TEST_VERIFY_DB}"`);
      await adminPool.query(`CREATE DATABASE "${TEST_VERIFY_DB}"`);

      const backup = await createPgBackup({ connectionString: SRC_URL, outputDir: tempDir, prefix: 'p2a-verify' });
      const restore = await restorePgBackup({
        backupPath: backup.backupPath,
        targetConnectionString: TEST_VERIFY_URL,
        sourceDatabase: SRC_DB,
        expectedSha256: backup.sha256,
      });
      assert.equal(restore.ok, true);

      const srcPool = new Pool({ connectionString: SRC_URL, ssl: false });
      const recPool = new Pool({ connectionString: TEST_VERIFY_URL, ssl: false });
      try {
        const comparison = await compareDatabaseConsistency(srcPool as any, recPool as any);
        assert.equal(comparison.ok, true, JSON.stringify(comparison.mismatches));
      } finally {
        await srcPool.end();
        await recPool.end();
      }

      const port = await getFreePort();
      const baseUrl = `http://127.0.0.1:${port}`;
      proc = spawnRecoveryServer(port, path.join(tempDir, 'nonexistent-json.json'), TEST_VERIFY_URL);

      const health = await waitForHealth(baseUrl);
      assert.equal(health.status, 'ok');
      assert.equal(health.storageMode, 'postgres');

      // Verify all 4 restored synthetic roles can authenticate
      const admTok = (await apiJson(baseUrl, '/api/auth/login', { method: 'POST', body: { identifier: 'adm.1f', password: TEST_PASS, expectedRole: 'superadmin' } })).data.token;
      const tchTok = (await apiJson(baseUrl, '/api/auth/login', { method: 'POST', body: { identifier: 'tch.1f', password: TEST_PASS, expectedRole: 'teacher' } })).data.token;
      const stuTok = (await apiJson(baseUrl, '/api/auth/login', { method: 'POST', body: { identifier: 'stu.1f', password: TEST_PASS, expectedRole: 'student' } })).data.token;
      const parTok = (await apiJson(baseUrl, '/api/auth/login', { method: 'POST', body: { identifier: 'par.1f', password: TEST_PASS, expectedRole: 'parent' } })).data.token;

      assert.ok(admTok && tchTok && stuTok && parTok);

      // Verify restored exams, submissions, materials, and tickets are readable
      const tchSubs = await apiJson(baseUrl, '/api/teacher/submissions', { token: tchTok });
      assert.equal(tchSubs.status, 200);
      assert.equal(tchSubs.data.submissions[0].examTitle, '1F Live Test');
      assert.equal(tchSubs.data.submissions[0].score, 9);

      const stuMats = await apiJson(baseUrl, '/api/materials', { token: stuTok });
      assert.equal(stuMats.status, 200);
      assert.equal(stuMats.data.materials[0].title, '1F Notes');

      const parResults = await apiJson(baseUrl, '/api/parent/child/stu-1f/results', { token: parTok });
      assert.equal(parResults.status, 200);
      assert.equal(parResults.data.results[0].passed, true);

      const admTkts = await apiJson(baseUrl, '/api/tickets', { token: admTok });
      assert.equal(admTkts.status, 200);
      assert.equal(admTkts.data.tickets[0].subject, '1F Ticket');
    } finally {
      if (proc) await stopServer(proc);
      await adminPool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [TEST_VERIFY_DB]
      );
      await adminPool.query(`DROP DATABASE IF EXISTS "${TEST_VERIFY_DB}"`);
      await adminPool.end();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
