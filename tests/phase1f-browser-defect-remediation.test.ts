import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, ChildProcess } from 'node:child_process';
import bcrypt from 'bcryptjs';
import { Pool } from 'pg';
import { MigrationTracker } from '../server/postgres/index.ts';
import { PostgresAdapter } from '../server/postgres/adapter.ts';
import { getFreePort } from './helpers/harness.ts';

const PHASE1F_PG_URL =
  process.env.PHASE1F_DATABASE_URL || 'postgresql://postgres@localhost:5432/nexus_ranaji_phase1_browser_test';
const TEST_PASS = 'Phase1fTest!123';
const JWT_SECRET = 'phase1f-test-jwt-secret-at-least-32-chars-long';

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

function spawnPgServer(port: number, dbFile: string): ChildProcess {
  return spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: process.cwd(),
    env: {
      ...(process.env as Record<string, string>),
      PORT: String(port),
      STORAGE_MODE: 'postgres',
      DATABASE_URL: PHASE1F_PG_URL,
      PG_SSL: 'false',
      DB_FILE: dbFile,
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

describe('Phase 1F: PostgreSQL Response Hydration & Browser Defect Regression Suite', () => {
  test('Materials, Submissions, Parent Results, Audit Timestamps, School Analytics, and Tickets hydrate cleanly', async () => {
    const pool = new Pool({ connectionString: PHASE1F_PG_URL, ssl: false });
    try {
      const tracker = new MigrationTracker();
      const sql = fs.readFileSync(path.resolve(process.cwd(), 'migrations', 'postgres', '001_initial_schema.sql'), 'utf8');
      await tracker.applyPendingMigrations(pool as any, [{ version: '001', name: '001_initial_schema.sql', sql }]);
      const tablesRes = await pool.query(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations'`
      );
      const tableNames = tablesRes.rows.map((r: any) => `"${r.tablename}"`);
      if (tableNames.length > 0) {
        await pool.query(`TRUNCATE TABLE ${tableNames.join(', ')} RESTART IDENTITY CASCADE`);
      }

      const adapter = PostgresAdapter.fromPool(pool as any);
      await adapter.initialize({ DATABASE_URL: PHASE1F_PG_URL, PG_SSL: 'false' });
      const repos = adapter.repositories;
      const passHash = bcrypt.hashSync(TEST_PASS, 6);
      const nowIso = new Date().toISOString();

      await repos.academicStructure.createAcademicYear({ id: 'ay-1f', name: '2026-2027', isCurrent: true });
      await repos.academicStructure.createClass({ id: 'cls-10', name: 'Class 10', level: 10, archived: false });
      await repos.academicStructure.createClass({ id: 'cls-9', name: 'Class 9', level: 9, archived: false });
      await repos.academicStructure.createDivision({ id: 'div-10a', classId: 'cls-10', name: 'A', roomNumber: '101', archived: false });
      await repos.academicStructure.createDivision({ id: 'div-9a', classId: 'cls-9', name: 'A', roomNumber: '102', archived: false });
      await repos.academicStructure.createSubject({ id: 'sub-math', name: 'Mathematics', code: 'MATH10', icon: 'calculator' });

      await repos.userAuth.createUser({
        id: 'adm-1f', name: 'Admin 1F', username: 'adm.1f', email: 'adm1f@nexus.test',
        role: 'superadmin', passwordHash: passHash, mustChangePassword: false, bonusPoints: 0, createdAt: nowIso,
      });
      await repos.userAuth.createUser({
        id: 'tch-1f', name: 'Teacher 1F', username: 'tch.1f', email: 'tch1f@nexus.test',
        role: 'teacher', employeeId: 'EMP-1F', passwordHash: passHash, mustChangePassword: false, bonusPoints: 0, createdAt: nowIso,
      });
      await repos.userAuth.addTeacherAssignment({ teacherId: 'tch-1f', classId: 'cls-10', divisionId: 'div-10a', subjectId: 'sub-math' });

      await repos.userAuth.createUser({
        id: 'stu-1f', name: 'Student 1F', username: 'stu.1f', email: 'stu1f@nexus.test',
        role: 'student', rollNo: '1F-101', classId: 'cls-10', divisionId: 'div-10a',
        passwordHash: passHash, mustChangePassword: false, bonusPoints: 100, createdAt: nowIso,
      });
      await repos.userAuth.createUser({
        id: 'stu9-1f', name: 'Student 9 1F', username: 'stu9.1f', email: 'stu91f@nexus.test',
        role: 'student', rollNo: '1F-901', classId: 'cls-9', divisionId: 'div-9a',
        passwordHash: passHash, mustChangePassword: false, bonusPoints: 100, createdAt: nowIso,
      });
      await repos.userAuth.createUser({
        id: 'par-1f', name: 'Parent 1F', username: 'par.1f', email: 'par1f@nexus.test',
        role: 'parent', phone: '9876500111', passwordHash: passHash, mustChangePassword: false, bonusPoints: 0, createdAt: nowIso,
      });
      await repos.userAuth.linkParentChild('par-1f', 'stu-1f');

      await repos.communications.createStudyMaterial({
        id: 'mat-1f', title: '1F Notes', description: '', subjectId: 'sub-math',
        classId: 'cls-10', divisionId: 'div-10a', teacherId: 'tch-1f',
        type: 'link', url: 'https://example.org/1f.pdf', createdAt: nowIso,
      });

      await repos.exams.createExamWithQuestions({
        id: 'exm-1f', title: '1F Live Test', description: 'Test', subjectId: 'sub-math',
        classId: 'cls-10', divisionId: 'div-10a', isAllDivisions: false, teacherId: 'tch-1f',
        status: 'published',
        startTime: new Date(Date.now() - 5 * 60_000).toISOString(),
        endTime: new Date(Date.now() + 60 * 60_000).toISOString(),
        durationMinutes: 30, passingScore: 40, totalMarks: 10, createdAt: nowIso,
        questions: [
          { id: 'q1', examId: 'exm-1f', text: '2+2?', type: 'single', options: ['3', '4'] as any, correctAnswer: '4', points: 5, position: 0 },
          { id: 'q2', examId: 'exm-1f', text: 'Explain.', type: 'subjective', options: [], correctAnswer: null, points: 5, position: 1 },
        ],
      }, undefined, { id: 'tch-1f', role: 'teacher' });

      await repos.communications.createSupportTicket({
        id: 'tkt-1f', parentId: 'par-1f', studentId: 'stu-1f', recipientId: 'tch-1f',
        subject: '1F Ticket', category: 'General', message: 'Check marks',
        status: 'Open', priority: 'medium', createdAt: nowIso, updatedAt: nowIso,
      });
    } finally {
      await pool.end();
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-phase1f-'));
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const proc = spawnPgServer(port, path.join(tempDir, 'unused.json'));

    try {
      const health = await waitForHealth(baseUrl);
      assert.equal(health.storageMode, 'postgres');

      const admTok = (await apiJson(baseUrl, '/api/auth/login', { method: 'POST', body: { identifier: 'adm.1f', password: TEST_PASS, expectedRole: 'superadmin' } })).data.token;
      const tchTok = (await apiJson(baseUrl, '/api/auth/login', { method: 'POST', body: { identifier: 'tch.1f', password: TEST_PASS, expectedRole: 'teacher' } })).data.token;
      const stuTok = (await apiJson(baseUrl, '/api/auth/login', { method: 'POST', body: { identifier: 'stu.1f', password: TEST_PASS, expectedRole: 'student' } })).data.token;
      const parTok = (await apiJson(baseUrl, '/api/auth/login', { method: 'POST', body: { identifier: 'par.1f', password: TEST_PASS, expectedRole: 'parent' } })).data.token;

      // 1. Student materials hydrated
      const matRes = await apiJson(baseUrl, '/api/materials', { token: stuTok });
      assert.equal(matRes.status, 200);
      assert.equal(matRes.data.materials[0].subjectName, 'Mathematics');
      assert.equal(matRes.data.materials[0].className, 'Class 10');
      assert.equal(matRes.data.materials[0].teacherName, 'Teacher 1F');

      // 2. Student exams hydrated with questionCount
      const stuExams = await apiJson(baseUrl, '/api/student/exams', { token: stuTok });
      assert.equal(stuExams.status, 200);
      assert.equal(stuExams.data.exams[0].questionCount, 2);
      assert.equal(stuExams.data.exams[0].subjectName, 'Mathematics');

      // 3. Submit exam -> hydrated submission -> Teacher submissions hydrated -> Evaluate -> Parent results hydrated
      const subRes = await apiJson(baseUrl, '/api/exams/exm-1f/submit', {
        method: 'POST', token: stuTok, body: { answers: { q1: '4', q2: 'Because math' } },
      });
      assert.equal(subRes.status, 201);
      assert.equal(subRes.data.submission.examTitle, '1F Live Test');
      assert.equal(subRes.data.submission.studentName, 'Student 1F');

      const tchSubs = await apiJson(baseUrl, '/api/teacher/submissions', { token: tchTok });
      assert.equal(tchSubs.status, 200);
      assert.equal(tchSubs.data.submissions[0].studentName, 'Student 1F');
      assert.equal(tchSubs.data.submissions[0].studentRollNo, '1F-101');
      assert.equal(tchSubs.data.submissions[0].examTitle, '1F Live Test');
      assert.equal(tchSubs.data.submissions[0].subjectName, 'Mathematics');

      const evalRes = await apiJson(baseUrl, `/api/teacher/submissions/${subRes.data.submission.id}/evaluate`, {
        method: 'PATCH', token: tchTok, body: { questionGrades: { q2: 4 } },
      });
      assert.equal(evalRes.status, 200);
      assert.equal(evalRes.data.submission.passed, true);
      assert.equal(evalRes.data.submission.examTitle, '1F Live Test');

      const parResults = await apiJson(baseUrl, '/api/parent/child/stu-1f/results', { token: parTok });
      assert.equal(parResults.status, 200);
      assert.equal(parResults.data.results[0].examTitle, '1F Live Test');
      assert.equal(parResults.data.results[0].passed, true);

      const parCross = await apiJson(baseUrl, '/api/parent/child/stu9-1f/results', { token: parTok });
      assert.equal(parCross.status, 403);

      // 4. Admin login audits have valid timestamp
      const loginsRes = await apiJson(baseUrl, '/api/admin/audits/logins', { token: admTok });
      assert.equal(loginsRes.status, 200);
      assert.ok(loginsRes.data.logins.length >= 4);
      for (const l of loginsRes.data.logins) {
        assert.ok(l.timestamp && !Number.isNaN(new Date(l.timestamp).getTime()), `Invalid audit timestamp: ${l.timestamp}`);
      }

      // 5. Admin school analytics matches frontend contract
      const analyticsRes = await apiJson(baseUrl, '/api/admin/reports/school-analytics', { token: admTok });
      assert.equal(analyticsRes.status, 200);
      const div10a = analyticsRes.data.classDivisionStats.find((c: any) => c.classId === 'cls-10').divisions[0];
      assert.equal(div10a.totalExamsConducted, 1);
      assert.equal(div10a.totalSubmissions, 1);
      assert.equal(div10a.averageScorePercentage, 90);
      assert.equal(analyticsRes.data.subjectPerformance[0].totalEvaluations, 1);
      assert.ok(Array.isArray(analyticsRes.data.hierarchicalPerformance));
      assert.ok(analyticsRes.data.hierarchicalPerformance[0].divisions[0].subjects.length >= 1);
      assert.equal(analyticsRes.data.hierarchicalPerformance[0].overallPassRate, 100);

      // 6. Admin tickets authorized, student rejected
      const admTickets = await apiJson(baseUrl, '/api/tickets', { token: admTok });
      assert.equal(admTickets.status, 200);
      assert.equal(admTickets.data.tickets.length, 1);
      const stuTickets = await apiJson(baseUrl, '/api/tickets', { token: stuTok });
      assert.equal(stuTickets.status, 403);
    } finally {
      await stopServer(proc);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
