import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, ChildProcess } from 'node:child_process';
import bcrypt from 'bcryptjs';
import { Pool } from 'pg';
import { MigrationTracker, withTransaction } from '../server/postgres/index.ts';
import { PostgresAdapter } from '../server/postgres/adapter.ts';
import { getFreePort } from './helpers/harness.ts';

const PHASE4E_DB_NAME = 'nexus_ranaji_phase4e_test';
const PHASE4E_PG_URL = process.env.PHASE4E_DATABASE_URL || `postgresql://postgres@localhost:5432/${PHASE4E_DB_NAME}`;
const TEST_PASS = 'Phase4ePass!123';
const JWT_SECRET = 'phase4e-test-jwt-secret-at-least-32-chars-long';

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

function spawnServer(
  mode: 'postgres' | 'json',
  port: number,
  dbFile: string
): { proc: ChildProcess; getLogs: () => string } {
  let logs = '';
  const env: Record<string, string> = {
    ...process.env as Record<string, string>,
    PORT: String(port),
    STORAGE_MODE: mode,
    DB_FILE: dbFile,
    JWT_SECRET,
    NODE_ENV: 'test',
  };
  if (mode === 'postgres') {
    env.DATABASE_URL = PHASE4E_PG_URL;
    env.PG_SSL = 'false';
  }
  const proc = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: process.cwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout?.on('data', (c) => { logs += c.toString(); });
  proc.stderr?.on('data', (c) => { logs += c.toString(); });
  return { proc, getLogs: () => logs };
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

async function seedPhase4eDatabase(): Promise<void> {
  const pool = new Pool({ connectionString: PHASE4E_PG_URL, ssl: false });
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
    await adapter.initialize({ DATABASE_URL: PHASE4E_PG_URL, PG_SSL: 'false' });
    const repos = adapter.repositories;
    const passHash = bcrypt.hashSync(TEST_PASS, 6);
    const nowIso = new Date().toISOString();

    await repos.academicStructure.createAcademicYear({ id: 'ay-4e', name: '2026-2027', isCurrent: true });
    await repos.academicStructure.createClass({ id: 'cls-10', name: 'Class 10', level: 10, archived: false });
    await repos.academicStructure.createClass({ id: 'cls-9', name: 'Class 9', level: 9, archived: false });
    await repos.academicStructure.createDivision({ id: 'div-10a', classId: 'cls-10', name: 'A', roomNumber: '101', archived: false });
    await repos.academicStructure.createDivision({ id: 'div-9a', classId: 'cls-9', name: 'A', roomNumber: '102', archived: false });
    await repos.academicStructure.createSubject({ id: 'sub-math', name: 'Mathematics', code: 'MATH10', icon: 'calculator' });
    await repos.academicStructure.addClassSubject('cls-10', 'sub-math');

    await repos.userAuth.createUser({
      id: 'adm-4e', name: 'Phase4E Admin', username: 'adm.4e', email: 'adm4e@nexus.test',
      role: 'superadmin', passwordHash: passHash, mustChangePassword: false, bonusPoints: 0, createdAt: nowIso,
    });
    await repos.userAuth.createUser({
      id: 'tch-4e', name: 'Phase4E Teacher', username: 'tch.4e', email: 'tch4e@nexus.test',
      role: 'teacher', employeeId: 'EMP-4E-1', passwordHash: passHash, mustChangePassword: false, bonusPoints: 0, createdAt: nowIso,
    });
    await repos.userAuth.addTeacherAssignment({ teacherId: 'tch-4e', classId: 'cls-10', divisionId: 'div-10a', subjectId: 'sub-math' });

    await repos.userAuth.createUser({
      id: 'stu-4e', name: 'Phase4E Student', username: 'stu.4e', email: 'stu4e@nexus.test',
      role: 'student', rollNo: '4E-101', classId: 'cls-10', divisionId: 'div-10a',
      passwordHash: passHash, mustChangePassword: false, bonusPoints: 100, createdAt: nowIso,
    });
    await repos.userAuth.createUser({
      id: 'stu-9-4e', name: 'Class 9 Student', username: 'stu9.4e', email: 'stu94e@nexus.test',
      role: 'student', rollNo: '4E-901', classId: 'cls-9', divisionId: 'div-9a',
      passwordHash: passHash, mustChangePassword: false, bonusPoints: 100, createdAt: nowIso,
    });
    await repos.userAuth.createUser({
      id: 'par-4e', name: 'Phase4E Parent', username: 'par.4e', email: 'par4e@nexus.test',
      role: 'parent', phone: '9876500001', passwordHash: passHash, mustChangePassword: false, bonusPoints: 0, createdAt: nowIso,
    });
    await repos.userAuth.linkParentChild('par-4e', 'stu-4e');
  } finally {
    await pool.end();
  }
}

