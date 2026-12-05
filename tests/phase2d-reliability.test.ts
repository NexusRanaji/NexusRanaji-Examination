import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startTestServer, TestServer } from './helpers/harness.ts';

function isoOffsetMinutes(minutesFromNow: number): string {
  return new Date(Date.now() + minutesFromNow * 60_000).toISOString();
}

describe('Phase 2D Final Reliability, Exam Notifications & Lifecycle Consistency Suite', () => {
  const prevDbUrl = process.env.DATABASE_URL;
  let server: TestServer;
  let adminToken: string;
  let teacherToken: string;
  let studentToken: string;
  let parentToken: string;

  let teacherCls9Token: string;
  let studentCls9Token: string;
  let parentCls9Token: string;
  let studentDiv10BToken: string;

  before(async () => {
    process.env.DATABASE_URL = '';
    server = await startTestServer({ DATABASE_URL: '' });
    adminToken = (await server.login('admin', 'Admin@Nexus2026', 'superadmin')).token;
    teacherToken = (await server.login('teacher.demo', 'Teacher@Nexus2026', 'teacher')).token;
    studentToken = (await server.login('student.demo', 'Student@Nexus2026', 'student')).token;
    parentToken = (await server.login('parent.demo', 'Parent@Nexus2026', 'parent')).token;

    const ts = Date.now();

    // Class 9 teacher, student, and parent for cross-class / cross-family isolation
    const t9Res = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `P2D Cls9 Teacher ${ts}`,
        role: 'teacher',
        password: 'Teacher9@Pass2026',
        assignedSubjects: [{ classId: 'cls-9', divisionId: 'div-9a', subjectId: 'sub-cs' }],
      }),
    });
    assert.equal(t9Res.status, 201);
    teacherCls9Token = (await server.login(t9Res.body.username, 'Teacher9@Pass2026', 'teacher')).token;

    const p9Res = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `P2D Cls9 Parent ${ts}`,
        role: 'parent',
        password: 'Parent9@Pass2026',
      }),
    });
    assert.equal(p9Res.status, 201);
    parentCls9Token = (await server.login(p9Res.body.username, 'Parent9@Pass2026', 'parent')).token;

    const s9Res = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `P2D Cls9 Student ${ts}`,
        role: 'student',
        classId: 'cls-9',
        divisionId: 'div-9a',
        rollNo: `9A-${ts.toString().slice(-4)}`,
        parentId: p9Res.body.user.id,
        password: 'Student9@Pass2026',
      }),
    });
    assert.equal(s9Res.status, 201);
    studentCls9Token = (await server.login(s9Res.body.username, 'Student9@Pass2026', 'student')).token;

    // Class 10 Div-B student for division-level notification scoping
    const s10bRes = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `P2D Div10B Student ${ts}`,
        role: 'student',
        classId: 'cls-10',
        divisionId: 'div-10b',
        rollNo: `10B-${ts.toString().slice(-4)}`,
        password: 'Student10B@Pass2026',
      }),
    });
    assert.equal(s10bRes.status, 201);
    studentDiv10BToken = (await server.login(s10bRes.body.username, 'Student10B@Pass2026', 'student')).token;
  });

  after(async () => {
    await server.stop();
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
  });

  test('1. New published exam notifies only matching class/division students, linked parent, exam teacher, and superadmin', async () => {
    const examTitle = `P2D Div10A Physics ${Date.now()}`;
    const createRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: examTitle,
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        status: 'published',
        durationMinutes: 30,
        startTime: isoOffsetMinutes(-5),
        endTime: isoOffsetMinutes(60),
        questions: [
          {
            id: 'q-p2d-1',
            text: 'Unit of force',
            type: 'single',
            options: [{ id: 'a', text: 'Newton' }, { id: 'b', text: 'Watt' }],
            correctAnswer: 'a',
            points: 10,
          },
        ],
      }),
    });
    assert.equal(createRes.status, 201);
    const examId = createRes.body.exam.id;

    // Eligible student (div-10a) receives notification
    const sNotifs = await server.request('/api/notifications', { headers: server.authHeaders(studentToken) });
    assert.equal(sNotifs.status, 200);
    assert.ok(sNotifs.body.notifications.some((n: any) => n.linkId === examId && n.title.includes('New Exam Published')));

    // Linked parent (parent.demo) sees child's exam notification
    const pNotifs = await server.request('/api/notifications', { headers: server.authHeaders(parentToken) });
    assert.equal(pNotifs.status, 200);
    assert.ok(pNotifs.body.notifications.some((n: any) => n.linkId === examId && n.title.includes('New Exam Published')));

    // Exam teacher receives notification
    const tNotifs = await server.request('/api/notifications', { headers: server.authHeaders(teacherToken) });
    assert.equal(tNotifs.status, 200);
    assert.ok(tNotifs.body.notifications.some((n: any) => n.linkId === examId && n.title.includes('New Exam Published')));

    // Superadmin retains administrative visibility
    const aNotifs = await server.request('/api/notifications', { headers: server.authHeaders(adminToken) });
    assert.equal(aNotifs.status, 200);
    assert.ok(aNotifs.body.notifications.some((n: any) => n.linkId === examId && n.title.includes('New Exam Published')));

    // Out-of-division (div-10b), out-of-class (cls-9 student/teacher), and unlinked parent (parentCls9) do NOT receive it
    const s10bNotifs = await server.request('/api/notifications', { headers: server.authHeaders(studentDiv10BToken) });
    assert.equal(s10bNotifs.body.notifications.some((n: any) => n.linkId === examId), false);

    const s9Notifs = await server.request('/api/notifications', { headers: server.authHeaders(studentCls9Token) });
    assert.equal(s9Notifs.body.notifications.some((n: any) => n.linkId === examId), false);

    const p9Notifs = await server.request('/api/notifications', { headers: server.authHeaders(parentCls9Token) });
    assert.equal(p9Notifs.body.notifications.some((n: any) => n.linkId === examId), false);

    const t9Notifs = await server.request('/api/notifications', { headers: server.authHeaders(teacherCls9Token) });
    assert.equal(t9Notifs.body.notifications.some((n: any) => n.linkId === examId), false);
  });

  test('2. Duplicate notification prevention & user-specific read states', async () => {
    const createRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: `P2D Dedup Exam ${Date.now()}`,
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        status: 'draft',
        durationMinutes: 20,
        startTime: isoOffsetMinutes(60),
        endTime: isoOffsetMinutes(120),
        questions: [
          {
            id: 'q-dedup-1',
            text: 'Q1',
            type: 'single',
            options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }],
            correctAnswer: 'a',
            points: 5,
          },
        ],
      }),
    });
    assert.equal(createRes.status, 201);
    const examId = createRes.body.exam.id;

    // Draft exam should NOT notify students
    const beforePub = await server.request('/api/notifications', { headers: server.authHeaders(studentToken) });
    assert.equal(beforePub.body.notifications.some((n: any) => n.linkId === examId), false);

    // Publish twice -> only 1 published notification per recipient
    assert.equal(
      (await server.request(`/api/teacher/exams/${examId}/publish`, {
        method: 'POST',
        headers: server.authHeaders(teacherToken),
      })).status,
      200
    );
    assert.equal(
      (await server.request(`/api/teacher/exams/${examId}/publish`, {
        method: 'POST',
        headers: server.authHeaders(teacherToken),
      })).status,
      200
    );

    const sList = await server.request('/api/notifications', { headers: server.authHeaders(studentToken) });
    const pubNotifs = sList.body.notifications.filter(
      (n: any) => n.linkId === examId && n.title.includes('New Exam Published')
    );
    assert.equal(pubNotifs.length, 1);
    const notifId = pubNotifs[0].id;

    // Approaching exam notification emitted once across repeated /api/notifications calls
    const approachingBefore = sList.body.notifications.filter(
      (n: any) => n.linkId === examId && n.title.includes('Exam Approaching')
    );
    assert.equal(approachingBefore.length, 1);

    const sList2 = await server.request('/api/notifications', { headers: server.authHeaders(studentToken) });
    const approachingAfter = sList2.body.notifications.filter(
      (n: any) => n.linkId === examId && n.title.includes('Exam Approaching')
    );
    assert.equal(approachingAfter.length, 1);

    // User-specific read state: student marks read; parent still sees unread
    const readRes = await server.request(`/api/notifications/${notifId}/read`, {
      method: 'PATCH',
      headers: server.authHeaders(studentToken),
    });
    assert.equal(readRes.status, 200);
    assert.equal(readRes.body.notification.read, true);

    const pList = await server.request('/api/notifications', { headers: server.authHeaders(parentToken) });
    const pNotif = pList.body.notifications.find((n: any) => n.id === notifId);
    assert.ok(pNotif);
    assert.equal(pNotif.read, false);

    // Unlinked parent cannot mark another student's notification read (403)
    const p9Read = await server.request(`/api/notifications/${notifId}/read`, {
      method: 'PATCH',
      headers: server.authHeaders(parentCls9Token),
    });
    assert.equal(p9Read.status, 403);
  });

  test('3. Cancelled, deleted, schedule-updated, submitted, evaluated, and rescheduled exam notifications + failed operations emit nothing', async () => {
    const beforeCountRes = await server.request('/api/notifications', { headers: server.authHeaders(adminToken) });
    const countBeforeInvalid = beforeCountRes.body.total;

    // Failed exam creation (invalid schedule) must NOT generate notifications
    const invalidCreate = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: 'Invalid Schedule Exam',
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        status: 'published',
        durationMinutes: 20,
        startTime: isoOffsetMinutes(60),
        endTime: isoOffsetMinutes(10), // invalid: end before start
        questions: [],
      }),
    });
    assert.equal(invalidCreate.status, 400);

    // Unauthorized cross-class creation must NOT generate notifications
    const unauthCreate = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherCls9Token),
      body: JSON.stringify({
        title: 'Unauthorized Cls10 Exam',
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        status: 'published',
        durationMinutes: 20,
        startTime: isoOffsetMinutes(-5),
        endTime: isoOffsetMinutes(60),
        questions: [],
      }),
    });
    assert.equal(unauthCreate.status, 403);

    const afterInvalidRes = await server.request('/api/notifications', { headers: server.authHeaders(adminToken) });
    assert.equal(afterInvalidRes.body.total, countBeforeInvalid);

    // Create active exam with subjective question to test submit -> evaluate -> reschedule -> cancel -> delete
    const examRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: `P2D Lifecycle Exam ${Date.now()}`,
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        status: 'published',
        durationMinutes: 30,
        startTime: isoOffsetMinutes(-5),
        endTime: isoOffsetMinutes(60),
        questions: [
          { id: 'q-sub-1', text: 'Explain gravity', type: 'subjective', points: 10 },
        ],
      }),
    });
    assert.equal(examRes.status, 201);
    const examId = examRes.body.exam.id;

    // Schedule change notifies student/parent/teacher/admin
    const updRes = await server.request(`/api/teacher/exams/${examId}`, {
      method: 'PUT',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ endTime: isoOffsetMinutes(90) }),
    });
    assert.equal(updRes.status, 200);

    const sAfterUpd = await server.request('/api/notifications', { headers: server.authHeaders(studentToken) });
    assert.ok(sAfterUpd.body.notifications.some((n: any) => n.linkId === examId && n.title.includes('Exam Schedule Updated')));

    // Student takes & submits exam -> notifies student & teacher (but NOT results yet because subjective is pending_manual)
    assert.equal((await server.request(`/api/exams/${examId}/take`, { headers: server.authHeaders(studentToken) })).status, 200);
    const subRes = await server.request(`/api/exams/${examId}/submit`, {
      method: 'POST',
      headers: server.authHeaders(studentToken),
      body: JSON.stringify({ answers: { 'q-sub-1': 'Mass attracts mass.' }, timeSpentSeconds: 30 }),
    });
    assert.equal(subRes.status, 201);
    const submissionId = subRes.body.submission.id;

    const sAfterSub = await server.request('/api/notifications', { headers: server.authHeaders(studentToken) });
    assert.ok(sAfterSub.body.notifications.some((n: any) => n.linkId === examId && n.title.includes('Exam Submitted')));
    assert.equal(
      sAfterSub.body.notifications.some((n: any) => n.linkId === examId && n.title.includes('Results Available')),
      false
    );

    // Teacher evaluates -> Results Available notification emitted
    const evalRes = await server.request(`/api/teacher/submissions/${submissionId}/evaluate`, {
      method: 'PATCH',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ questionGrades: { 'q-sub-1': 9 } }),
    });
    assert.equal(evalRes.status, 200);

    const sAfterEval = await server.request('/api/notifications', { headers: server.authHeaders(studentToken) });
    assert.ok(sAfterEval.body.notifications.some((n: any) => n.linkId === examId && n.title.includes('Results Available')));

    // Reschedule -> notifies rescheduled student (and not div-10b student)
    const reschRes = await server.request('/api/teacher/reschedule', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ submissionId }),
    });
    assert.equal(reschRes.status, 200);
    const sAfterResch = await server.request('/api/notifications', { headers: server.authHeaders(studentToken) });
    assert.ok(sAfterResch.body.notifications.some((n: any) => n.linkId === examId && n.title.includes('Exam Rescheduled')));

    // Cancel exam -> notifies student & hides from student exam feed & blocks /take
    const cancelRes = await server.request(`/api/teacher/exams/${examId}`, {
      method: 'PUT',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ status: 'cancelled' }),
    });
    assert.equal(cancelRes.status, 200);

    const sExamsAfterCancel = await server.request('/api/student/exams', { headers: server.authHeaders(studentToken) });
    assert.equal(sExamsAfterCancel.body.exams.some((e: any) => e.id === examId), false);
    const takeCancelled = await server.request(`/api/exams/${examId}/take`, { headers: server.authHeaders(studentToken) });
    assert.equal(takeCancelled.status, 403);

    const sAfterCancel = await server.request('/api/notifications', { headers: server.authHeaders(studentToken) });
    assert.ok(sAfterCancel.body.notifications.some((n: any) => n.linkId === examId && n.title.includes('Exam Cancelled')));

    // Delete a published exam -> emits Exam Removed notification
    const pubDelExamRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: `P2D Delete Exam ${Date.now()}`,
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        status: 'published',
        durationMinutes: 15,
        startTime: isoOffsetMinutes(-5),
        endTime: isoOffsetMinutes(60),
        questions: [
          { id: 'qd-1', text: 'Q', type: 'single', options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], correctAnswer: 'a', points: 5 },
        ],
      }),
    });
    assert.equal(pubDelExamRes.status, 201);
    const delExamId = pubDelExamRes.body.exam.id;

    const delRes = await server.request(`/api/teacher/exams/${delExamId}`, {
      method: 'DELETE',
      headers: server.authHeaders(teacherToken),
    });
    assert.equal(delRes.status, 200);
    const sAfterDel = await server.request('/api/notifications', { headers: server.authHeaders(studentToken) });
    assert.ok(sAfterDel.body.notifications.some((n: any) => n.linkId === delExamId && n.title.includes('Exam Removed')));
  });

  test('4. Notifications and per-user read states persist across simulated server restart', async () => {
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-p2d-persist-'));
    const customDbPath = path.join(customDir, 'db.json');
    let s1: TestServer | null = null;
    let s2: TestServer | null = null;

    try {
      s1 = await startTestServer({ DATABASE_URL: '', DB_FILE: customDbPath });
      const t1 = (await s1.login('teacher.demo', 'Teacher@Nexus2026', 'teacher')).token;
      const stu1 = (await s1.login('student.demo', 'Student@Nexus2026', 'student')).token;

      const exRes = await s1.request('/api/teacher/exams', {
        method: 'POST',
        headers: s1.authHeaders(t1),
        body: JSON.stringify({
          title: 'P2D Persistent Notification Exam',
          subjectId: 'sub-phy',
          classId: 'cls-10',
          divisionId: 'div-10a',
          status: 'published',
          durationMinutes: 20,
          startTime: isoOffsetMinutes(-5),
          endTime: isoOffsetMinutes(60),
          questions: [
            { id: 'qp-1', text: 'Q', type: 'single', options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], correctAnswer: 'a', points: 5 },
          ],
        }),
      });
      assert.equal(exRes.status, 201);
      const examId = exRes.body.exam.id;

      const n1Res = await s1.request('/api/notifications', { headers: s1.authHeaders(stu1) });
      const targetNotif = n1Res.body.notifications.find((n: any) => n.linkId === examId);
      assert.ok(targetNotif);

      assert.equal(
        (await s1.request(`/api/notifications/${targetNotif.id}/read`, {
          method: 'PATCH',
          headers: s1.authHeaders(stu1),
        })).status,
        200
      );
      await s1.stop();
      s1 = null;

      s2 = await startTestServer({ DATABASE_URL: '', DB_FILE: customDbPath });
      const stu2 = (await s2.login('student.demo', 'Student@Nexus2026', 'student')).token;
      const par2 = (await s2.login('parent.demo', 'Parent@Nexus2026', 'parent')).token;

      const s2Notifs = await s2.request('/api/notifications', { headers: s2.authHeaders(stu2) });
      const persistedForStu = s2Notifs.body.notifications.find((n: any) => n.id === targetNotif.id);
      assert.ok(persistedForStu);
      assert.equal(persistedForStu.read, true);

      const p2Notifs = await s2.request('/api/notifications', { headers: s2.authHeaders(par2) });
      const persistedForPar = p2Notifs.body.notifications.find((n: any) => n.id === targetNotif.id);
      assert.ok(persistedForPar);
      assert.equal(persistedForPar.read, false);
      await s2.stop();
      s2 = null;
    } finally {
      if (s1) await s1.stop();
      if (s2) await s2.stop();
      fs.rmSync(customDir, { recursive: true, force: true });
    }
  });
});
