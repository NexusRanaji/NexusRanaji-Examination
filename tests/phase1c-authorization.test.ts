import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startTestServer, TestServer } from './helpers/harness.ts';

async function readDbJson(dbPath: string): Promise<any> {
  for (let i = 0; i < 10; i++) {
    try {
      const raw = fs.readFileSync(dbPath, 'utf-8');
      if (raw.trim().length > 0) return JSON.parse(raw);
    } catch {
      // retry if atomic rename is in flight
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return JSON.parse(fs.readFileSync(dbPath, 'utf-8'));
}

// Minimal valid 1x1 transparent PNG in base64
const TINY_PNG_BASE64 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

describe('Phase 1C Authorization & Object-Level Access Control Suite', () => {
  let server: TestServer;
  let adminToken: string;
  let teacherToken: string;
  let studentToken: string;
  let parentToken: string;

  // Synthetic cross-class & cross-family accounts
  let teacherCls9Id: string;
  let teacherCls9Token: string;
  let unassignedTeacherToken: string;
  let student2Cls10Id: string;
  let student2Cls10Token: string;
  let studentCls9Id: string;
  let studentCls9Token: string;
  let parentCls9Id: string;
  let parentCls9Token: string;

  before(async () => {
    server = await startTestServer({ DATABASE_URL: '' });
    adminToken = (await server.login('admin', 'Admin@Nexus2026', 'superadmin')).token;
    teacherToken = (await server.login('teacher.demo', 'Teacher@Nexus2026', 'teacher')).token;
    studentToken = (await server.login('student.demo', 'Student@Nexus2026', 'student')).token;
    parentToken = (await server.login('parent.demo', 'Parent@Nexus2026', 'parent')).token;

    const ts = Date.now();

    // 1. Class-9 Teacher (cannot access Class 10)
    const t9Res = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `Teacher Class9 ${ts}`,
        role: 'teacher',
        password: 'Teacher9@Pass2026',
        assignedSubjects: [{ classId: 'cls-9', divisionId: 'div-9a', subjectId: 'sub-cs' }],
      }),
    });
    assert.equal(t9Res.status, 201);
    teacherCls9Id = t9Res.body.user.id;
    teacherCls9Token = (await server.login(t9Res.body.username, 'Teacher9@Pass2026', 'teacher')).token;

    // 2. Unassigned Teacher (empty assignedSubjects -> fail-closed)
    const tUnRes = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `Unassigned Teacher ${ts}`,
        role: 'teacher',
        password: 'TeacherUn@Pass2026',
        assignedSubjects: [],
      }),
    });
    assert.equal(tUnRes.status, 201);
    unassignedTeacherToken = (await server.login(tUnRes.body.username, 'TeacherUn@Pass2026', 'teacher')).token;

    // 3. Second Student in Class 10 (different family)
    const s2Res = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `Student2 Cls10 ${ts}`,
        role: 'student',
        classId: 'cls-10',
        divisionId: 'div-10a',
        rollNo: `S10-${ts.toString().slice(-4)}`,
        password: 'Student2@Pass2026',
      }),
    });
    assert.equal(s2Res.status, 201);
    student2Cls10Id = s2Res.body.user.id;
    student2Cls10Token = (await server.login(s2Res.body.username, 'Student2@Pass2026', 'student')).token;

    // 4. Class-9 Student + Parent (completely separate class & family)
    const p9Res = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `Parent Cls9 ${ts}`,
        role: 'parent',
        phone: '9111122222',
        password: 'Parent9@Pass2026',
      }),
    });
    assert.equal(p9Res.status, 201);
    parentCls9Id = p9Res.body.user.id;
    parentCls9Token = (await server.login(p9Res.body.username, 'Parent9@Pass2026', 'parent')).token;

    const s9Res = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `Student Cls9 ${ts}`,
        role: 'student',
        classId: 'cls-9',
        divisionId: 'div-9a',
        rollNo: `S9-${ts.toString().slice(-4)}`,
        password: 'Student9@Pass2026',
        parentId: parentCls9Id,
      }),
    });
    assert.equal(s9Res.status, 201);
    studentCls9Id = s9Res.body.user.id;
    studentCls9Token = (await server.login(s9Res.body.username, 'Student9@Pass2026', 'student')).token;
  });

  after(async () => {
    if (server) await server.stop();
  });

  test('AUTHZ-01: Cross-student idempotency key replay cannot leak another student submission', async () => {
    const start = new Date(Date.now() - 60_000).toISOString();
    const end = new Date(Date.now() + 600_000).toISOString();
    const examRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: 'AUTHZ-01 Idempotency Exam',
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        status: 'published',
        startTime: start,
        endTime: end,
        questions: [
          {
            id: 'q-idem-1',
            text: '2 + 2 = ?',
            type: 'single',
            options: [{ id: 'a', text: '4' }, { id: 'b', text: '5' }],
            correctAnswer: 'a',
            points: 10,
          },
        ],
      }),
    });
    assert.equal(examRes.status, 201);
    const examId = examRes.body.exam.id;
    const sharedKey = `shared-idem-key-${Date.now()}`;

    // Student 1 submits with sharedKey and earns 100%
    const sub1 = await server.request(`/api/exams/${examId}/submit`, {
      method: 'POST',
      headers: { ...server.authHeaders(studentToken), 'idempotency-key': sharedKey },
      body: JSON.stringify({ answers: { 'q-idem-1': 'a' } }),
    });
    assert.equal(sub1.status, 201);
    assert.equal(sub1.body.score, 10);

    // Same student replaying same key gets idempotentReplay of own submission
    const replay1 = await server.request(`/api/exams/${examId}/submit`, {
      method: 'POST',
      headers: { ...server.authHeaders(studentToken), 'idempotency-key': sharedKey },
      body: JSON.stringify({ answers: { 'q-idem-1': 'b' } }),
    });
    assert.equal(replay1.status, 200);
    assert.equal(replay1.body.idempotentReplay, true);
    assert.equal(replay1.body.submission.studentId, 'usr-student-demo');

    // Different student using the exact same idempotencyKey MUST NOT receive Student 1's submission
    const sub2 = await server.request(`/api/exams/${examId}/submit`, {
      method: 'POST',
      headers: { ...server.authHeaders(student2Cls10Token), 'idempotency-key': sharedKey },
      body: JSON.stringify({ answers: { 'q-idem-1': 'b' } }),
    });
    assert.equal(sub2.status, 201);
    assert.equal(sub2.body.idempotentReplay, undefined);
    assert.equal(sub2.body.submission.studentId, student2Cls10Id);
    assert.equal(sub2.body.score, 0);
  });

  test('AUTHZ-02: /api/teacher/student-standings rejects student/parent and scopes teachers to assigned classes', async () => {
    const studRes = await server.request('/api/teacher/student-standings', {
      headers: server.authHeaders(studentToken),
    });
    assert.equal(studRes.status, 403);

    const parRes = await server.request('/api/teacher/student-standings', {
      headers: server.authHeaders(parentToken),
    });
    assert.equal(parRes.status, 403);

    // Class-10 teacher only sees Class-10 students (never Class-9 student)
    const t10Res = await server.request('/api/teacher/student-standings', {
      headers: server.authHeaders(teacherToken),
    });
    assert.equal(t10Res.status, 200);
    assert.ok(t10Res.body.leaderboard.every((row: any) => row.classId === 'cls-10'));
    assert.equal(t10Res.body.leaderboard.some((row: any) => row.studentId === studentCls9Id), false);

    // Unassigned teacher sees zero students
    const tUnRes = await server.request('/api/teacher/student-standings', {
      headers: server.authHeaders(unassignedTeacherToken),
    });
    assert.equal(tUnRes.status, 200);
    assert.equal(tUnRes.body.leaderboard.length, 0);

    // Superadmin sees both Class-10 and Class-9 students
    const admRes = await server.request('/api/teacher/student-standings', {
      headers: server.authHeaders(adminToken),
    });
    assert.equal(admRes.status, 200);
    assert.ok(admRes.body.leaderboard.some((row: any) => row.studentId === studentCls9Id));
  });

  test('AUTHZ-03: /api/parent/recipients blocks cross-family studentId IDOR and preserves linked & superadmin access', async () => {
    // Parent cannot query another family's student or nonexistent student
    const otherChild = await server.request(`/api/parent/recipients?studentId=${studentCls9Id}`, {
      headers: server.authHeaders(parentToken),
    });
    assert.equal(otherChild.status, 403);

    const unknownChild = await server.request('/api/parent/recipients?studentId=usr-does-not-exist', {
      headers: server.authHeaders(parentToken),
    });
    assert.equal(unknownChild.status, 403);

    // Parent can query own linked child
    const ownChild = await server.request('/api/parent/recipients?studentId=usr-student-demo', {
      headers: server.authHeaders(parentToken),
    });
    assert.equal(ownChild.status, 200);
    assert.ok(Array.isArray(ownChild.body.recipients) && ownChild.body.recipients.length >= 1);

    // Superadmin can inspect valid child recipients and receives 404 on unknown ID
    const admOk = await server.request(`/api/parent/recipients?studentId=${studentCls9Id}`, {
      headers: server.authHeaders(adminToken),
    });
    assert.equal(admOk.status, 200);
    const adm404 = await server.request('/api/parent/recipients?studentId=usr-does-not-exist', {
      headers: server.authHeaders(adminToken),
    });
    assert.equal(adm404.status, 404);
  });

  test('AUTHZ-04: PUT /api/teacher/exams/:id blocks mass assignment of protected IDs, authorship, and unassigned classes', async () => {
    const createRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: 'AUTHZ-04 Original Exam',
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        questions: [{ id: 'q1', text: 'Q1', type: 'true_false', options: [], correctAnswer: 'opt-true', points: 10 }],
      }),
    });
    assert.equal(createRes.status, 201);
    const exam = createRes.body.exam;

    // Attempt to reassign teacherId or id -> 403
    const tamperId = await server.request(`/api/teacher/exams/${exam.id}`, {
      method: 'PUT',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ id: 'hijacked-id', teacherId: teacherCls9Id }),
    });
    assert.equal(tamperId.status, 403);

    // Attempt to move exam to unassigned cls-9 -> 403
    const tamperClass = await server.request(`/api/teacher/exams/${exam.id}`, {
      method: 'PUT',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ classId: 'cls-9', targetClassId: 'cls-9' }),
    });
    assert.equal(tamperClass.status, 403);

    // Legitimate edit preserves createdAt and authorship even if createdAt is passed
    const legitEdit = await server.request(`/api/teacher/exams/${exam.id}`, {
      method: 'PUT',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: 'AUTHZ-04 Updated Title',
        createdAt: '1999-01-01T00:00:00.000Z',
        teacherName: 'Forged Teacher Name',
      }),
    });
    assert.equal(legitEdit.status, 200);
    assert.equal(legitEdit.body.exam.title, 'AUTHZ-04 Updated Title');
    assert.equal(legitEdit.body.exam.createdAt, exam.createdAt);
    assert.equal(legitEdit.body.exam.teacherId, exam.teacherId);
    assert.equal(legitEdit.body.exam.teacherName, exam.teacherName);

    const db = await readDbJson(server.dbPath);
    const saved = db.exams.find((e: any) => e.id === exam.id);
    assert.equal(saved.teacherId, exam.teacherId);
    assert.equal(saved.classId, 'cls-10');
  });

  test('AUTHZ-05: Teacher ownership & class boundaries enforced across review, question bank, submissions, reschedule, materials, notices, tickets, storage', async () => {
    // 1. Exam review cross-class/cross-teacher blocked; parent cross-family blocked
    const cls9ExamRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherCls9Token),
      body: JSON.stringify({
        title: 'Class 9 Exam for AUTHZ-05',
        subjectId: 'sub-cs',
        classId: 'cls-9',
        divisionId: 'div-9a',
        status: 'published',
        startTime: new Date(Date.now() - 60_000).toISOString(),
        endTime: new Date(Date.now() + 600_000).toISOString(),
        questions: [{ id: 'q9-1', text: 'Bit?', type: 'true_false', options: [], correctAnswer: 'opt-true', points: 10 }],
      }),
    });
    assert.equal(cls9ExamRes.status, 201);
    const cls9ExamId = cls9ExamRes.body.exam.id;

    const s9Submit = await server.request(`/api/exams/${cls9ExamId}/submit`, {
      method: 'POST',
      headers: server.authHeaders(studentCls9Token),
      body: JSON.stringify({ answers: { 'q9-1': 'opt-true' } }),
    });
    assert.equal(s9Submit.status, 201);
    const cls9SubmId = s9Submit.body.submission.id;

    assert.equal((await server.request(`/api/exams/${cls9ExamId}/review`, { headers: server.authHeaders(teacherToken) })).status, 403);
    assert.equal((await server.request(`/api/exams/${cls9ExamId}/review?studentId=${studentCls9Id}`, { headers: server.authHeaders(parentToken) })).status, 403);
    assert.equal((await server.request(`/api/exams/${cls9ExamId}/review`, { headers: server.authHeaders(teacherCls9Token) })).status, 200);

    // 2. Question Bank & atomic bulk question validation
    const dbBeforeQb = await readDbJson(server.dbPath);
    const qbCountBefore = dbBeforeQb.questionBank.length;

    const forbiddenQbCreate = await server.request('/api/teacher/question-bank', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ text: 'Cross class Q', options: ['A', 'B'], correctAnswer: 'A', classId: 'cls-9' }),
    });
    assert.equal(forbiddenQbCreate.status, 403);

    const atomicBulkFail = await server.request('/api/teacher/bulk-questions', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        questions: [
          { text: 'Valid Cls10 Q', classId: 'cls-10', options: ['A', 'B'], correctAnswer: 'A' },
          { text: 'Forbidden Cls9 Q', classId: 'cls-9', options: ['A', 'B'], correctAnswer: 'A' },
        ],
      }),
    });
    assert.equal(atomicBulkFail.status, 403);

    const t9QCreate = await server.request('/api/teacher/question-bank', {
      method: 'POST',
      headers: server.authHeaders(teacherCls9Token),
      body: JSON.stringify({ text: 'Cls9 Owned Q', options: ['A', 'B'], correctAnswer: 'A', classId: 'cls-9' }),
    });
    assert.equal(t9QCreate.status, 201);
    const t9QId = t9QCreate.body.question.id;

    assert.equal((await server.request(`/api/teacher/question-bank/${t9QId}`, { method: 'DELETE', headers: server.authHeaders(teacherToken) })).status, 403);
    const dbAfterQb = await readDbJson(server.dbPath);
    assert.equal(dbAfterQb.questionBank.length, qbCountBefore + 1);

    // 3. Submission deletion & Reschedule cross-teacher blocked (DB unchanged)
    assert.equal((await server.request(`/api/teacher/submissions/${cls9SubmId}`, { method: 'DELETE', headers: server.authHeaders(teacherToken) })).status, 403);
    assert.equal(
      (await server.request('/api/teacher/reschedule', {
        method: 'POST',
        headers: server.authHeaders(teacherToken),
        body: JSON.stringify({ submissionId: cls9SubmId, studentId: studentCls9Id, examId: cls9ExamId }),
      })).status,
      403
    );
    const dbAfterSubmAttempt = await readDbJson(server.dbPath);
    assert.ok(dbAfterSubmAttempt.submissions.some((s: any) => s.id === cls9SubmId));

    // 4. Teacher materials cross-class POST & cross-teacher DELETE blocked
    assert.equal(
      (await server.request('/api/teacher/materials', {
        method: 'POST',
        headers: server.authHeaders(teacherToken),
        body: JSON.stringify({
          title: 'Forbidden Cls9 Mat',
          subjectId: 'sub-cs',
          classId: 'cls-9',
          divisionId: 'div-9a',
          url: 'https://example.com/cls9.pdf',
        }),
      })).status,
      403
    );
    const t9Mat = await server.request('/api/teacher/materials', {
      method: 'POST',
      headers: server.authHeaders(teacherCls9Token),
      body: JSON.stringify({
        title: 'Owned Cls9 Mat',
        subjectId: 'sub-cs',
        classId: 'cls-9',
        divisionId: 'div-9a',
        url: 'https://example.com/owned-cls9.pdf',
      }),
    });
    assert.equal(t9Mat.status, 201);
    assert.equal((await server.request(`/api/teacher/materials/${t9Mat.body.material.id}`, { method: 'DELETE', headers: server.authHeaders(teacherToken) })).status, 403);

    // 5. Notice delete by non-author teacher blocked
    const t9Notice = await server.request('/api/notices', {
      method: 'POST',
      headers: server.authHeaders(teacherCls9Token),
      body: JSON.stringify({ title: 'T9 Notice', content: 'Content', targetAudience: 'All' }),
    });
    assert.equal(t9Notice.status, 201);
    assert.equal((await server.request(`/api/notices/${t9Notice.body.notice.id}`, { method: 'DELETE', headers: server.authHeaders(teacherToken) })).status, 403);
    assert.equal((await server.request(`/api/notices/${t9Notice.body.notice.id}`, { method: 'DELETE', headers: server.authHeaders(teacherCls9Token) })).status, 200);

    // 6. Ticket status update blocked for non-recipient teacher
    const ticketCreate = await server.request('/api/tickets', {
      method: 'POST',
      headers: server.authHeaders(parentCls9Token),
      body: JSON.stringify({
        studentId: studentCls9Id,
        recipientId: teacherCls9Id,
        subject: 'Cls9 Query',
        message: 'Question about CS module',
      }),
    });
    assert.equal(ticketCreate.status, 201);
    const ticketId = ticketCreate.body.ticket.id;

    assert.equal(
      (await server.request(`/api/tickets/${ticketId}/status`, {
        method: 'PATCH',
        headers: server.authHeaders(teacherToken),
        body: JSON.stringify({ status: 'Resolved' }),
      })).status,
      403
    );
    assert.equal(
      (await server.request(`/api/tickets/${ticketId}/status`, {
        method: 'PATCH',
        headers: server.authHeaders(teacherCls9Token),
        body: JSON.stringify({ status: 'In Progress' }),
      })).status,
      200
    );

    // 7. Storage delete blocked for non-uploader teacher, allowed for uploader teacher
    const upRes = await server.request('/api/storage/upload', {
      method: 'POST',
      headers: server.authHeaders(teacherCls9Token),
      body: JSON.stringify({ filename: 'cls9-diagram', contentType: 'image/png', base64Data: TINY_PNG_BASE64 }),
    });
    assert.equal(upRes.status, 201);
    const uploadedName = upRes.body.filename;
    assert.equal((await server.request(`/api/storage/files/${uploadedName}`, { method: 'DELETE', headers: server.authHeaders(teacherToken) })).status, 403);
    assert.equal((await server.request(`/api/storage/files/${uploadedName}`, { method: 'DELETE', headers: server.authHeaders(teacherCls9Token) })).status, 200);
  });

  test('AUTHZ-06: Empty-assignment teachers fail closed and parent-child mutations cannot cross assigned class boundaries', async () => {
    // Empty-assignment teacher cannot view roster students or create/edit/delete students or exams
    const roster = await server.request('/api/teacher/roster', { headers: server.authHeaders(unassignedTeacherToken) });
    assert.equal(roster.status, 200);
    assert.equal(roster.body.students.length, 0);
    assert.equal(roster.body.parents.length, 0);

    assert.equal(
      (await server.request('/api/teacher/students', {
        method: 'POST',
        headers: server.authHeaders(unassignedTeacherToken),
        body: JSON.stringify({ name: 'Blocked', phone: '9000011111', classId: 'cls-10', divisionId: 'div-10a' }),
      })).status,
      403
    );
    assert.equal(
      (await server.request('/api/teacher/parents', {
        method: 'POST',
        headers: server.authHeaders(unassignedTeacherToken),
        body: JSON.stringify({ name: 'Blocked Parent', phone: '9000022222', studentIds: ['usr-student-demo'] }),
      })).status,
      403
    );
    assert.equal(
      (await server.request(`/api/teacher/users/${studentCls9Id}`, {
        method: 'PUT',
        headers: server.authHeaders(unassignedTeacherToken),
        body: JSON.stringify({ name: 'Hack' }),
      })).status,
      403
    );

    // Orphan parent cannot be edited or deleted by any teacher
    const orphanRes = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({ name: `Orphan Parent ${Date.now()}`, role: 'parent', phone: '9000033333' }),
    });
    assert.equal(orphanRes.status, 201);
    const orphanId = orphanRes.body.user.id;
    assert.equal(
      (await server.request(`/api/teacher/users/${orphanId}`, {
        method: 'PUT',
        headers: server.authHeaders(teacherToken),
        body: JSON.stringify({ name: 'Hijacked Orphan' }),
      })).status,
      403
    );
    assert.equal((await server.request(`/api/teacher/users/${orphanId}`, { method: 'DELETE', headers: server.authHeaders(teacherToken) })).status, 403);

    // Multi-child parent spanning cls-10 and cls-9: cls-10 teacher cannot unlink cls-9 child or delete the shared parent
    const sharedParRes = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({ name: `Shared Family Parent ${Date.now()}`, role: 'parent', phone: '9000044444' }),
    });
    assert.equal(sharedParRes.status, 201);
    const sharedParId = sharedParRes.body.user.id;

    const c10Res = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({ name: 'Sibling C10', role: 'student', classId: 'cls-10', divisionId: 'div-10a', rollNo: 'MC10', parentId: sharedParId }),
    });
    const c9Res = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({ name: 'Sibling C9', role: 'student', classId: 'cls-9', divisionId: 'div-9a', rollNo: 'MC9', parentId: sharedParId }),
    });
    assert.equal(c10Res.status, 201);
    assert.equal(c9Res.status, 201);

    const unlinkOutOfScope = await server.request(`/api/teacher/users/${sharedParId}`, {
      method: 'PUT',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ childrenIds: [c10Res.body.user.id] }),
    });
    assert.equal(unlinkOutOfScope.status, 403);

    const deleteSharedParent = await server.request(`/api/teacher/users/${sharedParId}`, {
      method: 'DELETE',
      headers: server.authHeaders(teacherToken),
    });
    assert.equal(deleteSharedParent.status, 403);

    const dbCheck = await readDbJson(server.dbPath);
    const savedShared = dbCheck.users.find((u: any) => u.id === sharedParId);
    assert.ok(savedShared && savedShared.childrenIds.includes(c9Res.body.user.id));
  });

  test('AUTHZ-07: Answer saving and cheating events enforce exam eligibility and corroborate proctoring server-side', async () => {
    const draftExamRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: 'AUTHZ-07 Draft Exam',
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        status: 'draft',
        questions: [{ id: 'qd-1', text: 'Draft Q', type: 'true_false', options: [], correctAnswer: 'opt-true', points: 10 }],
      }),
    });
    assert.equal(draftExamRes.status, 201);
    const draftId = draftExamRes.body.exam.id;

    const liveExamRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: 'AUTHZ-07 Proctoring Test',
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        status: 'published',
        startTime: new Date(Date.now() - 60_000).toISOString(),
        endTime: new Date(Date.now() + 600_000).toISOString(),
        questions: [{ id: 'qp-1', text: 'Q', type: 'true_false', options: [], correctAnswer: 'opt-true', points: 10 }],
      }),
    });
    assert.equal(liveExamRes.status, 201);
    const liveId = liveExamRes.body.exam.id;

    // Draft, nonexistent, and other-class exams rejected for saving answers & cheating events
    assert.equal(
      (await server.request(`/api/exams/${draftId}/attempt/answers`, {
        method: 'PUT',
        headers: server.authHeaders(studentToken),
        body: JSON.stringify({ answers: { q1: 'x' } }),
      })).status,
      403
    );
    assert.equal(
      (await server.request('/api/exams/nonexistent-exam/attempt/answers', {
        method: 'PUT',
        headers: server.authHeaders(studentToken),
        body: JSON.stringify({ answers: { q1: 'x' } }),
      })).status,
      404
    );
    assert.equal(
      (await server.request(`/api/exams/${liveId}/attempt/answers`, {
        method: 'PUT',
        headers: server.authHeaders(studentCls9Token),
        body: JSON.stringify({ answers: { 'qp-1': 'opt-true' } }),
      })).status,
      403
    );
    assert.equal(
      (await server.request('/api/student/cheating-event', {
        method: 'POST',
        headers: server.authHeaders(studentCls9Token),
        body: JSON.stringify({ examId: liveId, violationCount: 1 }),
      })).status,
      403
    );

    for (let i = 0; i < 3; i++) {
      const ch = await server.request('/api/student/cheating-event', {
        method: 'POST',
        headers: server.authHeaders(student2Cls10Token),
        body: JSON.stringify({ examId: liveId, violationCount: 1, reason: 'blur' }),
      });
      assert.equal(ch.status, 200);
    }

    // Student tries to spoof violationCount: 0 on submit -> server still flags!
    const submitSpoof = await server.request(`/api/exams/${liveId}/submit`, {
      method: 'POST',
      headers: server.authHeaders(student2Cls10Token),
      body: JSON.stringify({
        answers: { 'qp-1': 'opt-true' },
        cheatingLog: { violationCount: 0, cheatingFlagged: false },
      }),
    });
    assert.equal(submitSpoof.status, 201);
    assert.equal(submitSpoof.body.result.cheatingFlagged, true);
    assert.ok(submitSpoof.body.submission.cheatingDetails.violationCount >= 3);
  });

  test('AUTHZ-08: Notifications enforce targetUserId isolation and per-user read/read-all state', async () => {
    // Teacher sends private notification targeted specifically to student2Cls10Id
    const privNotifRes = await server.request('/api/notifications', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: 'Private Alert Student2',
        message: 'Confidential message for student2 only',
        targetRole: 'student',
        targetUserId: student2Cls10Id,
      }),
    });
    assert.equal(privNotifRes.status, 201);
    const privId = privNotifRes.body.notification.id;

    // Parent-only notification targeted at linked student's ID must be visible to parentCls9,
    // hidden from linked studentCls9 (and unrelated users), while preserved for superadmin.
    const parentOnlyNotifRes = await server.request('/api/notifications', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        title: 'Parent Confidential Notice',
        message: 'Fee / guardian follow-up for Class 9 parent only',
        targetRole: 'parent',
        targetUserId: studentCls9Id,
      }),
    });
    assert.equal(parentOnlyNotifRes.status, 201);
    const parentOnlyId = parentOnlyNotifRes.body.notification.id;

    const p9List = await server.request('/api/notifications', { headers: server.authHeaders(parentCls9Token) });
    assert.ok(p9List.body.notifications.some((n: any) => n.id === parentOnlyId));

    const s9List = await server.request('/api/notifications', { headers: server.authHeaders(studentCls9Token) });
    assert.equal(s9List.body.notifications.some((n: any) => n.id === parentOnlyId), false);
    assert.equal(
      (await server.request(`/api/notifications/${parentOnlyId}/read`, {
        method: 'PATCH',
        headers: server.authHeaders(studentCls9Token),
      })).status,
      403
    );

    const p1UnrelatedList = await server.request('/api/notifications', { headers: server.authHeaders(parentToken) });
    assert.equal(p1UnrelatedList.body.notifications.some((n: any) => n.id === parentOnlyId), false);
    const t9UnrelatedList = await server.request('/api/notifications', { headers: server.authHeaders(teacherCls9Token) });
    assert.equal(t9UnrelatedList.body.notifications.some((n: any) => n.id === parentOnlyId), false);
    const adminListBefore = await server.request('/api/notifications', { headers: server.authHeaders(adminToken) });
    assert.equal(adminListBefore.body.notifications.some((n: any) => n.id === parentOnlyId), false);

    assert.equal(
      (await server.request(`/api/notifications/${parentOnlyId}/read`, {
        method: 'PATCH',
        headers: server.authHeaders(parentCls9Token),
      })).status,
      200
    );

    // Two shared notifications for everyone
    const sharedNotifRes = await server.request('/api/notifications', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        title: 'Shared Circular Notice',
        message: 'Visible to everyone',
        targetRole: 'all',
      }),
    });
    assert.equal(sharedNotifRes.status, 201);
    const sharedId = sharedNotifRes.body.notification.id;

    const sharedSingleRes = await server.request('/api/notifications', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        title: 'Shared Single-Read Notice',
        message: 'Marked read individually',
        targetRole: 'all',
      }),
    });
    assert.equal(sharedSingleRes.status, 201);
    const sharedSingleId = sharedSingleRes.body.notification.id;

    // Student 2 sees private notification; unrelated student and unrelated parent DO NOT
    const s2List = await server.request('/api/notifications', { headers: server.authHeaders(student2Cls10Token) });
    assert.ok(s2List.body.notifications.some((n: any) => n.id === privId));

    const s1List = await server.request('/api/notifications', { headers: server.authHeaders(studentToken) });
    assert.equal(s1List.body.notifications.some((n: any) => n.id === privId), false);
    const p1List = await server.request('/api/notifications', { headers: server.authHeaders(parentToken) });
    assert.equal(p1List.body.notifications.some((n: any) => n.id === privId), false);

    // Marking invisible notification read -> 403
    assert.equal(
      (await server.request(`/api/notifications/${privId}/read`, {
        method: 'PATCH',
        headers: server.authHeaders(studentToken),
      })).status,
      403
    );

    // Student 1 marks one shared notification read -> read for Student 1, still UNREAD for Student 2
    assert.equal(
      (await server.request(`/api/notifications/${sharedSingleId}/read`, {
        method: 'PATCH',
        headers: server.authHeaders(studentToken),
      })).status,
      200
    );
    const s1AfterSingle = await server.request('/api/notifications', { headers: server.authHeaders(studentToken) });
    const s2AfterSingle = await server.request('/api/notifications', { headers: server.authHeaders(student2Cls10Token) });
    assert.equal(s1AfterSingle.body.notifications.find((n: any) => n.id === sharedSingleId).read, true);
    assert.equal(s2AfterSingle.body.notifications.find((n: any) => n.id === sharedSingleId).read, false);

    // Student 1 marks all as read -> remaining shared notification is read for Student 1, still UNREAD for Student 2
    assert.equal(
      (await server.request('/api/notifications/read-all', {
        method: 'POST',
        headers: server.authHeaders(studentToken),
      })).status,
      200
    );
    const s1After = await server.request('/api/notifications', { headers: server.authHeaders(studentToken) });
    const s2After = await server.request('/api/notifications', { headers: server.authHeaders(student2Cls10Token) });
    assert.equal(s1After.body.notifications.find((n: any) => n.id === sharedId).read, true);
    assert.equal(s2After.body.notifications.find((n: any) => n.id === sharedId).read, false);
  });

  test('AUTHZ-08: Legacy read: true notifications remain read for other users after read or read-all', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-authz08-legacy-'));
    const legacyDbPath = path.join(tmpDir, 'db.json');
    let legacyServer: TestServer | null = null;
    try {
      const dbData = await readDbJson(server.dbPath);
      dbData.appNotifications = [
        ...(Array.isArray(dbData.appNotifications) ? dbData.appNotifications : []),
        {
          id: 'notif-legacy-read-patch',
          title: 'Legacy Read Patch',
          message: 'Already globally read before readBy migration',
          category: 'announcement',
          targetRole: 'all',
          timestamp: new Date().toISOString(),
          read: true,
        },
        {
          id: 'notif-legacy-read-all',
          title: 'Legacy Read All',
          message: 'Already globally read before read-all action',
          category: 'announcement',
          targetRole: 'all',
          timestamp: new Date().toISOString(),
          read: true,
        },
        {
          id: 'notif-shared-unread',
          title: 'Shared Unread',
          message: 'Starts unread for everyone',
          category: 'announcement',
          targetRole: 'all',
          timestamp: new Date().toISOString(),
          read: false,
        },
      ];
      fs.writeFileSync(legacyDbPath, JSON.stringify(dbData, null, 2), 'utf-8');

      legacyServer = await startTestServer({ DB_FILE: legacyDbPath, DATABASE_URL: '' });
      const sToken = (await legacyServer.login('student.demo', 'Student@Nexus2026', 'student')).token;
      const tToken = (await legacyServer.login('teacher.demo', 'Teacher@Nexus2026', 'teacher')).token;

      // One user marks a legacy read: true notification read via PATCH /read
      assert.equal(
        (await legacyServer.request('/api/notifications/notif-legacy-read-patch/read', {
          method: 'PATCH',
          headers: legacyServer.authHeaders(sToken),
        })).status,
        200
      );

      // Same user runs POST /read-all
      assert.equal(
        (await legacyServer.request('/api/notifications/read-all', {
          method: 'POST',
          headers: legacyServer.authHeaders(sToken),
        })).status,
        200
      );

      // Another user must still see both legacy notifications as read: true,
      // while the shared unread notification stays read: false for them and read: true for the actor.
      const tList = await legacyServer.request('/api/notifications', {
        headers: legacyServer.authHeaders(tToken),
      });
      assert.equal(tList.status, 200);
      assert.equal(
        tList.body.notifications.find((n: any) => n.id === 'notif-legacy-read-patch')?.read,
        true
      );
      assert.equal(
        tList.body.notifications.find((n: any) => n.id === 'notif-legacy-read-all')?.read,
        true
      );
      assert.equal(
        tList.body.notifications.find((n: any) => n.id === 'notif-shared-unread')?.read,
        false
      );

      const sList = await legacyServer.request('/api/notifications', {
        headers: legacyServer.authHeaders(sToken),
      });
      assert.equal(sList.status, 200);
      assert.equal(
        sList.body.notifications.find((n: any) => n.id === 'notif-shared-unread')?.read,
        true
      );
    } finally {
      if (legacyServer) await legacyServer.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('AUTHZ-09: Materials/notice scoping, upload roles, academic rules RBAC, and ticket recipient validation', async () => {
    // 1. Materials class/division scoping
    const t9Mat = await server.request('/api/teacher/materials', {
      method: 'POST',
      headers: server.authHeaders(teacherCls9Token),
      body: JSON.stringify({
        title: 'Class 9 Only PDF',
        subjectId: 'sub-cs',
        classId: 'cls-9',
        divisionId: 'div-9a',
        url: 'https://example.com/c9-only.pdf',
      }),
    });
    assert.equal(t9Mat.status, 201);

    const stud10Mats = await server.request('/api/materials', { headers: server.authHeaders(studentToken) });
    assert.equal(stud10Mats.status, 200);
    assert.equal(stud10Mats.body.materials.some((m: any) => m.classId === 'cls-9'), false);
    assert.equal((await server.request('/api/materials?classId=cls-9', { headers: server.authHeaders(studentToken) })).status, 403);
    assert.equal((await server.request('/api/materials?classId=cls-9', { headers: server.authHeaders(parentToken) })).status, 403);
    const par9Mats = await server.request('/api/materials', { headers: server.authHeaders(parentCls9Token) });
    assert.ok(par9Mats.body.materials.some((m: any) => m.id === t9Mat.body.material.id));

    // 2. Notice audience visibility
    const facNotice = await server.request('/api/notices', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({ title: 'Staff Only Meeting', content: 'Faculty room 3PM', targetAudience: 'Faculty' }),
    });
    assert.equal(facNotice.status, 201);
    const studNotices = await server.request('/api/notices', { headers: server.authHeaders(studentToken) });
    assert.equal(studNotices.body.notices.some((n: any) => n.id === facNotice.body.notice.id), false);
    const teachNotices = await server.request('/api/notices', { headers: server.authHeaders(teacherToken) });
    assert.ok(teachNotices.body.notices.some((n: any) => n.id === facNotice.body.notice.id));

    // 3. Storage upload forbidden for student/parent
    assert.equal(
      (await server.request('/api/storage/upload', {
        method: 'POST',
        headers: server.authHeaders(studentToken),
        body: JSON.stringify({ filename: 'stud', contentType: 'image/png', base64Data: TINY_PNG_BASE64 }),
      })).status,
      403
    );
    assert.equal(
      (await server.request('/api/storage/upload', {
        method: 'POST',
        headers: server.authHeaders(parentToken),
        body: JSON.stringify({ filename: 'par', contentType: 'image/png', base64Data: TINY_PNG_BASE64 }),
      })).status,
      403
    );

    // 4. Academic rules update: teacher -> 403, superadmin -> 200
    assert.equal(
      (await server.request('/api/teacher/academic-rules', {
        method: 'PUT',
        headers: server.authHeaders(teacherToken),
        body: JSON.stringify({ testBadges: [] }),
      })).status,
      403
    );

    // 5. Ticket recipient validation: missing -> 400/404, non-teacher -> 400, wrong-class teacher -> 403
    assert.equal(
      (await server.request('/api/tickets', {
        method: 'POST',
        headers: server.authHeaders(parentToken),
        body: JSON.stringify({ studentId: 'usr-student-demo', recipientId: 'usr-missing-teach', subject: 'S', message: 'M' }),
      })).status,
      404
    );
    assert.equal(
      (await server.request('/api/tickets', {
        method: 'POST',
        headers: server.authHeaders(parentToken),
        body: JSON.stringify({ studentId: 'usr-student-demo', recipientId: 'usr-admin', subject: 'S', message: 'M' }),
      })).status,
      400
    );
    assert.equal(
      (await server.request('/api/tickets', {
        method: 'POST',
        headers: server.authHeaders(parentToken),
        body: JSON.stringify({ studentId: 'usr-student-demo', recipientId: teacherCls9Id, subject: 'S', message: 'M' }),
      })).status,
      403
    );
  });

  test('AUTHZ-10: Parent children lookup consistency, sole superadmin protection, and private storage isolation', async () => {
    // Invalid explicit parentId for superadmin returns 404 / non-parent returns 400
    assert.equal((await server.request('/api/parent/children?parentId=usr-missing-par', { headers: server.authHeaders(adminToken) })).status, 404);
    assert.equal((await server.request('/api/parent/children?parentId=usr-student-demo', { headers: server.authHeaders(adminToken) })).status, 400);
    const validLookup = await server.request(`/api/parent/children?parentId=${parentCls9Id}`, { headers: server.authHeaders(adminToken) });
    assert.equal(validLookup.status, 200);
    assert.ok(validLookup.body.children.some((c: any) => c.id === studentCls9Id));

    // Sole superadmin cannot be demoted via PUT /api/admin/credentials/:id
    const demoteSoleAdmin = await server.request('/api/admin/credentials/usr-admin', {
      method: 'PUT',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({ role: 'teacher' }),
    });
    assert.equal(demoteSoleAdmin.status, 400);
    const db = await readDbJson(server.dbPath);
    assert.equal(db.users.find((u: any) => u.id === 'usr-admin').role, 'superadmin');

    // Public upload accessible; private upload has unguessable suffix & enforces owner/superadmin access
    const pubUp = await server.request('/api/storage/upload', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ filename: 'pub-diag', contentType: 'image/png', base64Data: TINY_PNG_BASE64 }),
    });
    assert.equal(pubUp.status, 201);
    const privUp = await server.request('/api/storage/upload', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ filename: 'priv-doc', contentType: 'image/png', base64Data: TINY_PNG_BASE64, isPrivate: true }),
    });
    assert.equal(privUp.status, 201);

    try {
      // Public asset fetchable with unguessable URL
      assert.equal((await server.request(pubUp.body.url)).status, 200);

      // Private asset blocked without auth (401) and for unrelated users (403), allowed for uploader and superadmin
      assert.equal((await server.request(privUp.body.url)).status, 401);
      assert.equal((await server.request(privUp.body.url, { headers: server.authHeaders(studentToken) })).status, 403);
      assert.equal((await server.request(privUp.body.url, { headers: server.authHeaders(teacherCls9Token) })).status, 403);
      assert.equal((await server.request(privUp.body.url, { headers: server.authHeaders(teacherToken) })).status, 200);
      assert.equal((await server.request(privUp.body.url, { headers: server.authHeaders(adminToken) })).status, 200);
    } finally {
      await server.request(`/api/storage/files/${pubUp.body.filename}`, { method: 'DELETE', headers: server.authHeaders(adminToken) });
      await server.request(`/api/storage/files/${privUp.body.filename}`, { method: 'DELETE', headers: server.authHeaders(adminToken) });
    }
  });
});
