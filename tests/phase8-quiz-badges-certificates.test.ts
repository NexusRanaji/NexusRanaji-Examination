import assert from 'node:assert/strict';
import test from 'node:test';
import zlib from 'node:zlib';
import { startTestServer, TestServer } from './helpers/harness.ts';
import { extractTextFromPdfBuffer } from '../server/services/pdf-extractor.ts';
import { evaluateStudentHonors } from '../server/services/honors.ts';

function buildMinimalFlatePdf(text: string): Buffer {
  const streamContent = `BT\n/F1 12 Tf\n72 720 Td\n(${text.replace(/[()\\]/g, '\\$&')}) Tj\nET`;
  const compressed = zlib.deflateSync(Buffer.from(streamContent, 'latin1'));
  const pdfStr =
    '%PDF-1.4\n' +
    '1 0 obj\n<< /Length ' +
    compressed.length +
    ' /Filter /FlateDecode >>\nstream\n' +
    compressed.toString('latin1') +
    '\nendstream\nendobj\n%%EOF\n';
  return Buffer.from(pdfStr, 'latin1');
}

test('extractTextFromPdfBuffer extracts FlateDecode PDF text and rejects invalid buffers', () => {
  const pdf = buildMinimalFlatePdf('Chapter 4 Quadratic Equations: discriminant b^2 - 4ac determines roots.');
  const extracted = extractTextFromPdfBuffer(pdf);
  assert.ok(extracted.includes('Quadratic Equations'));
  assert.ok(extracted.includes('discriminant'));

  assert.throws(() => extractTextFromPdfBuffer(Buffer.from('not a pdf')), /missing %PDF-/);
  assert.throws(() => extractTextFromPdfBuffer(Buffer.alloc(0)), /empty/);
});

test('evaluateStudentHonors awards dynamic badges only for verified activity and issues exactly 1 certificate upon full subject completion', () => {
  const subjectsById = new Map([['sub-math', { id: 'sub-math', name: 'Mathematics' }]]);
  const examsById = new Map([
    ['ex-1', { id: 'ex-1', title: 'Ch 1 Real Numbers', subjectId: 'sub-math', chapterName: 'Real Numbers', chapterNumber: '1' }],
    ['ex-2', { id: 'ex-2', title: 'Ch 2 Polynomials', subjectId: 'sub-math', chapterName: 'Polynomials', chapterNumber: '2' }],
  ]);

  // 0 qualifying submissions -> 0 badges, 0 certificates
  const emptyRes = evaluateStudentHonors({
    studentId: 'stu-1',
    submissions: [],
    examsById,
    subjectsById,
    existingCertificates: [],
  });
  assert.equal(emptyRes.hasQualifyingActivity, false);
  assert.equal(emptyRes.earnedBadges.length, 0);
  assert.equal(emptyRes.issuedCertificates.length, 0);

  // 1 completed test (92%) -> Gold + Chapter badge, certificate MUST stay locked
  const oneTestRes = evaluateStudentHonors({
    studentId: 'stu-1',
    submissions: [
      { id: 's1', examId: 'ex-1', percentage: 92, passed: true, evaluationStatus: 'evaluated', submittedAt: '2026-12-01T10:00:00Z' },
    ],
    examsById,
    subjectsById,
    existingCertificates: [],
  });
  assert.equal(oneTestRes.hasQualifyingActivity, true);
  assert.ok(oneTestRes.earnedBadges.some((b) => b.tier === 'Gold'));
  assert.ok(oneTestRes.earnedBadges.some((b) => b.category === 'Chapter Completion'));
  assert.equal(oneTestRes.issuedCertificates.length, 0);
  assert.equal(oneTestRes.subjectCompletion[0].certificateIssued, false);

  // 2nd completed test (80%) -> meets minExamsPerSubject=2 -> exactly 1 certificate issued
  const twoTestRes = evaluateStudentHonors({
    studentId: 'stu-1',
    submissions: [
      { id: 's1', examId: 'ex-1', percentage: 92, passed: true, evaluationStatus: 'evaluated', submittedAt: '2026-12-01T10:00:00Z' },
      { id: 's2', examId: 'ex-2', percentage: 80, passed: true, evaluationStatus: 'evaluated', submittedAt: '2026-12-02T10:00:00Z' },
    ],
    examsById,
    subjectsById,
    existingCertificates: [],
  });
  assert.equal(twoTestRes.newlyEligibleCertificates.length, 1);
  assert.equal(twoTestRes.issuedCertificates.length, 1);
  assert.equal(twoTestRes.issuedCertificates[0].subjectId, 'sub-math');

  // Re-evaluating with existing certificate must NOT issue a duplicate
  const repeatRes = evaluateStudentHonors({
    studentId: 'stu-1',
    submissions: [
      { id: 's1', examId: 'ex-1', percentage: 92, passed: true, evaluationStatus: 'evaluated', submittedAt: '2026-12-01T10:00:00Z' },
      { id: 's2', examId: 'ex-2', percentage: 80, passed: true, evaluationStatus: 'evaluated', submittedAt: '2026-12-02T10:00:00Z' },
    ],
    examsById,
    subjectsById,
    existingCertificates: twoTestRes.issuedCertificates,
  });
  assert.equal(repeatRes.newlyEligibleCertificates.length, 0);
  assert.equal(repeatRes.issuedCertificates.length, 1);
});

