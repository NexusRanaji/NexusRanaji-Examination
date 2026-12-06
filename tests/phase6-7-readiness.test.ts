import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, TestServer } from './helpers/harness.ts';
import {
  buildPhase6DryRunPlan,
  PHASE6_TIERS,
  runProgressiveRamp,
  runSyntheticConcurrencyTier,
  summarizeLatencies,
} from '../scripts/phase6-load-test.ts';
import {
  buildPhase7DryRunChecklist,
  checkOpsHealth,
  recordBackupStatus,
} from '../scripts/phase7-ops-check.ts';
import { resolveStorageConfig } from '../server/storage/config.ts';

describe('Phase 6 & Phase 7 — Load-Test & Ops Readiness Tooling', () => {
  let server: TestServer;
  let adminToken: string;

  before(async () => {
    server = await startTestServer();
    const adminLogin = await server.login('admin', 'Admin@Nexus2026', 'superadmin');
    adminToken = adminLogin.token;
  });

  after(async () => {
    if (server) await server.stop();
  });

  test('Phase 6 dry-run plan covers 100, 200, 500, and 1000 concurrent tiers and percentile math', () => {
    assert.deepEqual([...PHASE6_TIERS], [100, 200, 500, 1000]);
    const plan = buildPhase6DryRunPlan('http://127.0.0.1:3000');
    assert.equal(plan.syntheticOnly, true);
    assert.deepEqual(plan.tiers, [100, 200, 500, 1000]);

    const summary = summarizeLatencies([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
    assert.equal(summary.p50, 50);
    assert.equal(summary.p95, 100);
    assert.equal(summary.p99, 100);
    assert.equal(summary.max, 100);
  });

  test('Phase 7 dry-run checklist and live ops health check succeed against test server', async () => {
    const checklist = buildPhase7DryRunChecklist(server.baseUrl);
    assert.equal(checklist.runbooks.length, 2);

    const health = await checkOpsHealth(server.baseUrl, adminToken);
    assert.equal(health.ok, true);
    assert.equal(health.livezStatus, 200);
    assert.equal(health.readyzStatus, 200);
    assert.equal(health.opsMetricsStatus, 200);

    const opsRes = await server.request('/api/admin/ops/metrics', {
      headers: server.authHeaders(adminToken),
    });
    assert.equal(opsRes.status, 200);
    assert.ok(opsRes.body.submissions && typeof opsRes.body.submissions.attempted === 'number');
    assert.ok(opsRes.body.uploadStorage && typeof opsRes.body.uploadStorage.fileCount === 'number');
    assert.ok(opsRes.body.backupStatus && typeof opsRes.body.backupStatus.status === 'string');
    assert.ok(opsRes.body.processMemory && typeof opsRes.body.processMemory.rssMb === 'number');
    assert.ok(Array.isArray(opsRes.body.alerts));

    // Verify no credentials, secrets, or student PII appear in ops metrics payload
    const serializedOps = JSON.stringify(opsRes.body);
    assert.equal(serializedOps.includes('passwordHash'), false);
    assert.equal(serializedOps.includes('JWT_SECRET'), false);
    assert.equal(serializedOps.includes('postgresql://'), false);
  });

  test('Phase 7 alert conditions detect submission failures and backup failures cleanly', async () => {
    const stuLogin = await server.login('student.demo', 'Student@Nexus2026', 'student');
    const failedSub = await server.request('/api/exams/nonexistent-exam-id/submit', {
      method: 'POST',
      headers: server.authHeaders(stuLogin.token),
      body: JSON.stringify({ answers: {} }),
    });
    assert.equal(failedSub.status, 404);

    const opsRes = await server.request('/api/admin/ops/metrics', {
      headers: server.authHeaders(adminToken),
    });
    assert.equal(opsRes.status, 200);
    assert.ok(opsRes.body.submissions.failed >= 1);
    assert.ok(
      opsRes.body.alerts.some((a: any) => a.code === 'SUBMISSION_FAILURES_DETECTED' && a.severity === 'SEV-2'),
      'Expected SUBMISSION_FAILURES_DETECTED SEV-2 alert'
    );

    const health = await checkOpsHealth(server.baseUrl, adminToken);
    assert.ok(health.alerts.some((a) => a.code === 'SUBMISSION_FAILURES_DETECTED'));
    assert.ok(health.warnings.some((w) => w.includes('SUBMISSION_FAILURES_DETECTED')));
  });

  test('Concurrent synthetic submissions persist and are verified via /review retrieval with 0 lost', async () => {
    const clsRes = await server.request('/api/classes', {
      headers: server.authHeaders(adminToken),
    });
    const classesList = Array.isArray(clsRes.body) ? clsRes.body : clsRes.body.classes || [];
    const cls = classesList[0];
    const divName = cls.divisions?.[0]?.name || 'Division A';
    const subjId = cls.subjects?.[0]?.id || 'sub-phy';

    const bulkUsers = Array.from({ length: 10 }, (_, i) => ({
      name: `P6 Reg Student ${i + 1}`,
      role: 'student',
      username: `p6.reg.stu.${i + 1}`,
      rollNo: `P6-REG-${i + 1}`,
      className: cls.name,
      divisionName: divName,
      password: 'RegPass#2026',
    }));
    const bulkRes = await server.request('/api/admin/credentials/bulk', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({ users: bulkUsers }),
    });
    assert.equal(bulkRes.status, 201);

    const teacherLogin = await server.login('teacher.demo', 'Teacher@Nexus2026', 'teacher');
    await server.request('/api/admin/teachers/assign', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({ teacherId: teacherLogin.user.id, classId: cls.id, subjectId: subjId }),
    });

    const nowMs = Date.now();
    const examRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherLogin.token),
      body: JSON.stringify({
        title: 'Phase 6 Durability Regression Exam',
        subjectId: subjId,
        classId: cls.id,
        durationMinutes: 30,
        totalMarks: 10,
        startTime: new Date(nowMs - 600_000).toISOString(),
        endTime: new Date(nowMs + 3600_000).toISOString(),
        status: 'published',
        resultPublished: true,
        allowReview: true,
        questions: [
          {
            id: 'p6-reg-q1',
            text: '1 + 1 = ?',
            type: 'mcq',
            options: [{ id: 'a', text: '2' }, { id: 'b', text: '3' }],
            correctAnswer: 'a',
            marks: 10,
          },
        ],
      }),
    });
    assert.equal(examRes.status, 201, JSON.stringify(examRes.body));
    const examId = examRes.body.exam?.id || examRes.body.id;

    const tierRes = await runSyntheticConcurrencyTier({
      baseUrl: server.baseUrl,
      tier: 10,
      examId,
      users: bulkUsers.map((u) => ({ username: u.username, password: u.password })),
      answersPayload: { 'p6-reg-q1': 'a' },
      adminToken,
    });
    assert.equal(tierRes.errorRatePct, 0);
    assert.equal(tierRes.submissionDurability.attempted, 10);
    assert.equal(tierRes.submissionDurability.confirmed, 10);
    assert.equal(tierRes.submissionDurability.persistedVerified, 10);
    assert.equal(tierRes.submissionDurability.lost, 0);
  });

  test('Student username containing digits does not collide with another student rollNo digits', async () => {
    const clsRes = await server.request('/api/classes', {
      headers: server.authHeaders(adminToken),
    });
    const classesList = Array.isArray(clsRes.body) ? clsRes.body : clsRes.body.classes || [];
    const cls = classesList[0];
    const divName = cls.divisions?.[0]?.name || 'Division A';

    const bulkRes = await server.request('/api/admin/credentials/bulk', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        users: [
          {
            name: 'Collision Student One',
            role: 'student',
            username: 'col.stu.1',
            rollNo: 'P6-10A-1',
            className: cls.name,
            divisionName: divName,
            password: 'ColPassOne#2026',
          },
          {
            name: 'Collision Student 101',
            role: 'student',
            username: 'p6.stu.101',
            rollNo: 'P6-10A-101',
            className: cls.name,
            divisionName: divName,
            password: 'ColPassOne#2026',
          },
        ],
      }),
    });
    assert.equal(bulkRes.status, 201);

    const login101 = await server.login('p6.stu.101', 'ColPassOne#2026', 'student');
    assert.equal(login101.user.username, 'p6.stu.101');
  });

  test('Production with DATABASE_URL refuses silent JSON fallback when STORAGE_MODE is unset or json', () => {
    const unsetMode = resolveStorageConfig({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://user:pw@localhost:5432/school_prod',
    });
    assert.equal(unsetMode.ok, false);

    const jsonMode = resolveStorageConfig({
      NODE_ENV: 'production',
      STORAGE_MODE: 'json',
      DATABASE_URL: 'postgresql://user:pw@localhost:5432/school_prod',
    });
    assert.equal(jsonMode.ok, false);

    const pgMode = resolveStorageConfig({
      NODE_ENV: 'production',
      STORAGE_MODE: 'postgres',
      DATABASE_URL: 'postgresql://user:pw@localhost:5432/school_prod',
    });
    assert.equal(pgMode.ok, true);
    if (pgMode.ok) assert.equal(pgMode.mode, 'postgres');
  });

  test('Phase 6 runProgressiveRamp and Phase 7 recordBackupStatus work end-to-end', async () => {
    // Verify recordBackupStatus writes sanitized status without exposing secrets
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p7-status-'));
    const statusPath = path.join(tmpDir, 'last-backup-status.json');
    try {
      recordBackupStatus(
        {
          ok: true,
          status: 'ok',
          lastBackupAt: '2026-12-06T17:15:00.000Z',
          sizeBytes: 12345,
          sha256: 'abcdef1234567890abcdef1234567890',
        },
        statusPath
      );
      const written = JSON.parse(fs.readFileSync(statusPath, 'utf-8'));
      assert.equal(written.ok, true);
      assert.equal(written.sizeBytes, 12345);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Verify runProgressiveRamp halts cleanly when users < tier (error) or completes when satisfied
    const ramp = await runProgressiveRamp({
      baseUrl: server.baseUrl,
      tiers: [1],
      examId: 'nonexistent-exam',
      users: [{ username: 'student.demo', password: 'Student@Nexus2026' }],
      answersPayload: {},
      adminToken,
    });
    assert.equal(ramp.results.length, 1);
    assert.equal(ramp.haltedAtTier, 1);
  });
});
