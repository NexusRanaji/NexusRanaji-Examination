import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, ChildProcess } from 'node:child_process';
import bcrypt from 'bcryptjs';
import { Pool } from 'pg';
import { withTransaction } from '../server/postgres/index.ts';
import { PostgresAdapter } from '../server/postgres/adapter.ts';
import { getFreePort } from './helpers/harness.ts';

const TEST_PG_URL = process.env.PHASE4C_DATABASE_URL || 'postgresql://postgres@localhost:5432/nexus_ranaji_phase4c_test';
const TEST_PASS = 'Phase4cPass!123';
const JWT_SECRET = 'phase4c-test-jwt-secret-at-least-32-chars-long';

async function waitForServerHealth(baseUrl: string, timeoutMs = 15000): Promise<any> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/healthz`);
      if (res.ok) {
        return await res.json();
      }
    } catch {
      // retry until timeout
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/healthz`);
}

function spawnPostgresServer(port: number, dbFile: string): { proc: ChildProcess; getLogs: () => string } {
  let logs = '';
  const proc = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      STORAGE_MODE: 'postgres',
      DATABASE_URL: TEST_PG_URL,
      PG_SSL: 'false',
      DB_FILE: dbFile,
      JWT_SECRET,
      NODE_ENV: 'test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout?.on('data', (chunk) => {
    logs += chunk.toString();
  });
  proc.stderr?.on('data', (chunk) => {
    logs += chunk.toString();
  });
  return { proc, getLogs: () => logs };
}