describe('Phase 4E: Full Route Parity & Secondary Admin/Roster PostgreSQL Integration', () => {
  test('All secondary persistent routes work end-to-end in PostgreSQL mode, enforce RBAC, and survive restart', async () => {
    await seedPhase4eDatabase();

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-phase4e-'));
    const port1 = await getFreePort();
    const baseUrl1 = `http://127.0.0.1:${port1}`;
    const s1 = spawnServer('postgres', port1, path.join(tempDir, 'unused-1.json'));

    let uploadedFilename = '';
    let createdClassId = '';
    let createdDivId = '';
    let createdCredId = '';
    let createdRosterStudId = '';
    let createdExamId = '';
    let createdQbId = '';
    let createdTicketId = '';

    try {
      const h1 = await waitForHealth(baseUrl1);
      assert.equal(h1.storageMode, 'postgres', s1.getLogs());

      const admLogin = await apiJson(baseUrl1, '/api/auth/login', {
        method: 'POST', body: { identifier: 'adm.4e', password: TEST_PASS, expectedRole: 'superadmin' },
      });
      const admTok = admLogin.data.token;
      const tchLogin = await apiJson(baseUrl1, '/api/auth/login', {
        method: 'POST', body: { identifier: 'tch.4e', password: TEST_PASS, expectedRole: 'teacher' },
      });
      const tchTok = tchLogin.data.token;
      const stuLogin = await apiJson(baseUrl1, '/api/auth/login', {
        method: 'POST', body: { identifier: 'stu.4e', password: TEST_PASS, expectedRole: 'student' },
      });
      const stuTok = stuLogin.data.token;
      const parLogin = await apiJson(baseUrl1, '/api/auth/login', {
        method: 'POST', body: { identifier: 'par.4e', password: TEST_PASS, expectedRole: 'parent' },
      });
      const parTok = parLogin.data.token;

      // 1. Storage upload (private), fetch, and cross-teacher delete rejection
      const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
      const upRes = await apiJson(baseUrl1, '/api/storage/upload', {
        method: 'POST', token: admTok,
        body: { filename: 'phase4e_diag', contentType: 'image/png', base64Data: png1x1, isPrivate: true },
      });
      assert.equal(upRes.status, 201);
      uploadedFilename = upRes.data.filename;
      const crossDelFile = await apiJson(baseUrl1, `/api/storage/files/${uploadedFilename}`, {
        method: 'DELETE', token: tchTok,
      });
      assert.equal(crossDelFile.status, 403);

      // 2. Academic Structure PUT/DELETE (class, division, subject) & teacher assignment
      const cNew = await apiJson(baseUrl1, '/api/admin/classes', {
        method: 'POST', token: admTok, body: { name: 'Class 7', level: 7 },
      });
      assert.equal(cNew.status, 201);
      createdClassId = cNew.data.class.id;
      const cUpd = await apiJson(baseUrl1, `/api/admin/classes/${createdClassId}`, {
        method: 'PUT', token: admTok, body: { name: 'Class 7 Updated', level: 7 },
      });
      assert.equal(cUpd.status, 200);
      assert.equal(cUpd.data.class.name, 'Class 7 Updated');

      const dNew = await apiJson(baseUrl1, '/api/admin/divisions', {
        method: 'POST', token: admTok, body: { classId: createdClassId, name: 'B', roomNumber: '702' },
      });
      assert.equal(dNew.status, 201);
      createdDivId = dNew.data.division.id;
      const dUpd = await apiJson(baseUrl1, `/api/admin/divisions/${createdDivId}`, {
        method: 'PUT', token: admTok, body: { name: 'B1', roomNumber: '703' },
      });
      assert.equal(dUpd.status, 200);
      assert.equal(dUpd.data.division.name, 'B1');

      const subNew = await apiJson(baseUrl1, '/api/admin/subjects', {
        method: 'POST', token: admTok, body: { name: 'Geography', code: 'GEO10' },
      });
      assert.equal(subNew.status, 201);
      const subDel = await apiJson(baseUrl1, `/api/admin/subjects/${subNew.data.subject.id}`, {
        method: 'DELETE', token: admTok,
      });
      assert.equal(subDel.status, 200);

      // 3. Admin credentials CRUD, bulk, reset-password, users directory
      const credCreate = await apiJson(baseUrl1, '/api/admin/create-credential', {
        method: 'POST', token: admTok,
        body: { name: 'Bulk Target Student', role: 'student', classId: 'cls-10', divisionId: 'div-10a', rollNo: '4E-102' },
      });
      assert.equal(credCreate.status, 201);
      createdCredId = credCreate.data.user.id;

      const credEdit = await apiJson(baseUrl1, `/api/admin/credentials/${createdCredId}`, {
        method: 'PUT', token: admTok, body: { name: 'Bulk Target Student Edited' },
      });
      assert.equal(credEdit.status, 200);
      assert.equal(credEdit.data.user.name, 'Bulk Target Student Edited');

      const credReset = await apiJson(baseUrl1, `/api/admin/credentials/${createdCredId}/reset-password`, {
        method: 'POST', token: admTok, body: { newPassword: 'NewResetPass!99' },
      });
      assert.equal(credReset.status, 200);

      const bulkRes = await apiJson(baseUrl1, '/api/admin/credentials/bulk', {
        method: 'POST', token: admTok,
        body: {
          users: [
            { name: 'Bulk Stu One', role: 'student', className: 'Class 10', divisionName: 'A', rollNo: '4E-103' },
            { name: '', role: 'student' }, // invalid row reported in skippedDuplicates
          ],
        },
      });
      assert.equal(bulkRes.status, 201);
      assert.equal(bulkRes.data.importedCount, 1);
      assert.equal(bulkRes.data.skippedDuplicates.length, 1);

      const dirRes = await apiJson(baseUrl1, '/api/admin/credentials', { token: admTok });
      assert.equal(dirRes.status, 200);
      assert.ok(dirRes.data.users.some((u: any) => u.id === createdCredId));

      // 4. Teacher Roster CRUD & cross-class 403 boundary
      const rosterRes = await apiJson(baseUrl1, '/api/teacher/roster', { token: tchTok });
      assert.equal(rosterRes.status, 200);
      assert.ok(!rosterRes.data.students.some((s: any) => s.id === 'stu-9-4e'), 'Teacher must not see Class 9 student');

      const crossClassAdd = await apiJson(baseUrl1, '/api/teacher/students', {
        method: 'POST', token: tchTok,
        body: { name: 'Forbidden Class 9', phone: '9876500099', classId: 'cls-9', divisionId: 'div-9a', rollNo: '999' },
      });
      assert.equal(crossClassAdd.status, 403);

      const rosterAdd = await apiJson(baseUrl1, '/api/teacher/students', {
        method: 'POST', token: tchTok,
        body: { name: 'Roster Student 4E', phone: '9876500088', classId: 'cls-10', divisionId: 'div-10a', rollNo: '4E-104' },
      });
      assert.equal(rosterAdd.status, 201);
      createdRosterStudId = rosterAdd.data.student.id;

      // 5. Question bank PUT + bulk-questions + Exam PUT
      const bulkQ = await apiJson(baseUrl1, '/api/teacher/bulk-questions', {
        method: 'POST', token: tchTok,
        body: {
          questions: [
            { text: '5 + 5 = ?', type: 'single', options: ['9', '10', '11', '12'], correctAnswer: '10', points: 4, classId: 'cls-10', subjectId: 'sub-math' },
          ],
          autoScheduleExam: true,
          examDetails: {
            title: 'Phase 4E Bulk Exam',
            classId: 'cls-10',
            divisionId: 'div-10a',
            subjectId: 'sub-math',
            startTime: new Date(Date.now() - 5 * 60_000).toISOString(),
            endTime: new Date(Date.now() + 60 * 60_000).toISOString(),
            durationMinutes: 30,
            publishNow: true,
          },
        },
      });
      assert.equal(bulkQ.status, 201);
      createdQbId = bulkQ.data.questions[0].id;
      createdExamId = bulkQ.data.exam.id;

      const qbUpd = await apiJson(baseUrl1, `/api/teacher/question-bank/${createdQbId}`, {
        method: 'PUT', token: tchTok, body: { text: '5 + 5 = ? (Updated)' },
      });
      assert.equal(qbUpd.status, 200);

      const exmUpd = await apiJson(baseUrl1, `/api/teacher/exams/${createdExamId}`, {
        method: 'PUT', token: tchTok, body: { title: 'Phase 4E Bulk Exam Updated' },
      });
      assert.equal(exmUpd.status, 200);
      assert.equal(exmUpd.data.exam.title, 'Phase 4E Bulk Exam Updated');

      // 6. Student profile, cheating event (idempotent), submit, reschedule, and delete submission
      const stuProfile = await apiJson(baseUrl1, '/api/student/profile', { token: stuTok });
      assert.equal(stuProfile.status, 200);
      assert.equal(stuProfile.data.student.id, 'stu-4e');

      const cheat1 = await apiJson(baseUrl1, '/api/student/cheating-event', {
        method: 'POST', token: stuTok, body: { examId: createdExamId, eventId: 'evt-4e-1', reason: 'Tab switch' },
      });
      assert.equal(cheat1.status, 200);
      assert.equal(cheat1.data.violationCount, 1);

      const cheatDup = await apiJson(baseUrl1, '/api/student/cheating-event', {
        method: 'POST', token: stuTok, body: { examId: createdExamId, eventId: 'evt-4e-1', reason: 'Tab switch' },
      });
      assert.equal(cheatDup.status, 200);
      assert.equal(cheatDup.data.duplicate, true);
      assert.equal(cheatDup.data.violationCount, 1);

      const subRes = await apiJson(baseUrl1, `/api/exams/${createdExamId}/submit`, {
        method: 'POST', token: stuTok, body: { answers: {} },
      });
      assert.equal(subRes.status, 201);
      const submId = subRes.data.submission.id;

      const reschedRes = await apiJson(baseUrl1, '/api/teacher/reschedule', {
        method: 'POST', token: tchTok, body: { submissionId: submId },
      });
      assert.equal(reschedRes.status, 200);

      // Re-submit and delete submission
      const subRes2 = await apiJson(baseUrl1, `/api/exams/${createdExamId}/submit`, {
        method: 'POST', token: stuTok, body: { answers: {} },
      });
      assert.equal(subRes2.status, 201);
      const delSubRes = await apiJson(baseUrl1, `/api/teacher/submissions/${subRes2.data.submission.id}`, {
        method: 'DELETE', token: tchTok,
      });
      assert.equal(delSubRes.status, 200);

      // 7. Academic rules, standings, parent details & recipients, admin stats, audits, analytics, notifications, tickets DELETE
      const rulesUpd = await apiJson(baseUrl1, '/api/teacher/academic-rules', {
        method: 'PUT', token: admTok,
        body: { standingTiers: [{ id: 'tier-top', name: 'Distinction', minAveragePercentage: 85 }] },
      });
      assert.equal(rulesUpd.status, 200);

      const standingsRes = await apiJson(baseUrl1, '/api/teacher/student-standings', { token: tchTok });
      assert.equal(standingsRes.status, 200);
      assert.ok(standingsRes.data.standings.length >= 1);

      const parDetails = await apiJson(baseUrl1, '/api/parent/children/stu-4e/details', { token: parTok });
      assert.equal(parDetails.status, 200);

      const parRecip = await apiJson(baseUrl1, '/api/parent/recipients?studentId=stu-4e', { token: parTok });
      assert.equal(parRecip.status, 200);
      assert.ok(parRecip.data.recipients.some((r: any) => r.id === 'tch-4e'));

      const statsRes = await apiJson(baseUrl1, '/api/admin/stats', { token: admTok });
      assert.equal(statsRes.status, 200);
      assert.ok(statsRes.data.totalStudents >= 3);

      const analyticsRes = await apiJson(baseUrl1, '/api/admin/reports/school-analytics', { token: admTok });
      assert.equal(analyticsRes.status, 200);
      assert.ok(Array.isArray(analyticsRes.data.cbseGradeDistribution));

      const auditsCombined = await apiJson(baseUrl1, '/api/admin/audits', { token: admTok });
      assert.equal(auditsCombined.status, 200);
      assert.ok(auditsCombined.data.audits.length >= 4);

      const notifCreate = await apiJson(baseUrl1, '/api/notifications', {
        method: 'POST', token: tchTok,
        body: { title: 'Targeted 4E', message: 'Check rules', targetRole: 'student', targetUserId: 'stu-4e' },
      });
      assert.equal(notifCreate.status, 201);

      const tktCreate = await apiJson(baseUrl1, '/api/tickets', {
        method: 'POST', token: parTok,
        body: { studentId: 'stu-4e', recipientId: 'tch-4e', subject: '4E Delete Test', message: 'Test' },
      });
      assert.equal(tktCreate.status, 201);
      createdTicketId = tktCreate.data.ticket.id;
      const tktDel = await apiJson(baseUrl1, `/api/tickets/${createdTicketId}`, { method: 'DELETE', token: parTok });
      assert.equal(tktDel.status, 200);

      // Reset-demo refused in PG mode
      const resetDemoPg = await apiJson(baseUrl1, '/api/system/reset-demo', { method: 'POST', token: admTok });
      assert.equal(resetDemoPg.status, 400);
    } finally {
      await stopServer(s1.proc);
    }

    // 8. Restart Persistence Check (Server #2 with nonexistent JSON file)
    const port2 = await getFreePort();
    const baseUrl2 = `http://127.0.0.1:${port2}`;
    const s2 = spawnServer('postgres', port2, path.join(tempDir, 'nonexistent-4e.json'));
    try {
      const h2 = await waitForHealth(baseUrl2);
      assert.equal(h2.storageMode, 'postgres');

      const admLogin2 = await apiJson(baseUrl2, '/api/auth/login', {
        method: 'POST', body: { identifier: 'adm.4e', password: TEST_PASS, expectedRole: 'superadmin' },
      });
      const admTok2 = admLogin2.data.token;
      const tchLogin2 = await apiJson(baseUrl2, '/api/auth/login', {
        method: 'POST', body: { identifier: 'tch.4e', password: TEST_PASS, expectedRole: 'teacher' },
      });
      const tchTok2 = tchLogin2.data.token;

      const classes2 = await apiJson(baseUrl2, '/api/classes', { token: admTok2 });
      assert.ok(classes2.data.classes.some((c: any) => c.id === createdClassId && c.name === 'Class 7 Updated'));

      const dir2 = await apiJson(baseUrl2, '/api/admin/credentials', { token: admTok2 });
      assert.ok(dir2.data.users.some((u: any) => u.id === createdCredId && u.name === 'Bulk Target Student Edited'));
      assert.ok(dir2.data.users.some((u: any) => u.id === createdRosterStudId));

      const exams2 = await apiJson(baseUrl2, '/api/teacher/exams', { token: tchTok2 });
      assert.ok(exams2.data.exams.some((e: any) => e.id === createdExamId && e.title === 'Phase 4E Bulk Exam Updated'));

      const rules2 = await apiJson(baseUrl2, '/api/teacher/academic-rules', { token: tchTok2 });
      assert.equal(rules2.data.config.standingTiers[0].name, 'Distinction');

      const delFileAdm = await apiJson(baseUrl2, `/api/storage/files/${uploadedFilename}`, {
        method: 'DELETE', token: admTok2,
      });
      assert.equal(delFileAdm.status, 200);
    } finally {
      await stopServer(s2.proc);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('Transaction rollback after injected failure and JSON-mode compatibility for secondary routes', async () => {
    const pool = new Pool({ connectionString: PHASE4E_PG_URL, ssl: false });
    try {
      await assert.rejects(
        () =>
          withTransaction(pool, async (client) => {
            await client.query(`INSERT INTO subjects (id, name, code, icon) VALUES ('sub-rb-4e', 'RollbackSubj', 'RB4E', 'Book')`);
            throw new Error('injected_tx_failure_4e');
          }),
        /injected_tx_failure_4e/
      );
      const check = await pool.query(`SELECT id FROM subjects WHERE id = 'sub-rb-4e'`);
      assert.equal(check.rows.length, 0);
    } finally {
      await pool.end();
    }

    // JSON-mode compatibility test on isolated temp JSON file
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-phase4e-json-'));
    const jsonDb = path.join(tempDir, 'phase4e-json.json');
    fs.copyFileSync(path.resolve(process.cwd(), 'data', 'nexus_school_db.json'), jsonDb);
    const portJ = await getFreePort();
    const baseUrlJ = `http://127.0.0.1:${portJ}`;
    const sj = spawnServer('json', portJ, jsonDb);
    try {
      const hj = await waitForHealth(baseUrlJ);
      assert.equal(hj.storageMode, 'json');

      const admLogin = await apiJson(baseUrlJ, '/api/auth/login', {
        method: 'POST', body: { identifier: 'admin', password: process.env.SEED_ADMIN_PASSWORD || 'Ranaji@2026!', expectedRole: 'superadmin' },
      });
      if (admLogin.status === 200) {
        const statsJ = await apiJson(baseUrlJ, '/api/admin/stats', { token: admLogin.data.token });
        assert.equal(statsJ.status, 200);
        const analyticsJ = await apiJson(baseUrlJ, '/api/admin/reports/school-analytics', { token: admLogin.data.token });
        assert.equal(analyticsJ.status, 200);
      }
      const pubUsers = await apiJson(baseUrlJ, '/api/auth/public-users');
      assert.equal(pubUsers.status, 200);
    } finally {
      await stopServer(sj.proc);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
