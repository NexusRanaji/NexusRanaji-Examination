import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startTestServer, TestServer } from './helpers/harness.ts';
import {
  normalizeQuestionType,
  gradeQuestionResponse,
  safeOptionsArray,
} from '../src/lib/questionTypes.ts';
import {
  toLocalDateTimeInputValue,
  localDateTimeInputToIso,
  formatExamDateTime,
} from '../src/lib/dateTime.ts';

function isoOffsetMinutes(minutesFromNow: number): string {
  return new Date(Date.now() + minutesFromNow * 60_000).toISOString();
}

describe('Phase 2C Question Types, Grading Consistency, Question Bank Editing & Parent Exam Review', () => {
  let server: TestServer;
  let adminToken: string;
  let teacherToken: string;
  let studentToken: string;
  let parentToken: string;

  let teacher2Token: string;
  let teacherCls9Token: string;
  let studentDiv10BId: string;
  let studentDiv10BToken: string;
  let unlinkedStudentId: string;

  before(async () => {
    server = await startTestServer({ DATABASE_URL: '' });
    adminToken = (await server.login('admin', 'Admin@Nexus2026', 'superadmin')).token;
    teacherToken = (await server.login('teacher.demo', 'Teacher@Nexus2026', 'teacher')).token;
    studentToken = (await server.login('student.demo', 'Student@Nexus2026', 'student')).token;
    parentToken = (await server.login('parent.demo', 'Parent@Nexus2026', 'parent')).token;

    const ts = Date.now();

    const t2Res = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `P2C Peer Teacher ${ts}`,
        role: 'teacher',
        password: 'Teacher2@Pass2026',
        assignedSubjects: [{ classId: 'cls-10', divisionId: 'div-10a', subjectId: 'sub-phy' }],
      }),
    });
    assert.equal(t2Res.status, 201);
    teacher2Token = (await server.login(t2Res.body.username, 'Teacher2@Pass2026', 'teacher')).token;

    const t9Res = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `P2C Cls9 Teacher ${ts}`,
        role: 'teacher',
        password: 'Teacher9@Pass2026',
        assignedSubjects: [{ classId: 'cls-9', divisionId: 'div-9a', subjectId: 'sub-cs' }],
      }),
    });
    assert.equal(t9Res.status, 201);
    teacherCls9Token = (await server.login(t9Res.body.username, 'Teacher9@Pass2026', 'teacher')).token;

    const s10bRes = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `P2C Div10B Child ${ts}`,
        role: 'student',
        classId: 'cls-10',
        divisionId: 'div-10b',
        rollNo: `10B-${ts.toString().slice(-4)}`,
        parentId: 'usr-parent-demo',
        password: 'Student10B@Pass2026',
      }),
    });
    assert.equal(s10bRes.status, 201);
    studentDiv10BId = s10bRes.body.user.id;
    if (s10bRes.body.user.parentId !== 'usr-parent-demo') {
      const linkRes = await server.request(`/api/teacher/users/${studentDiv10BId}`, {
        method: 'PUT',
        headers: server.authHeaders(adminToken),
        body: JSON.stringify({ parentId: 'usr-parent-demo' }),
      });
      assert.equal(linkRes.status, 200);
    }
    studentDiv10BToken = (await server.login(s10bRes.body.username, 'Student10B@Pass2026', 'student')).token;

    const sUnlinkedRes = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `P2C Unlinked Student ${ts}`,
        role: 'student',
        classId: 'cls-10',
        divisionId: 'div-10a',
        rollNo: `UNL-${ts.toString().slice(-4)}`,
        password: 'StudentUnl@Pass2026',
      }),
    });
    assert.equal(sUnlinkedRes.status, 201);
    unlinkedStudentId = sUnlinkedRes.body.user.id;
  });

  after(async () => {
    await server.stop();
  });

  test('1. Helper unit checks: canonical type normalization, safeOptionsArray, and dateTime helpers', () => {
    assert.equal(normalizeQuestionType('single'), 'single');
    assert.equal(normalizeQuestionType('multiple'), 'multi');
    assert.equal(normalizeQuestionType('multiple-choice'), 'multi');
    assert.equal(normalizeQuestionType('true-false'), 'true_false');
    assert.equal(normalizeQuestionType('text'), 'short');
    assert.equal(normalizeQuestionType('integer'), 'numerical');
    assert.equal(normalizeQuestionType('fill-blank'), 'fill_blank');
    assert.equal(normalizeQuestionType('essay'), 'subjective');
    assert.equal(normalizeQuestionType('unsupported_xyz', null), null);

    assert.deepEqual(safeOptionsArray(undefined), []);
    assert.deepEqual(safeOptionsArray(null), []);
    assert.deepEqual(safeOptionsArray('not-an-array'), []);
    assert.deepEqual(safeOptionsArray(['Option A', { id: 'b', text: 'Option B' }]), [
      { id: 'Option A', text: 'Option A' },
      { id: 'b', text: 'Option B' },
    ]);

    const sampleIso = '2026-08-15T14:30:00.000Z';
    const localVal = toLocalDateTimeInputValue(sampleIso);
    assert.match(localVal, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    const roundTrippedIso = localDateTimeInputToIso(localVal);
    assert.equal(new Date(roundTrippedIso).getTime(), new Date(sampleIso).getTime());
    assert.notEqual(formatExamDateTime(sampleIso), 'Invalid Date');
  });

  test('2. Unsupported question types and malformed objective options are rejected (400), while non-objective types succeed without options', async () => {
    const badTypeRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: 'Bad Type Exam',
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        durationMinutes: 20,
        startTime: isoOffsetMinutes(-5),
        endTime: isoOffsetMinutes(60),
        questions: [
          {
            id: 'q-bad-1',
            text: 'Unsupported type',
            type: 'hotspot_matrix',
            correctAnswer: 'x',
            points: 5,
          },
        ],
      }),
    });
    assert.equal(badTypeRes.status, 400);

    const badSingleRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: 'Bad Single Options Exam',
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        durationMinutes: 20,
        startTime: isoOffsetMinutes(-5),
        endTime: isoOffsetMinutes(60),
        questions: [
          {
            id: 'q-bad-2',
            text: 'Only one option',
            type: 'single',
            options: [{ id: 'a', text: 'Only A' }],
            correctAnswer: 'a',
            points: 5,
          },
        ],
      }),
    });
    assert.equal(badSingleRes.status, 400);

    const goodNonObjRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: 'Non-Objective No-Options Exam',
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        durationMinutes: 20,
        startTime: isoOffsetMinutes(-5),
        endTime: isoOffsetMinutes(60),
        questions: [
          { id: 'q-num', text: 'Value of g', type: 'numerical', correctAnswer: '9.81', tolerance: 0.02, points: 4 },
          { id: 'q-short', text: 'SI unit of force', type: 'short', correctAnswer: 'Newton', points: 3 },
          { id: 'q-fill', text: 'F = m * ___', type: 'fill_blank', correctAnswer: 'a', points: 3 },
          { id: 'q-subj', text: 'Explain inertia', type: 'subjective', points: 5 },
        ],
      }),
    });
    assert.equal(goodNonObjRes.status, 201);
  });

  test('3. All 7 canonical question types + legacy aliases normalize and grade authoritatively', async () => {
    const createRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: 'All 7 Types Exam',
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        status: 'published',
        durationMinutes: 30,
        startTime: isoOffsetMinutes(-5),
        endTime: isoOffsetMinutes(60),
        passingScore: 50,
        questions: [
          {
            id: 'q1',
            text: 'Single choice',
            type: 'single',
            options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }],
            correctAnswer: 'a',
            marks: 2,
          },
          {
            id: 'q2',
            text: 'True false alias',
            type: 'true-false',
            options: [],
            correctAnswer: 'opt-true',
            points: 2,
          },
          {
            id: 'q3',
            text: 'Multi select legacy alias',
            type: 'multiple',
            options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }, { id: 'c', text: 'C' }],
            correctAnswer: ['a', 'c'],
            points: 4,
          },
          {
            id: 'q4',
            text: 'Short answer legacy alias',
            type: 'text',
            correctAnswer: 'Velocity',
            points: 2,
          },
          {
            id: 'q5',
            text: 'Numerical with tolerance',
            type: 'integer',
            correctAnswer: '9.81',
            tolerance: 0.02,
            points: 5,
          },
          {
            id: 'q6',
            text: 'Fill in blank alias',
            type: 'fill-blank',
            correctAnswer: 'Joule',
            points: 2,
          },
          {
            id: 'q7',
            text: 'Zero marks bonus-free question',
            type: 'single',
            options: [{ id: 'x', text: 'X' }, { id: 'y', text: 'Y' }],
            correctAnswer: 'x',
            points: 0,
          },
        ],
      }),
    });
    assert.equal(createRes.status, 201);
    const createdExam = createRes.body.exam;
    const examId = createdExam.id;
    assert.equal(createdExam.questions[1].type, 'true_false');
    assert.equal(createdExam.questions[2].type, 'multi');
    assert.equal(createdExam.questions[3].type, 'short');
    assert.equal(createdExam.questions[4].type, 'numerical');
    assert.equal(createdExam.questions[5].type, 'fill_blank');
    assert.equal(createdExam.questions[0].points, 2);
    assert.equal(createdExam.questions[0].marks, 2);
    assert.equal(createdExam.questions[6].points, 0);

    const takeRes = await server.request(`/api/exams/${examId}/take`, {
      headers: server.authHeaders(studentToken),
    });
    assert.equal(takeRes.status, 200);

    const submitRes = await server.request(`/api/exams/${examId}/submit`, {
      method: 'POST',
      headers: server.authHeaders(studentToken),
      body: JSON.stringify({
        answers: {
          q1: 'a',
          q2: 'opt-true',
          q3: ['C', 'a', 'c'],
          q4: ' velocity ',
          q5: '9.825',
          q6: 'joule',
          q7: 'x',
        },
        timeSpentSeconds: 120,
      }),
    });
    assert.equal(submitRes.status, 201);
    assert.equal(submitRes.body.totalMarks, 17);
    assert.equal(submitRes.body.score, 17);
    assert.equal(submitRes.body.percentage, 100);
    assert.equal(submitRes.body.evaluationStatus, 'evaluated');
  });

  test('4. Numerical rejects non-numeric strings like "10abc" and 0/0 totalMarks yields 0% without NaN', async () => {
    const numQ = { id: 'qn', text: 'Num', type: 'numerical', correctAnswer: '10', tolerance: 0.01, points: 5 };
    assert.equal(gradeQuestionResponse(numQ, '10abc').awardedPoints, 0);
    assert.equal(gradeQuestionResponse(numQ, '10.005').awardedPoints, 5);
    assert.equal(gradeQuestionResponse(numQ, '10.05').awardedPoints, 0);

    const zeroExamRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: 'Zero Marks Exam',
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        status: 'published',
        durationMinutes: 15,
        startTime: isoOffsetMinutes(-5),
        endTime: isoOffsetMinutes(60),
        passingScore: 0,
        questions: [
          {
            id: 'qz-1',
            text: 'Zero points question',
            type: 'single',
            options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }],
            correctAnswer: 'a',
            points: 0,
          },
        ],
      }),
    });
    assert.equal(zeroExamRes.status, 201);
    const zeroExamId = zeroExamRes.body.exam.id;

    const takeZero = await server.request(`/api/exams/${zeroExamId}/take`, {
      headers: server.authHeaders(studentToken),
    });
    assert.equal(takeZero.status, 200);

    const submitZero = await server.request(`/api/exams/${zeroExamId}/submit`, {
      method: 'POST',
      headers: server.authHeaders(studentToken),
      body: JSON.stringify({
        answers: { 'qz-1': 'a' },
        timeSpentSeconds: 10,
      }),
    });
    assert.equal(submitZero.status, 201);
    assert.equal(submitZero.body.totalMarks, 0);
    assert.equal(submitZero.body.score, 0);
    assert.equal(submitZero.body.percentage, 0);
    assert.equal(Number.isNaN(submitZero.body.percentage), false);
  });

  test('5. Subjective questions queue as pending_manual and teacher evaluates via PATCH /api/teacher/submissions/:id/evaluate with bounds validation', async () => {
    const examRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: 'Subjective + Objective Exam',
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        status: 'published',
        durationMinutes: 30,
        startTime: isoOffsetMinutes(-5),
        endTime: isoOffsetMinutes(60),
        passingScore: 50,
        questions: [
          {
            id: 'q-obj',
            text: 'Obj 1',
            type: 'single',
            options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }],
            correctAnswer: 'a',
            points: 5,
          },
          {
            id: 'q-essay',
            text: 'Explain Newtons second law',
            type: 'essay',
            points: 10,
          },
        ],
      }),
    });
    assert.equal(examRes.status, 201);
    const examId = examRes.body.exam.id;

    const takeRes = await server.request(`/api/exams/${examId}/take`, {
      headers: server.authHeaders(studentToken),
    });
    assert.equal(takeRes.status, 200);

    const submitRes = await server.request(`/api/exams/${examId}/submit`, {
      method: 'POST',
      headers: server.authHeaders(studentToken),
      body: JSON.stringify({
        answers: {
          'q-obj': 'a',
          'q-essay': 'Force equals mass times acceleration.',
        },
        timeSpentSeconds: 90,
      }),
    });
    assert.equal(submitRes.status, 201);
    assert.equal(submitRes.body.evaluationStatus, 'pending_manual');
    assert.equal(submitRes.body.score, 5);
    assert.equal(submitRes.body.totalMarks, 15);
    const submissionId = submitRes.body.submission.id;

    const studentEvalRes = await server.request(`/api/teacher/submissions/${submissionId}/evaluate`, {
      method: 'PATCH',
      headers: server.authHeaders(studentToken),
      body: JSON.stringify({ questionGrades: { 'q-essay': 10 } }),
    });
    assert.equal(studentEvalRes.status, 403);

    const negRes = await server.request(`/api/teacher/submissions/${submissionId}/evaluate`, {
      method: 'PATCH',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ questionGrades: { 'q-essay': -1 } }),
    });
    assert.equal(negRes.status, 400);

    const overRes = await server.request(`/api/teacher/submissions/${submissionId}/evaluate`, {
      method: 'PATCH',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ questionGrades: { 'q-essay': 11 } }),
    });
    assert.equal(overRes.status, 400);

    const evalRes = await server.request(`/api/teacher/submissions/${submissionId}/evaluate`, {
      method: 'PATCH',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        questionGrades: { 'q-essay': 8 },
        feedback: { 'q-essay': 'Well explained.' },
      }),
    });
    assert.equal(evalRes.status, 200);
    assert.equal(evalRes.body.submission.evaluationStatus, 'evaluated');
    assert.equal(evalRes.body.submission.score, 13);
    assert.equal(evalRes.body.submission.percentage, 87);
    assert.equal(evalRes.body.submission.feedback['q-essay'], 'Well explained.');
  });

  test('6. Question Bank create, PUT edit, ownership/class/immutable checks, and delete', async () => {
    const createQbRes = await server.request('/api/teacher/question-bank', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        text: 'What is acceleration due to gravity?',
        type: 'numerical',
        correctAnswer: '9.8',
        tolerance: 0.05,
        points: 4,
        subjectId: 'sub-phy',
        classId: 'cls-10',
        chapterName: 'Gravitation',
        difficulty: 'medium',
      }),
    });
    assert.equal(createQbRes.status, 201);
    const qbId = createQbRes.body.question.id;

    const studEdit = await server.request(`/api/teacher/question-bank/${qbId}`, {
      method: 'PUT',
      headers: server.authHeaders(studentToken),
      body: JSON.stringify({ text: 'Hacked' }),
    });
    assert.equal(studEdit.status, 403);

    const peerEdit = await server.request(`/api/teacher/question-bank/${qbId}`, {
      method: 'PUT',
      headers: server.authHeaders(teacher2Token),
      body: JSON.stringify({ text: 'Peer overwrite' }),
    });
    assert.equal(peerEdit.status, 403);

    const cls9Edit = await server.request(`/api/teacher/question-bank/${qbId}`, {
      method: 'PUT',
      headers: server.authHeaders(teacherCls9Token),
      body: JSON.stringify({ text: 'Cls9 overwrite' }),
    });
    assert.equal(cls9Edit.status, 403);

    const immutEdit = await server.request(`/api/teacher/question-bank/${qbId}`, {
      method: 'PUT',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ teacherId: 'usr-admin-1', text: 'Immutable test' }),
    });
    assert.equal(immutEdit.status, 403);

    const editRes = await server.request(`/api/teacher/question-bank/${qbId}`, {
      method: 'PUT',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        text: 'Updated value of g on Earth',
        type: 'numerical',
        correctAnswer: '9.81',
        tolerance: 0.01,
        points: 5,
      }),
    });
    assert.equal(editRes.status, 200);
    assert.equal(editRes.body.question.text, 'Updated value of g on Earth');
    assert.equal(editRes.body.question.correctAnswer, 9.81);
    assert.equal(editRes.body.question.points, 5);
    assert.equal(editRes.body.question.marks, 5);

    const delRes = await server.request(`/api/teacher/question-bank/${qbId}`, {
      method: 'DELETE',
      headers: server.authHeaders(teacherToken),
    });
    assert.equal(delRes.status, 200);
  });

  test('7. Parent multi-child exam review (?studentId=) and cross-child isolation', async () => {
    const examRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: 'All Divisions Physics Quiz',
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'all',
        status: 'published',
        durationMinutes: 20,
        startTime: isoOffsetMinutes(-5),
        endTime: isoOffsetMinutes(60),
        questions: [
          {
            id: 'q-all-1',
            text: 'Unit of power',
            type: 'single',
            options: [{ id: 'a', text: 'Watt' }, { id: 'b', text: 'Volt' }],
            correctAnswer: 'a',
            points: 10,
          },
        ],
      }),
    });
    assert.equal(examRes.status, 201);
    const examId = examRes.body.exam.id;

    const takeA = await server.request(`/api/exams/${examId}/take`, { headers: server.authHeaders(studentToken) });
    assert.equal(takeA.status, 200);
    const subA = await server.request(`/api/exams/${examId}/submit`, {
      method: 'POST',
      headers: server.authHeaders(studentToken),
      body: JSON.stringify({ answers: { 'q-all-1': 'a' }, timeSpentSeconds: 20 }),
    });
    assert.equal(subA.status, 201);

    const takeB = await server.request(`/api/exams/${examId}/take`, { headers: server.authHeaders(studentDiv10BToken) });
    assert.equal(takeB.status, 200);
    const subB = await server.request(`/api/exams/${examId}/submit`, {
      method: 'POST',
      headers: server.authHeaders(studentDiv10BToken),
      body: JSON.stringify({ answers: { 'q-all-1': 'b' }, timeSpentSeconds: 25 }),
    });
    assert.equal(subB.status, 201);

    const revA = await server.request(`/api/exams/${examId}/review?studentId=usr-student-demo`, {
      headers: server.authHeaders(parentToken),
    });
    assert.equal(revA.status, 200);
    assert.equal(revA.body.submission.score, 10);

    const revB = await server.request(`/api/exams/${examId}/review?studentId=${encodeURIComponent(studentDiv10BId)}`, {
      headers: server.authHeaders(parentToken),
    });
    assert.equal(revB.status, 200);
    assert.equal(revB.body.submission.score, 0);

    const revUnl = await server.request(`/api/exams/${examId}/review?studentId=${encodeURIComponent(unlinkedStudentId)}`, {
      headers: server.authHeaders(parentToken),
    });
    assert.equal(revUnl.status, 403);
  });

  test('8. Strict division filtering blocks div-10b from div-10a-only exam', async () => {
    const examRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: 'Div-10A Only Exam',
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        status: 'published',
        durationMinutes: 20,
        startTime: isoOffsetMinutes(-5),
        endTime: isoOffsetMinutes(60),
        questions: [
          {
            id: 'q-10a',
            text: '10A only',
            type: 'single',
            options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }],
            correctAnswer: 'a',
            points: 5,
          },
        ],
      }),
    });
    assert.equal(examRes.status, 201);
    const examId = examRes.body.exam.id;

    const listB = await server.request('/api/student/exams', {
      headers: server.authHeaders(studentDiv10BToken),
    });
    assert.equal(listB.status, 200);
    const examsB = Array.isArray(listB.body) ? listB.body : listB.body.exams;
    assert.equal(examsB.some((e: any) => e.id === examId), false);

    const takeB = await server.request(`/api/exams/${examId}/take`, {
      headers: server.authHeaders(studentDiv10BToken),
    });
    assert.equal(takeB.status, 403);
  });

  test('9. Question bank edits persist across server restart using an isolated DB', async () => {
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-p2c-persist-'));
    const customDbPath = path.join(customDir, 'db.json');
    let s1: TestServer | null = null;
    let s2: TestServer | null = null;

    try {
      s1 = await startTestServer({ DATABASE_URL: '', DB_FILE: customDbPath });
      const t1 = (await s1.login('teacher.demo', 'Teacher@Nexus2026', 'teacher')).token;

      const createRes = await s1.request('/api/teacher/question-bank', {
        method: 'POST',
        headers: s1.authHeaders(t1),
        body: JSON.stringify({
          text: 'Initial persistent question',
          type: 'short',
          correctAnswer: 'Ampere',
          points: 3,
          subjectId: 'sub-phy',
          classId: 'cls-10',
          chapterName: 'Electricity',
          difficulty: 'easy',
        }),
      });
      assert.equal(createRes.status, 201);
      const qId = createRes.body.question.id;

      const editRes = await s1.request(`/api/teacher/question-bank/${qId}`, {
        method: 'PUT',
        headers: s1.authHeaders(t1),
        body: JSON.stringify({
          text: 'Persisted edited question',
          correctAnswer: 'Volt',
          points: 6,
        }),
      });
      assert.equal(editRes.status, 200);
      await s1.stop();
      s1 = null;

      s2 = await startTestServer({ DATABASE_URL: '', DB_FILE: customDbPath });
      const t2 = (await s2.login('teacher.demo', 'Teacher@Nexus2026', 'teacher')).token;
      const listRes = await s2.request('/api/teacher/question-bank', {
        headers: s2.authHeaders(t2),
      });
      assert.equal(listRes.status, 200);
      const found = listRes.body.questions.find((q: any) => q.id === qId);
      assert.ok(found, 'Edited question should persist after restart');
      assert.equal(found.text, 'Persisted edited question');
      assert.equal(found.correctAnswer, 'Volt');
      assert.equal(found.points, 6);
      await s2.stop();
      s2 = null;
    } finally {
      if (s1) await s1.stop();
      if (s2) await s2.stop();
      fs.rmSync(customDir, { recursive: true, force: true });
    }
  });
});