async function stopServer(proc: ChildProcess): Promise<void> {
  if (proc.killed || proc.exitCode !== null) return;
  proc.kill();
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }, 3000);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function apiJson(
  baseUrl: string,
  route: string,
  opts: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}
): Promise<{ status: number; data: any }> {
  const headers: Record<string, string> = {
    ...(opts.headers || {}),
  };
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (opts.token) {
    headers['Authorization'] = `Bearer ${opts.token}`;
  }
  const res = await fetch(`${baseUrl}${route}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data: any = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

async function seedSyntheticPgDatabase(): Promise<void> {
  const pool = new Pool({ connectionString: TEST_PG_URL, ssl: false });
  try {
    const tablesRes = await pool.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations'`
    );
    const tableNames = tablesRes.rows.map((r: any) => `"${r.tablename}"`);
    if (tableNames.length > 0) {
      await pool.query(`TRUNCATE TABLE ${tableNames.join(', ')} RESTART IDENTITY CASCADE`);
    }

    const adapter = PostgresAdapter.fromPool(pool as any);
    await adapter.initialize({ DATABASE_URL: TEST_PG_URL, PG_SSL: 'false' });
    const repos = adapter.repositories;
    const passHash = bcrypt.hashSync(TEST_PASS, 6);

    await repos.academicStructure.createAcademicYear({
      id: 'ay-4c',
      name: '2026-2027',
      isCurrent: true,
    });
    await repos.academicStructure.createClass({ id: 'cls-10', name: 'Class 10', level: 10, archived: false });
    await repos.academicStructure.createClass({ id: 'cls-9', name: 'Class 9', level: 9, archived: false });
    await repos.academicStructure.createDivision({ id: 'div-10a', classId: 'cls-10', name: 'A', roomNumber: '101', archived: false });
    await repos.academicStructure.createDivision({ id: 'div-9a', classId: 'cls-9', name: 'A', roomNumber: '102', archived: false });
    await repos.academicStructure.createSubject({ id: 'sub-math', name: 'Mathematics', code: 'MATH10', icon: 'calculator' });
    await repos.academicStructure.addClassSubject('cls-10', 'sub-math');

    const nowIso = new Date().toISOString();
    await repos.userAuth.createUser({
      id: 'adm-4c',
      name: 'Phase4C Admin',
      username: 'adm.4c',
      email: 'adm4c@nexus.test',
      role: 'superadmin',
      passwordHash: passHash,
      mustChangePassword: false,
      bonusPoints: 0,
      createdAt: nowIso,
    });
    await repos.userAuth.createUser({
      id: 'tch-4c',
      name: 'Phase4C Teacher',
      username: 'tch.4c',
      email: 'tch4c@nexus.test',
      role: 'teacher',
      employeeId: 'EMP-4C-1',
      passwordHash: passHash,
      mustChangePassword: false,
      bonusPoints: 0,
      createdAt: nowIso,
    });
    await repos.userAuth.addTeacherAssignment({
      teacherId: 'tch-4c',
      classId: 'cls-10',
      divisionId: 'all',
      subjectId: 'sub-math',
    });

    await repos.userAuth.createUser({
      id: 'stu-4c',
      name: 'Phase4C Student',
      username: 'stu.4c',
      email: 'stu4c@nexus.test',
      role: 'student',
      rollNo: 'NRES-4C-01',
      classId: 'cls-10',
      divisionId: 'div-10a',
      passwordHash: passHash,
      mustChangePassword: false,
      bonusPoints: 0,
      createdAt: nowIso,
    });
    await repos.userAuth.createUser({
      id: 'stu-other-4c',
      name: 'Other Class Student',
      username: 'stu.other4c',
      email: 'stuother4c@nexus.test',
      role: 'student',
      rollNo: 'NRES-4C-02',
      classId: 'cls-9',
      divisionId: 'div-9a',
      passwordHash: passHash,
      mustChangePassword: false,
      bonusPoints: 0,
      createdAt: nowIso,
    });

    await repos.userAuth.createUser({
      id: 'par-4c',
      name: 'Phase4C Parent',
      username: 'par.4c',
      email: 'par4c@nexus.test',
      role: 'parent',
      passwordHash: passHash,
      mustChangePassword: false,
      bonusPoints: 0,
      createdAt: nowIso,
    });
    await repos.userAuth.linkParentChild('par-4c', 'stu-4c');

    await repos.userAuth.createUser({
      id: 'par-other-4c',
      name: 'Other Parent',
      username: 'par.other4c',
      email: 'parother4c@nexus.test',
      role: 'parent',
      passwordHash: passHash,
      mustChangePassword: false,
      bonusPoints: 0,
      createdAt: nowIso,
    });
    await repos.userAuth.linkParentChild('par-other-4c', 'stu-other-4c');

    await repos.notifications.createIfNotExists({
      id: 'ntf-4c-1',
      title: 'Welcome Phase 4C',
      message: 'Synthetic PostgreSQL runtime notification.',
      category: 'announcement',
      targetRole: 'student',
      targetUserId: 'stu-4c',
      linkTab: 'exams',
      metadata: {},
      legacyReadAll: false,
      createdAt: nowIso,
    });
  } finally {
    await pool.end();
  }
}