test('E2E backend integration: AI quiz error/PDF validation, draft vs published visibility, attempt/submit, honors, parent isolation, and admin overview', async () => {
  let srv: TestServer | null = null;
  try {
    srv = await startTestServer({ GEMINI_API_KEY: '' });

    const admin = await srv.login('admin', 'Admin@Nexus2026', 'superadmin');
    const teacher = await srv.login('teacher.demo', 'Teacher@Nexus2026', 'teacher');
    const student = await srv.login('student.demo', 'Student@Nexus2026', 'student');
    const linkedParent = await srv.login('parent.demo', 'Parent@Nexus2026', 'parent');

    // Create an isolated unlinked parent via Admin API
    const unlinkedUsername = `unlinked.parent.${Date.now()}`;
    const createParentRes = await srv.request('/api/admin/create-credential', {
      method: 'POST',
      headers: srv.authHeaders(admin.token),
      body: JSON.stringify({
        name: 'Unlinked Parent',
        role: 'parent',
        username: unlinkedUsername,
        password: 'Parent@Unlinked2026',
        phone: '+91 90000 00001',
      }),
    });
    assert.equal(createParentRes.status, 201);
    const unlinkedParent = await srv.login(unlinkedUsername, 'Parent@Unlinked2026', 'parent');

    // 1. Invalid PDF returns 400; valid PDF without AI key returns honest 503 aiUnavailable (never fake success)
    const badPdfRes = await srv.request('/api/ai/generate-quiz', {
      method: 'POST',
      headers: srv.authHeaders(teacher.token),
      body: JSON.stringify({
        chapterName: 'Light Reflection',
        subject: 'Physics',
        pdfBase64: Buffer.from('not-a-pdf').toString('base64'),
      }),
    });
    assert.equal(badPdfRes.status, 400);

    const validPdf = buildMinimalFlatePdf('Laws of reflection: angle of incidence equals angle of reflection.');
    const noKeyRes = await srv.request('/api/ai/generate-quiz', {
      method: 'POST',
      headers: srv.authHeaders(teacher.token),
      body: JSON.stringify({
        chapterNumber: '10',
        chapterName: 'Light Reflection',
        subject: 'Physics',
        pdfBase64: validPdf.toString('base64'),
      }),
    });
    assert.equal(noKeyRes.status, 503);
    assert.equal(noKeyRes.body.aiUnavailable, true);

    // 2. Teacher creates a DRAFT exam -> invisible to student
    const draftRes = await srv.request('/api/teacher/exams', {
      method: 'POST',
      headers: srv.authHeaders(teacher.token),
      body: JSON.stringify({
        title: 'Phase 8 Draft Chapter Exam',
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'all',
        chapterNumber: '10',
        chapterName: 'Light Reflection',
        durationMinutes: 20,
        status: 'draft',
        startTime: new Date(Date.now() - 60000).toISOString(),
        endTime: new Date(Date.now() + 3600000).toISOString(),
        questions: [
          {
            id: 'q1',
            text: 'Angle of incidence equals angle of reflection.',
            type: 'true_false',
            options: [
              { id: 'opt-1', text: 'True' },
              { id: 'opt-2', text: 'False' },
            ],
            correctAnswer: 'opt-1',
            marks: 10,
          },
        ],
      }),
    });
    assert.equal(draftRes.status, 201);
    const draftExamId = draftRes.body.exam.id;

    const studExamsBefore = await srv.request('/api/student/exams', {
      headers: srv.authHeaders(student.token),
    });
    assert.equal(studExamsBefore.status, 200);
    assert.equal(
      studExamsBefore.body.exams.some((e: any) => e.id === draftExamId),
      false,
      'Draft exam must NEVER appear to students'
    );

    // 3. Teacher creates a PUBLISHED exam -> visible to eligible student
    const pubRes = await srv.request('/api/teacher/exams', {
      method: 'POST',
      headers: srv.authHeaders(teacher.token),
      body: JSON.stringify({
        title: 'Phase 8 Published Chapter Exam',
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'all',
        chapterNumber: '10',
        chapterName: 'Light Reflection',
        durationMinutes: 20,
        allowedAttempts: 1,
        status: 'published',
        startTime: new Date(Date.now() - 60000).toISOString(),
        endTime: new Date(Date.now() + 3600000).toISOString(),
        questions: [
          {
            id: 'q1',
            text: 'Angle of incidence equals angle of reflection.',
            type: 'true_false',
            options: [
              { id: 'opt-1', text: 'True' },
              { id: 'opt-2', text: 'False' },
            ],
            correctAnswer: 'opt-1',
            marks: 10,
          },
        ],
      }),
    });
    assert.equal(pubRes.status, 201);
    const pubExamId = pubRes.body.exam.id;

    // 4. Student sees published exam, starts & submits once, duplicate blocked
    const studExamsAfter = await srv.request('/api/student/exams', {
      headers: srv.authHeaders(student.token),
    });
    assert.equal(studExamsAfter.status, 200);
    assert.ok(studExamsAfter.body.exams.some((e: any) => e.id === pubExamId));

    const startRes = await srv.request(`/api/exams/${pubExamId}/take`, {
      headers: srv.authHeaders(student.token),
    });
    assert.equal(startRes.status, 200);

    const autosaveRes = await srv.request(`/api/exams/${pubExamId}/attempt/answers`, {
      method: 'PUT',
      headers: srv.authHeaders(student.token),
      body: JSON.stringify({ answers: { q1: 'opt-1' } }),
    });
    assert.equal(autosaveRes.status, 200);

    const submitRes = await srv.request(`/api/exams/${pubExamId}/submit`, {
      method: 'POST',
      headers: srv.authHeaders(student.token),
      body: JSON.stringify({ answers: { q1: 'opt-1' } }),
    });
    assert.equal(submitRes.status, 201);
    assert.equal(submitRes.body.percentage, 100);

    const dupSubmitRes = await srv.request(`/api/exams/${pubExamId}/submit`, {
      method: 'POST',
      headers: srv.authHeaders(student.token),
      body: JSON.stringify({ answers: { q1: 'opt-1' } }),
    });
    assert.equal(dupSubmitRes.status, 409);

    // 5. Student honors updated automatically
    const studHonors = await srv.request('/api/student/honors', {
      headers: srv.authHeaders(student.token),
    });
    assert.equal(studHonors.status, 200);
    assert.ok(studHonors.body.earnedBadges.length >= 1);

    // 6. Parent isolation & RBAC
    const linkedHonors = await srv.request(`/api/parent/children/${student.user.id}/honors`, {
      headers: srv.authHeaders(linkedParent.token),
    });
    assert.equal(linkedHonors.status, 200);

    const unlinkedHonors = await srv.request(`/api/parent/children/${student.user.id}/honors`, {
      headers: srv.authHeaders(unlinkedParent.token),
    });
    assert.equal(unlinkedHonors.status, 403);

    const parentCreateExam = await srv.request('/api/teacher/exams', {
      method: 'POST',
      headers: srv.authHeaders(linkedParent.token),
      body: JSON.stringify({ title: 'Forbidden' }),
    });
    assert.equal(parentCreateExam.status, 403);

    // 7. Admin monitoring & criteria update
    const adminOverview = await srv.request('/api/admin/honors-overview', {
      headers: srv.authHeaders(admin.token),
    });
    assert.equal(adminOverview.status, 200);
    assert.ok(Array.isArray(adminOverview.body.auditLogs));
  } finally {
    if (srv) await srv.stop();
  }
});
