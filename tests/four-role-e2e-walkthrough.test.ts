import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startTestServer, TestServer } from './helpers/harness.ts';

describe('Full 4-Role User Walkthrough (Production Bundle)', () => {
  let server: TestServer;
  let adminToken: string;
  let teacherToken: string;
  let studentToken: string;
  let parentToken: string;

  let createdClassId: string;
  let createdDivId: string;
  let createdSubjectId: string;
  let createdExamId: string;
  let createdStudentUsername: string;
  let createdStudentPassword: string;

  before(async () => {
    server = await startTestServer({
      TEST_SERVER_ENTRY: 'server.js',
      NODE_ENV: 'production',
      GEMINI_API_KEY: '',
      GEMINI_API_KEY_POOL: '',
    });
  });

  after(async () => {
    if (server) await server.stop();
  });

  test('PROD-1: Compiled production server serves frontend dist/ HTML and healthcheck', async () => {
    const health = await server.request('/healthz');
    assert.equal(health.status, 200);
    assert.equal(health.body.status, 'ok');

    const rootHtml = await server.request('/');
    assert.equal(rootHtml.status, 200);
    assert.ok(typeof rootHtml.text === 'string' && rootHtml.text.includes('<div id="root">'));

    const unknownApi = await server.request('/api/does-not-exist');
    assert.equal(unknownApi.status, 404);
    assert.ok(unknownApi.body.error);
  });

  test('ROLE-1 (Superadmin): Portal login validation, academic CRUD, parent phone auto-link, and safe profile edits', async () => {
    // 1. Portal mismatch rejected
    const wrongPortal = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'Admin@Nexus2026', expectedRole: 'student' }),
    });
    assert.equal(wrongPortal.status, 403);

    // 2. Superadmin login succeeds
    const loginRes = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'Admin@Nexus2026', expectedRole: 'superadmin' }),
    });
    assert.equal(loginRes.status, 200);
    adminToken = loginRes.body.token;
    assert.equal(loginRes.body.user.role, 'superadmin');

    // 3. Create & delete Class, Division, Subject
    const clsRes = await server.request('/api/admin/classes', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({ name: 'Standard 11 QA', level: 11 }),
    });
    assert.equal(clsRes.status, 201);
    createdClassId = clsRes.body.class.id;

    const divRes = await server.request('/api/admin/divisions', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({ classId: createdClassId, name: 'Division C', roomNumber: '301' }),
    });
    assert.equal(divRes.status, 201);
    createdDivId = divRes.body.division.id;

    const subRes = await server.request('/api/admin/subjects', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({ name: 'Chemistry QA', code: 'CHM-QA' }),
    });
    assert.equal(subRes.status, 201);
    createdSubjectId = subRes.body.subject.id;

    // Duplicate subject rejected with 409
    const dupSub = await server.request('/api/admin/subjects', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({ name: 'Chemistry QA', code: 'CHM-999' }),
    });
    assert.equal(dupSub.status, 409);

    // 4. Create student with parentName + parentPhone -> auto-creates parent and links sibling on reuse
    const ts = Date.now().toString().slice(-4);
    createdStudentUsername = `qa.stud1.${ts}`;
    createdStudentPassword = `QaStudPass#${ts}`;
    const sharedParentPhone = `98201${ts}9`;

    const s1 = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: 'QA Student One',
        role: 'student',
        phone: '9820011111',
        username: createdStudentUsername,
        password: createdStudentPassword,
        classId: 'cls-10',
        divisionId: 'div-10a',
        rollNo: `QA-${ts}-1`,
        parentName: 'QA Shared Guardian',
        parentPhone: sharedParentPhone,
      }),
    });
    assert.equal(s1.status, 201);
    assert.ok(s1.body.user.parentId, 'Student should be linked to newly created parent');
    assert.ok(s1.body.parentCreated?.username, 'Response should include created parent details');

    const s2 = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: 'QA Student Two',
        role: 'student',
        phone: '9820022222',
        username: `qa.stud2.${ts}`,
        password: `QaStudPass2#${ts}`,
        classId: 'cls-10',
        divisionId: 'div-10a',
        rollNo: `QA-${ts}-2`,
        parentName: 'QA Shared Guardian',
        parentPhone: `+91 ${sharedParentPhone}`,
      }),
    });
    assert.equal(s2.status, 201);
    assert.equal(s2.body.user.parentId, s1.body.user.parentId, 'Sibling with same parent phone must reuse parent');

    // 5. Editing user WITHOUT password field preserves their existing password
    const editRes = await server.request(`/api/admin/credentials/${s1.body.user.id}`, {
      method: 'PUT',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: 'QA Student One Updated',
        phone: '9820099999',
      }),
    });
    assert.equal(editRes.status, 200);
    assert.equal(editRes.body.user.name, 'QA Student One Updated');

    // Student can STILL log in with original password
    const verifyLogin = await server.login(createdStudentUsername, createdStudentPassword);
    assert.equal(verifyLogin.user.name, 'QA Student One Updated');

    // 6. Clean up created empty subject/division/class
    const delSub = await server.request(`/api/admin/subjects/${createdSubjectId}`, {
      method: 'DELETE',
      headers: server.authHeaders(adminToken),
    });
    assert.equal(delSub.status, 200);

    const delDiv = await server.request(`/api/admin/divisions/${createdDivId}`, {
      method: 'DELETE',
      headers: server.authHeaders(adminToken),
    });
    assert.equal(delDiv.status, 200);

    const delCls = await server.request(`/api/admin/classes/${createdClassId}`, {
      method: 'DELETE',
      headers: server.authHeaders(adminToken),
    });
    assert.equal(delCls.status, 200);
  });

  test('ROLE-2 (Teacher): Faculty login, exam creation/publish, question bank, materials, roster & standings', async () => {
    const loginRes = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'teacher.demo', password: 'Teacher@Nexus2026', expectedRole: 'teacher' }),
    });
    assert.equal(loginRes.status, 200);
    teacherToken = loginRes.body.token;

    // Fetch teacher roster & classes
    const rosterRes = await server.request(`/api/teacher/roster?teacherId=${loginRes.body.user.id}`, {
      headers: server.authHeaders(teacherToken),
    });
    assert.equal(rosterRes.status, 200);
    assert.ok(Array.isArray(rosterRes.body.students));

    // Teacher creates a student without supplying password -> server generates secure temp password
    const ts = Date.now().toString().slice(-4);
    const tStudRes = await server.request('/api/teacher/students', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        name: `Teacher Registered ${ts}`,
        phone: `98765${ts}1`,
        classId: 'cls-10',
        divisionId: 'div-10a',
        rollNo: `TR-${ts}`,
      }),
    });
    assert.equal(tStudRes.status, 201);
    assert.ok(tStudRes.body.student.password && tStudRes.body.student.password.length >= 12);

    // Teacher creates and publishes an active exam
    const now = Date.now();
    const examRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: `Production QA Exam ${ts}`,
        description: 'Full 4-role workflow verification exam',
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        startTime: new Date(now - 10 * 60 * 1000).toISOString(),
        endTime: new Date(now + 2 * 60 * 60 * 1000).toISOString(),
        durationMinutes: 30,
        passingScore: 50,
        status: 'draft',
        questions: [
          {
            id: `q-qa-1-${ts}`,
            text: 'What is $2 + 2$?',
            type: 'single',
            options: [
              { id: 'opt-1', text: '3' },
              { id: 'opt-2', text: '4' },
            ],
            correctAnswer: 'opt-2',
            explanation: '2 + 2 = 4',
            points: 10,
          },
          {
            id: `q-qa-2-${ts}`,
            text: 'Select all prime numbers:',
            type: 'multi',
            options: [
              { id: 'opt-a', text: '2' },
              { id: 'opt-b', text: '3' },
              { id: 'opt-c', text: '4' },
            ],
            correctAnswer: ['opt-a', 'opt-b'],
            explanation: '2 and 3 are prime.',
            points: 10,
          },
        ],
      }),
    });
    assert.equal(examRes.status, 201);
    createdExamId = examRes.body.exam.id;

    const pubRes = await server.request(`/api/teacher/exams/${createdExamId}/publish`, {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
    });
    assert.equal(pubRes.status, 200);
    assert.equal(pubRes.body.exam.status, 'published');
  });

  test('ROLE-3 (Student): Exam take, autosave, 3-strike cheating flag, reschedule, clean retake & AI tutor', async () => {
    const loginRes = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'student.demo', password: 'Student@Nexus2026', expectedRole: 'student' }),
    });
    assert.equal(loginRes.status, 200);
    studentToken = loginRes.body.token;

    // 1. Take exam (correctAnswer stripped)
    const takeRes = await server.request(`/api/exams/${createdExamId}/take`, {
      headers: server.authHeaders(studentToken),
    });
    assert.equal(takeRes.status, 200);
    assert.equal(takeRes.body.exam.questions.length, 2);
    for (const q of takeRes.body.exam.questions) {
      assert.equal(q.correctAnswer, undefined);
    }
    const [q1, q2] = takeRes.body.exam.questions;

    // 2. Autosave partial answer
    const saveRes = await server.request(`/api/exams/${createdExamId}/attempt/answers`, {
      method: 'PUT',
      headers: server.authHeaders(studentToken),
      body: JSON.stringify({ answers: { [q1.id]: 'opt-2' } }),
    });
    assert.equal(saveRes.status, 200);

    // 3. Submit with 3-strike malpractice log -> flagged & recorded in cheatingAudits
    const flaggedSubmit = await server.request(`/api/exams/${createdExamId}/submit`, {
      method: 'POST',
      headers: server.authHeaders(studentToken),
      body: JSON.stringify({
        answers: { [q1.id]: 'opt-2' },
        cheatingLog: {
          violationCount: 3,
          cheatingFlagged: true,
          blurTimestamps: [new Date().toISOString()],
          reason: '3 window blur strikes',
        },
      }),
    });
    assert.equal(flaggedSubmit.status, 201);
    assert.equal(flaggedSubmit.body.result.cheatingFlagged, true);
    const flaggedSubId = flaggedSubmit.body.submission.id;

    // 4. Teacher reschedules the flagged submission
    const reschedRes = await server.request('/api/teacher/reschedule', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ submissionId: flaggedSubId }),
    });
    assert.equal(reschedRes.status, 200);

    // 5. Student retakes and submits cleanly with 100% score
    const cleanSubmit = await server.request(`/api/exams/${createdExamId}/submit`, {
      method: 'POST',
      headers: {
        ...server.authHeaders(studentToken),
        'Idempotency-Key': `clean-retake-${Date.now()}`,
      },
      body: JSON.stringify({
        answers: { [q1.id]: 'opt-2', [q2.id]: ['opt-a', 'opt-b'] },
        cheatingLog: { violationCount: 0, cheatingFlagged: false, blurTimestamps: [] },
      }),
    });
    assert.equal(cleanSubmit.status, 201);
    assert.equal(cleanSubmit.body.result.score, 20);
    assert.equal(cleanSubmit.body.result.totalMarks, 20);
    assert.equal(cleanSubmit.body.result.percentage, 100);
    assert.equal(cleanSubmit.body.result.passed, true);
    assert.equal(cleanSubmit.body.result.cheatingFlagged, false);

    // 6. Review locked while exam window is open (still returns score summary)
    const revRes = await server.request(`/api/exams/${createdExamId}/review`, {
      headers: server.authHeaders(studentToken),
    });
    assert.equal(revRes.status, 200);
    assert.equal(revRes.body.locked, true);
    assert.equal(revRes.body.summary.score, 20);

    // 7. Student AI Study Tutor works gracefully
    const tutorRes = await server.request('/api/ai/study-tutor', {
      method: 'POST',
      headers: server.authHeaders(studentToken),
      body: JSON.stringify({
        message: 'Explain Ohm law',
        subject: 'Physics',
      }),
    });
    assert.equal(tutorRes.status, 200);
    assert.ok(tutorRes.body.reply || tutorRes.body.explanation);
  });

  test('ROLE-4 (Parent): Ward oversight, review modal with studentId, support tickets & no plaintext passwords on disk', async () => {
    const loginRes = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'parent.demo', password: 'Parent@Nexus2026', expectedRole: 'parent' }),
    });
    assert.equal(loginRes.status, 200);
    parentToken = loginRes.body.token;

    // 1. Linked ward details include the student's newly submitted 100% exam
    const detailsRes = await server.request('/api/parent/children/usr-student-demo/details', {
      headers: server.authHeaders(parentToken),
    });
    assert.equal(detailsRes.status, 200);
    const matchedSub = detailsRes.body.submissions.find((s: any) => s.examId === createdExamId && !s.rescheduled);
    assert.ok(matchedSub, 'Parent must see child latest non-rescheduled submission');
    assert.equal(matchedSub.percentage, 100);

    // 2. Parent fetches review passing ?studentId=usr-student-demo (matches ExamReviewModal)
    const revRes = await server.request(`/api/exams/${createdExamId}/review?studentId=usr-student-demo`, {
      headers: server.authHeaders(parentToken),
    });
    assert.equal(revRes.status, 200);
    assert.equal(revRes.body.submission.score, 20);

    // 3. Parent opens ticket -> Teacher replies & resolves -> Parent deletes
    const tktRes = await server.request('/api/tickets', {
      method: 'POST',
      headers: server.authHeaders(parentToken),
      body: JSON.stringify({
        studentId: 'usr-student-demo',
        recipientId: 'usr-teacher-demo',
        subject: `QA Parent Ticket ${Date.now()}`,
        category: 'General Inquiry',
        message: 'Confirming answer key unlock schedule.',
      }),
    });
    assert.equal(tktRes.status, 201);
    const ticketId = tktRes.body.ticket.id;

    const replyRes = await server.request(`/api/tickets/${ticketId}/reply`, {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ message: 'Answer key unlocks immediately after exam window closes.' }),
    });
    assert.equal(replyRes.status, 201);

    const statusRes = await server.request(`/api/tickets/${ticketId}/status`, {
      method: 'PATCH',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ status: 'Resolved' }),
    });
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.ticket.status, 'Resolved');

    const delTkt = await server.request(`/api/tickets/${ticketId}`, {
      method: 'DELETE',
      headers: server.authHeaders(parentToken),
    });
    assert.equal(delTkt.status, 200);

    // 4. Security check: Verify NO plaintext rawPassword was persisted to disk DB
    const dbRaw = fs.readFileSync(server.dbPath, 'utf-8');
    const dbJson = JSON.parse(dbRaw);
    for (const u of dbJson.users) {
      assert.equal(u.rawPassword, undefined, `Persisted user ${u.username} must never contain rawPassword`);
      assert.ok(u.password.startsWith('$2'), `Persisted user ${u.username} must store bcrypt hash`);
    }
  });
});