describe('Phase 4C: PostgreSQL Runtime Integration & End-to-End Verification', () => {
  test('Full end-to-end HTTP lifecycle, RBAC boundaries, and restart persistence on live PostgreSQL', async () => {
    await seedSyntheticPgDatabase();

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-phase4c-'));
    const unusedJsonFile = path.join(tempDir, 'should-not-be-used.json');
    const port1 = await getFreePort();
    const baseUrl1 = `http://127.0.0.1:${port1}`;
    const s1 = spawnPostgresServer(port1, unusedJsonFile);

    let createdExamId = '';
    let createdSubmissionId = '';
    let createdQuestionId = '';
    let createdNoticeId = '';
    let createdMaterialId = '';
    let createdTicketId = '';

    try {
      const health = await waitForServerHealth(baseUrl1);
      assert.equal(health.storageMode, 'postgres', `Expected postgres mode, logs:\n${s1.getLogs()}`);
      assert.equal(health.status, 'ok');

      // 1. 4-Role Authentication & wrong-role rejection
      const adminLogin = await apiJson(baseUrl1, '/api/auth/login', {
        method: 'POST',
        body: { identifier: 'adm.4c', password: TEST_PASS, expectedRole: 'superadmin' },
      });
      assert.equal(adminLogin.status, 200);
      const adminToken = adminLogin.data.token;

      const teacherLogin = await apiJson(baseUrl1, '/api/auth/login', {
        method: 'POST',
        body: { identifier: 'tch.4c', password: TEST_PASS, expectedRole: 'teacher' },
      });
      assert.equal(teacherLogin.status, 200);
      const teacherToken = teacherLogin.data.token;

      const studentLogin = await apiJson(baseUrl1, '/api/auth/login', {
        method: 'POST',
        body: { identifier: 'stu.4c', password: TEST_PASS, expectedRole: 'student' },
      });
      assert.equal(studentLogin.status, 200);
      const studentToken = studentLogin.data.token;

      const parentLogin = await apiJson(baseUrl1, '/api/auth/login', {
        method: 'POST',
        body: { identifier: 'par.4c', password: TEST_PASS, expectedRole: 'parent' },
      });
      assert.equal(parentLogin.status, 200);
      const parentToken = parentLogin.data.token;

      const otherParentLogin = await apiJson(baseUrl1, '/api/auth/login', {
        method: 'POST',
        body: { identifier: 'par.other4c', password: TEST_PASS, expectedRole: 'parent' },
      });
      assert.equal(otherParentLogin.status, 200);
      const otherParentToken = otherParentLogin.data.token;

      const wrongRoleLogin = await apiJson(baseUrl1, '/api/auth/login', {
        method: 'POST',
        body: { identifier: 'stu.4c', password: TEST_PASS, expectedRole: 'teacher' },
      });
      assert.equal(wrongRoleLogin.status, 401);

      // 2. Academic Structure Creation & Retrieval
      const clsCreate = await apiJson(baseUrl1, '/api/admin/classes', {
        method: 'POST',
        token: adminToken,
        body: { name: 'Class 8', level: 8 },
      });
      assert.equal(clsCreate.status, 201);
      const clsRes = await apiJson(baseUrl1, '/api/classes', { token: adminToken });
      assert.equal(clsRes.status, 200);
      assert.ok(clsRes.data.classes.some((c: any) => c.name === 'Class 8'));

      // 3. Question Bank Create & List
      const qbCreate = await apiJson(baseUrl1, '/api/teacher/question-bank', {
        method: 'POST',
        token: teacherToken,
        body: {
          classId: 'cls-10',
          subjectId: 'sub-math',
          chapterName: 'Algebra',
          type: 'single',
          text: 'What is 7 + 8?',
          options: ['14', '15', '16', '17'],
          correctAnswer: '15',
          points: 2,
          difficulty: 'easy',
        },
      });
      assert.equal(qbCreate.status, 201);
      createdQuestionId = qbCreate.data.question.id;
      const qbList = await apiJson(baseUrl1, '/api/teacher/question-bank', { token: teacherToken });
      assert.equal(qbList.status, 200);
      assert.ok(qbList.data.questions.some((q: any) => q.id === createdQuestionId));

      // 4. Exam Creation (with MCQ + Subjective) & Publish
      const startIso = new Date(Date.now() - 5 * 60_000).toISOString();
      const endIso = new Date(Date.now() + 60 * 60_000).toISOString();
      const examCreate = await apiJson(baseUrl1, '/api/teacher/exams', {
        method: 'POST',
        token: teacherToken,
        body: {
          title: 'Phase 4C Live Math Exam',
          description: 'PostgreSQL E2E verification exam',
          subjectId: 'sub-math',
          classId: 'cls-10',
          divisionId: 'all',
          startTime: startIso,
          endTime: endIso,
          durationMinutes: 45,
          passingScore: 40,
          status: 'draft',
          questions: [
            {
              id: 'q4c-mcq',
              text: '2 * 6 = ?',
              type: 'single',
              options: ['10', '12', '14', '16'],
              correctAnswer: '12',
              points: 5,
            },
            {
              id: 'q4c-subj',
              text: 'Explain Pythagoras theorem.',
              type: 'subjective',
              options: [],
              points: 5,
            },
          ],
        },
      });
      assert.equal(examCreate.status, 201);
      createdExamId = examCreate.data.exam.id;

      const pubRes = await apiJson(baseUrl1, `/api/teacher/exams/${createdExamId}/publish`, {
        method: 'POST',
        token: teacherToken,
      });
      assert.equal(pubRes.status, 200);
      assert.equal(pubRes.data.exam.status, 'published');

      // 5. Student Exam Listing, Take (no answer leak), Autosave, Submit + Idempotent Replay
      const stuList = await apiJson(baseUrl1, '/api/student/exams', { token: studentToken });
      assert.equal(stuList.status, 200);
      assert.ok(stuList.data.exams.some((e: any) => e.id === createdExamId));

      const takeRes = await apiJson(baseUrl1, `/api/exams/${createdExamId}/take`, { token: studentToken });
      assert.equal(takeRes.status, 200);
      assert.equal(takeRes.data.questions[0].correctAnswer, undefined);
      assert.ok(takeRes.data.attempt.id);

      const autosaveRes = await apiJson(baseUrl1, `/api/exams/${createdExamId}/attempt/answers`, {
        method: 'PUT',
        token: studentToken,
        body: { answers: { 'q4c-mcq': '12' } },
      });
      assert.equal(autosaveRes.status, 200);
      assert.equal(autosaveRes.data.success, true);

      const idempKey = 'idem-phase4c-001';
      const submitRes = await apiJson(baseUrl1, `/api/exams/${createdExamId}/submit`, {
        method: 'POST',
        token: studentToken,
        headers: { 'Idempotency-Key': idempKey },
        body: {
          answers: {
            'q4c-mcq': '12',
            'q4c-subj': 'a^2 + b^2 = c^2',
          },
          cheatingLog: { violationCount: 1 },
        },
      });
      assert.equal(submitRes.status, 201);
      assert.equal(submitRes.data.score, 5);
      assert.equal(submitRes.data.submission.evaluationStatus, 'pending_manual');
      createdSubmissionId = submitRes.data.submission.id;

      const replayRes = await apiJson(baseUrl1, `/api/exams/${createdExamId}/submit`, {
        method: 'POST',
        token: studentToken,
        headers: { 'Idempotency-Key': idempKey },
        body: { answers: {} },
      });
      assert.equal(replayRes.status, 200);
      assert.equal(replayRes.data.idempotentReplay, true);
      assert.equal(replayRes.data.submission.id, createdSubmissionId);

      // Review locked for student while exam window is open
      const lockedReview = await apiJson(baseUrl1, `/api/exams/${createdExamId}/review`, { token: studentToken });
      assert.equal(lockedReview.status, 403);

      // 6. Teacher Submissions & Subjective Evaluation
      const subsList = await apiJson(baseUrl1, `/api/teacher/submissions?examId=${createdExamId}`, {
        token: teacherToken,
      });
      assert.equal(subsList.status, 200);
      assert.equal(subsList.data.submissions.length, 1);

      const evalRes = await apiJson(baseUrl1, `/api/teacher/submissions/${createdSubmissionId}/evaluate`, {
        method: 'PATCH',
        token: teacherToken,
        body: {
          questionGrades: { 'q4c-subj': 4 },
          feedback: { 'q4c-subj': 'Good concise formula' },
        },
      });
      assert.equal(evalRes.status, 200);
      assert.equal(evalRes.data.submission.score, 9);
      assert.equal(evalRes.data.submission.evaluationStatus, 'evaluated');
      assert.equal(evalRes.data.submission.passed, true);

      // 7. Parent Children, Results, and Unauthorized Cross-Parent 403 Rejection
      const parChildren = await apiJson(baseUrl1, '/api/parent/children', { token: parentToken });
      assert.equal(parChildren.status, 200);
      assert.equal(parChildren.data.children.length, 1);
      assert.equal(parChildren.data.children[0].id, 'stu-4c');

      const parResults = await apiJson(baseUrl1, '/api/parent/child/stu-4c/results', { token: parentToken });
      assert.equal(parResults.status, 200);
      assert.equal(parResults.data.results[0].score, 9);

      const crossParentRes = await apiJson(baseUrl1, '/api/parent/child/stu-4c/results', {
        token: otherParentToken,
      });
      assert.equal(crossParentRes.status, 403);

      // 8. Notices, Study Materials, Notifications, Support Tickets, Audits
      const noticeRes = await apiJson(baseUrl1, '/api/notices', {
        method: 'POST',
        token: teacherToken,
        body: { title: 'Phase 4C Notice', content: 'PG notice check', targetAudience: 'All' },
      });
      assert.equal(noticeRes.status, 201);
      createdNoticeId = noticeRes.data.notice.id;

      const matRes = await apiJson(baseUrl1, '/api/teacher/materials', {
        method: 'POST',
        token: teacherToken,
        body: {
          title: 'Algebra Notes',
          subjectId: 'sub-math',
          classId: 'cls-10',
          divisionId: 'div-10a',
          type: 'link',
          url: 'https://example.org/algebra.pdf',
        },
      });
      assert.equal(matRes.status, 201);
      createdMaterialId = matRes.data.material.id;

      const stuMatRes = await apiJson(baseUrl1, '/api/materials', { token: studentToken });
      assert.equal(stuMatRes.status, 200);
      assert.ok(stuMatRes.data.materials.some((m: any) => m.id === createdMaterialId));

      const notifList = await apiJson(baseUrl1, '/api/notifications', { token: studentToken });
      assert.equal(notifList.status, 200);
      assert.ok(notifList.data.notifications.some((n: any) => n.id === 'ntf-4c-1' && n.read === false));

      const notifRead = await apiJson(baseUrl1, '/api/notifications/ntf-4c-1/read', {
        method: 'PATCH',
        token: studentToken,
      });
      assert.equal(notifRead.status, 200);
      assert.equal(notifRead.data.notification.read, true);

      const ticketCreate = await apiJson(baseUrl1, '/api/tickets', {
        method: 'POST',
        token: parentToken,
        body: {
          studentId: 'stu-4c',
          recipientId: 'tch-4c',
          subject: 'Phase 4C Query',
          message: 'Please review question 2 marks.',
        },
      });
      assert.equal(ticketCreate.status, 201);
      createdTicketId = ticketCreate.data.ticket.id;

      const ticketReply = await apiJson(baseUrl1, `/api/tickets/${createdTicketId}/reply`, {
        method: 'POST',
        token: teacherToken,
        body: { message: 'Reviewed and confirmed.' },
      });
      assert.equal(ticketReply.status, 201);
      assert.equal(ticketReply.data.ticket.status, 'In Progress');

      const ticketResolve = await apiJson(baseUrl1, `/api/tickets/${createdTicketId}/status`, {
        method: 'PATCH',
        token: teacherToken,
        body: { status: 'Resolved' },
      });
      assert.equal(ticketResolve.status, 200);
      assert.equal(ticketResolve.data.ticket.status, 'Resolved');

      const loginAudits = await apiJson(baseUrl1, '/api/admin/audits/logins', { token: adminToken });
      assert.equal(loginAudits.status, 200);
      assert.ok(loginAudits.data.logins.length >= 5);

      const cheatingAudits = await apiJson(baseUrl1, '/api/admin/audits/cheating', { token: adminToken });
      assert.equal(cheatingAudits.status, 200);
      assert.ok(cheatingAudits.data.cheatingAudits.length >= 1);

      const stuAuditForbidden = await apiJson(baseUrl1, '/api/admin/audits/logins', { token: studentToken });
      assert.equal(stuAuditForbidden.status, 403);
    } finally {
      await stopServer(s1.proc);
    }

    // 9. Restart Persistence Check: Spawn fresh server #2 against the SAME PostgreSQL DB
    const port2 = await getFreePort();
    const baseUrl2 = `http://127.0.0.1:${port2}`;
    const s2 = spawnPostgresServer(port2, path.join(tempDir, 'nonexistent-on-restart.json'));
    try {
      const health2 = await waitForServerHealth(baseUrl2);
      assert.equal(health2.storageMode, 'postgres');

      const adminLogin2 = await apiJson(baseUrl2, '/api/auth/login', {
        method: 'POST',
        body: { identifier: 'adm.4c', password: TEST_PASS, expectedRole: 'superadmin' },
      });
      assert.equal(adminLogin2.status, 200);
      const adminToken2 = adminLogin2.data.token;

      const teacherLogin2 = await apiJson(baseUrl2, '/api/auth/login', {
        method: 'POST',
        body: { identifier: 'tch.4c', password: TEST_PASS, expectedRole: 'teacher' },
      });
      assert.equal(teacherLogin2.status, 200);
      const teacherToken2 = teacherLogin2.data.token;

      const parentLogin2 = await apiJson(baseUrl2, '/api/auth/login', {
        method: 'POST',
        body: { identifier: 'par.4c', password: TEST_PASS, expectedRole: 'parent' },
      });
      assert.equal(parentLogin2.status, 200);
      const parentToken2 = parentLogin2.data.token;

      const classesAfterRestart = await apiJson(baseUrl2, '/api/classes', { token: adminToken2 });
      assert.ok(classesAfterRestart.data.classes.some((c: any) => c.name === 'Class 8'));

      const qbAfterRestart = await apiJson(baseUrl2, '/api/teacher/question-bank', { token: teacherToken2 });
      assert.ok(qbAfterRestart.data.questions.some((q: any) => q.id === createdQuestionId));

      const subsAfterRestart = await apiJson(baseUrl2, `/api/teacher/submissions?examId=${createdExamId}`, {
        token: teacherToken2,
      });
      assert.equal(subsAfterRestart.data.submissions[0].id, createdSubmissionId);
      assert.equal(subsAfterRestart.data.submissions[0].score, 9);

      const noticesAfterRestart = await apiJson(baseUrl2, '/api/notices', { token: parentToken2 });
      assert.ok(noticesAfterRestart.data.notices.some((n: any) => n.id === createdNoticeId));

      const ticketsAfterRestart = await apiJson(baseUrl2, '/api/tickets', { token: parentToken2 });
      assert.ok(
        ticketsAfterRestart.data.tickets.some((t: any) => t.id === createdTicketId && t.status === 'Resolved')
      );
    } finally {
      await stopServer(s2.proc);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('Transaction rollback prevents partial writes and PostgreSQL startup fails closed on bad DB URL', async () => {
    const pool = new Pool({ connectionString: TEST_PG_URL, ssl: false });
    try {
      await assert.rejects(
        () =>
          withTransaction(pool, async (client) => {
            await client.query(`INSERT INTO classes (id, name, level, archived) VALUES ('cls-rollback-4c', 'Rollback', 7, false)`);
            throw new Error('forced_rollback_4c');
          }),
        /forced_rollback_4c/
      );
      const checkRes = await pool.query(`SELECT id FROM classes WHERE id = 'cls-rollback-4c'`);
      assert.equal(checkRes.rows.length, 0);
    } finally {
      await pool.end();
    }

    // Fail-closed startup test
    const badPort = await getFreePort();
    const failProc = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PORT: String(badPort),
        STORAGE_MODE: 'postgres',
        DATABASE_URL: 'postgresql://postgres@127.0.0.1:1/nonexistent_db',
        PG_SSL: 'false',
        JWT_SECRET,
        NODE_ENV: 'test',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exitCode = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => {
        failProc.kill('SIGKILL');
        resolve(null);
      }, 10000);
      failProc.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.notEqual(exitCode, 0, 'Server must fail closed with non-zero exit when PostgreSQL cannot connect');
  });
});
