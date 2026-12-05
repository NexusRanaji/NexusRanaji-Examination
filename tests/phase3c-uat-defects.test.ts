import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestServer, TestServer } from './helpers/harness.ts';

function isoOffsetMinutes(minutesFromNow: number): string {
  return new Date(Date.now() + minutesFromNow * 60_000).toISOString();
}

describe('Phase 3C Focused UAT Defect Remediation Suite', () => {
  const prevDbUrl = process.env.DATABASE_URL;
  let server: TestServer;
  let adminToken: string;
  let teacherToken: string;
  let student10AToken: string;
  let parentToken: string;
  let student10BToken: string;
  let student9AToken: string;

  before(async () => {
    process.env.DATABASE_URL = '';
    server = await startTestServer({ DATABASE_URL: '' });
    adminToken = (await server.login('admin', 'Admin@Nexus2026', 'superadmin')).token;
    teacherToken = (await server.login('teacher.demo', 'Teacher@Nexus2026', 'teacher')).token;
    student10AToken = (await server.login('student.demo', 'Student@Nexus2026', 'student')).token;
    parentToken = (await server.login('parent.demo', 'Parent@Nexus2026', 'parent')).token;

    const ts = Date.now();
    const s10b = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `P3C Student 10B ${ts}`,
        role: 'student',
        classId: 'cls-10',
        divisionId: 'div-10b',
        rollNo: `3C10B-${ts.toString().slice(-4)}`,
        password: 'Stu10B@Pass2026',
      }),
    });
    assert.equal(s10b.status, 201);
    student10BToken = (await server.login(s10b.body.username, 'Stu10B@Pass2026', 'student')).token;

    const s9a = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `P3C Student 9A ${ts}`,
        role: 'student',
        classId: 'cls-9',
        divisionId: 'div-9a',
        rollNo: `3C9A-${ts.toString().slice(-4)}`,
        password: 'Stu9A@Pass2026',
      }),
    });
    assert.equal(s9a.status, 201);
    student9AToken = (await server.login(s9a.body.username, 'Stu9A@Pass2026', 'student')).token;
  });

  after(async () => {
    await server.stop();
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
  });

  test('DEF-01: Superadmin exam management endpoints, non-Superadmin RBAC, and AdminDashboard UI wiring', async () => {
    // Superadmin can list, create, publish, and cancel exams
    const listRes = await server.request('/api/teacher/exams', {
      headers: server.authHeaders(adminToken),
    });
    assert.equal(listRes.status, 200);
    assert.ok(Array.isArray(listRes.body.exams));

    const createRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        title: `P3C Admin Exam ${Date.now()}`,
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        status: 'draft',
        durationMinutes: 20,
        startTime: isoOffsetMinutes(-5),
        endTime: isoOffsetMinutes(60),
        questions: [
          {
            id: 'q-def01',
            text: 'Admin created question',
            type: 'single',
            options: [{ id: 'a', text: 'Yes' }, { id: 'b', text: 'No' }],
            correctAnswer: 'a',
            points: 5,
          },
        ],
      }),
    });
    assert.equal(createRes.status, 201);
    const examId = createRes.body.exam.id;

    const pubRes = await server.request(`/api/teacher/exams/${examId}/publish`, {
      method: 'POST',
      headers: server.authHeaders(adminToken),
    });
    assert.equal(pubRes.status, 200);
    assert.equal(pubRes.body.exam.status, 'published');

    const cancelRes = await server.request(`/api/teacher/exams/${examId}`, {
      method: 'PUT',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({ status: 'cancelled' }),
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.body.exam.status, 'cancelled');

    // Student & parent cannot access exam management endpoints
    assert.equal((await server.request('/api/teacher/exams', { headers: server.authHeaders(student10AToken) })).status, 403);
    assert.equal((await server.request('/api/teacher/exams', { headers: server.authHeaders(parentToken) })).status, 403);

    // Teacher exam creation remains functional
    const tCreate = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: `P3C Teacher Exam ${Date.now()}`,
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        status: 'published',
        durationMinutes: 15,
        startTime: isoOffsetMinutes(-5),
        endTime: isoOffsetMinutes(60),
        questions: [
          {
            id: 'q-t-1',
            text: 'Teacher Q',
            type: 'single',
            options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }],
            correctAnswer: 'a',
            points: 5,
          },
        ],
      }),
    });
    assert.equal(tCreate.status, 201);

    // Verify AdminDashboard and Sidebar wire the exams tab
    const adminSrc = fs.readFileSync(path.resolve('src/components/admin/AdminDashboard.tsx'), 'utf8');
    assert.ok(adminSrc.includes("activeTab === 'exams'"));
    assert.ok(adminSrc.includes('ExamBuilderModal'));
    const sidebarSrc = fs.readFileSync(path.resolve('src/components/navigation/Sidebar.tsx'), 'utf8');
    assert.ok(sidebarSrc.includes("id: 'exams'"));
  });

  test('DEF-02: /api/student/profile resolves authoritative className and divisionName for 10-A, 10-B, and 9-A', async () => {
    const p10a = await server.request('/api/student/profile', { headers: server.authHeaders(student10AToken) });
    assert.equal(p10a.status, 200);
    assert.equal(p10a.body.student.classId, 'cls-10');
    assert.equal(p10a.body.student.divisionId, 'div-10a');
    assert.ok(p10a.body.student.className);
    assert.match(p10a.body.student.divisionName, /A/i);

    const p10b = await server.request('/api/student/profile', { headers: server.authHeaders(student10BToken) });
    assert.equal(p10b.status, 200);
    assert.equal(p10b.body.student.classId, 'cls-10');
    assert.equal(p10b.body.student.divisionId, 'div-10b');
    assert.match(p10b.body.student.divisionName, /B/i);

    const p9a = await server.request('/api/student/profile', { headers: server.authHeaders(student9AToken) });
    assert.equal(p9a.status, 200);
    assert.equal(p9a.body.student.classId, 'cls-9');
    assert.equal(p9a.body.student.divisionId, 'div-9a');
    assert.match(p9a.body.student.className, /9/);
    assert.match(p9a.body.student.divisionName, /A/i);

    // StudentDashboard reads studentProfile?.student?.className / divisionName without hardcoded Standard 10 · Division A fallback
    const stuDashSrc = fs.readFileSync(path.resolve('src/components/student/StudentDashboard.tsx'), 'utf8');
    assert.ok(stuDashSrc.includes('studentProfile?.student?.className'));
    assert.ok(stuDashSrc.includes('studentProfile?.student?.divisionName'));
    assert.equal(stuDashSrc.includes("|| 'Standard 10'"), false);
    assert.equal(stuDashSrc.includes("|| 'Division A'"), false);
  });

  test('DEF-03: Content-Security-Policy includes narrow worker-src self blob: while preserving restrictive directives', async () => {
    const res = await fetch(`${server.baseUrl}/healthz`);
    assert.equal(res.status, 200);
    const csp = res.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("worker-src 'self' blob:;"), `Expected worker-src 'self' blob:; in CSP, got: ${csp}`);
    assert.ok(csp.includes("default-src 'self' data: blob:;"));
    assert.ok(csp.includes("script-src 'self' 'unsafe-inline' 'unsafe-eval';"));
    assert.equal(csp.includes('worker-src *'), false);
  });

  test('DEF-04: MCQ option editing preserves empty rows during edit and rejects empty options on save', async () => {
    // ExamBuilderModal preserves raw options array instead of safeOptionsArray during edit and validates empty options on save
    const builderSrc = fs.readFileSync(path.resolve('src/components/teacher/ExamBuilderModal.tsx'), 'utf8');
    assert.equal(builderSrc.includes('const qOptions = safeOptionsArray(q.options);'), false);
    assert.ok(builderSrc.includes('contains an empty option'));

    // Server rejects empty option on save (400)
    const emptyOptRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: 'Empty Option Rejected',
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        durationMinutes: 15,
        startTime: isoOffsetMinutes(-5),
        endTime: isoOffsetMinutes(60),
        questions: [
          {
            id: 'q-empty-opt',
            text: 'Question with cleared option',
            type: 'single',
            options: [{ id: 'a', text: 'Option A' }, { id: 'b', text: '' }],
            correctAnswer: 'a',
            points: 5,
          },
        ],
      }),
    });
    assert.equal(emptyOptRes.status, 400);

    // Valid replacement option saves cleanly (201)
    const validOptRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: 'Valid Replacement Option',
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        durationMinutes: 15,
        startTime: isoOffsetMinutes(-5),
        endTime: isoOffsetMinutes(60),
        questions: [
          {
            id: 'q-valid-opt',
            text: 'Question with replaced option',
            type: 'single',
            options: [{ id: 'a', text: 'Option A' }, { id: 'b', text: 'Replacement B' }],
            correctAnswer: 'b',
            points: 5,
          },
        ],
      }),
    });
    assert.equal(validOptRes.status, 201);
  });
});
