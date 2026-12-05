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

describe('Phase 2B Examination Integrity Remediation Suite', () => {
  let server: TestServer;
  let adminToken: string;
  let teacherToken: string;
  let studentToken: string;
  let teacherCls9Token: string;
  let student2Cls10Id: string;
  let student2Cls10Token: string;

  before(async () => {
    server = await startTestServer({ DATABASE_URL: '' });
    adminToken = (await server.login('admin', 'Admin@Nexus2026', 'superadmin')).token;
    teacherToken = (await server.login('teacher.demo', 'Teacher@Nexus2026', 'teacher')).token;
    studentToken = (await server.login('student.demo', 'Student@Nexus2026', 'student')).token;

    const ts = Date.now();
    const t9Res = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `P2B Cls9 Teacher ${ts}`,
        role: 'teacher',
        password: 'Teacher9@Pass2026',
        assignedSubjects: [{ classId: 'cls-9', divisionId: 'div-9a', subjectId: 'sub-cs' }],
      }),
    });
    assert.equal(t9Res.status, 201);
    teacherCls9Token = (await server.login(t9Res.body.username, 'Teacher9@Pass2026', 'teacher')).token;

    const s2Res = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `P2B Cls10 Student2 ${ts}`,
        role: 'student',
        classId: 'cls-10',
        divisionId: 'div-10a',
        rollNo: `P2B-${ts.toString().slice(-4)}`,
        password: 'Student2@Pass2026',
      }),
    });
    assert.equal(s2Res.status, 201);
    student2Cls10Id = s2Res.body.user.id;
    student2Cls10Token = (await server.login(s2Res.body.username, 'Student2@Pass2026', 'student')).token;
  });

  after(async () => {
    if (server) await server.stop();
  });

  test('P2B-TIMER-1: Server-authoritative personal timer blocks expired /take, /attempt/answers, /submit past grace, and preserves completed locks', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-p2b-timer-'));
    const dbFile = path.join(tmpDir, 'db.json');
    let srv: TestServer | null = null;
    try {
      const seed = await readDbJson(server.dbPath);
      fs.writeFileSync(dbFile, JSON.stringify(seed, null, 2), 'utf-8');

      srv = await startTestServer({ DB_FILE: dbFile, DATABASE_URL: '' });
      const tTok = (await srv.login('teacher.demo', 'Teacher@Nexus2026', 'teacher')).token;
      const sTok = (await srv.login('student.demo', 'Student@Nexus2026', 'student')).token;

      // Exam window open for 4 hours, but personal duration is 1 minute
      const createRes = await srv.request('/api/teacher/exams', {
        method: 'POST',
        headers: srv.authHeaders(tTok),
        body: JSON.stringify({
          title: 'Personal Timer Integrity Exam',
          subjectId: 'sub-phy',
          classId: 'cls-10',
          divisionId: 'div-10a',
          status: 'published',
          startTime: new Date(Date.now() - 60_000).toISOString(),
          endTime: new Date(Date.now() + 4 * 3600_000).toISOString(),
          durationMinutes: 1,
          passingScore: 50,
          questions: [
            {
              id: 'q-tm-1',
              text: 'Unit of Force?',
              type: 'single',
              options: [
                { id: 'opt-1', text: 'Newton' },
                { id: 'opt-2', text: 'Joule' },
              ],
              correctAnswer: 'opt-1',
              points: 10,
            },
          ],
        }),
      });
      assert.equal(createRes.status, 201);
      const examId = createRes.body.exam.id;

      // Start attempt & save initial answer while active
      const takeRes = await srv.request(`/api/exams/${examId}/take`, { headers: srv.authHeaders(sTok) });
      assert.equal(takeRes.status, 200);
      assert.ok(takeRes.body.attempt.remainingSeconds > 0 && takeRes.body.attempt.remainingSeconds <= 60);

      const saveActive = await srv.request(`/api/exams/${examId}/attempt/answers`, {
        method: 'PUT',
        headers: srv.authHeaders(sTok),
        body: JSON.stringify({ answers: { 'q-tm-1': 'opt-1' } }),
      });
      assert.equal(saveActive.status, 200);

      // Simulate personal timer elapsed by 75 seconds (past 1-min duration, INSIDE 60s transmission grace)
      await srv.stop();
      const dbGrace = await readDbJson(dbFile);
      const attGrace = dbGrace.examAttempts.find((a: any) => a.examId === examId && a.studentId === 'usr-student-demo');
      assert.ok(attGrace);
      attGrace.startedAt = new Date(Date.now() - 75_000).toISOString();
      fs.writeFileSync(dbFile, JSON.stringify(dbGrace, null, 2), 'utf-8');

      srv = await startTestServer({ DB_FILE: dbFile, DATABASE_URL: '' });
      const sTok2 = (await srv.login('student.demo', 'Student@Nexus2026', 'student')).token;

      // 1. Expired /take returns consistent locked response (403 locked: true, expired: true)
      const expiredTake = await srv.request(`/api/exams/${examId}/take`, { headers: srv.authHeaders(sTok2) });
      assert.equal(expiredTake.status, 403);
      assert.equal(expiredTake.body.locked, true);
      assert.equal(expiredTake.body.expired, true);
      assert.equal(expiredTake.body.remainingSeconds, 0);

      // 2. PUT /attempt/answers rejected after personal timer expiry & does NOT mutate savedAnswers
      const expiredPut = await srv.request(`/api/exams/${examId}/attempt/answers`, {
        method: 'PUT',
        headers: srv.authHeaders(sTok2),
        body: JSON.stringify({ answers: { 'q-tm-1': 'opt-2' } }),
      });
      assert.equal(expiredPut.status, 403);
      assert.equal(expiredPut.body.expired, true);
      const dbAfterExpiredPut = await readDbJson(dbFile);
      assert.equal(
        dbAfterExpiredPut.examAttempts.find((a: any) => a.examId === examId)?.savedAnswers['q-tm-1'],
        'opt-1'
      );

      // 3. Submit within 60s grace succeeds (startedAt 75s ago -> 15s past 1-min duration, within 60s grace)
      const graceSubmit = await srv.request(`/api/exams/${examId}/submit`, {
        method: 'POST',
        headers: srv.authHeaders(sTok2),
        body: JSON.stringify({ answers: { 'q-tm-1': 'opt-1' } }),
      });
      assert.equal(graceSubmit.status, 201);
      assert.equal(graceSubmit.body.score, 10);

      // 4. Completed attempt rejects new answers & duplicate submission
      const closedPut = await srv.request(`/api/exams/${examId}/attempt/answers`, {
        method: 'PUT',
        headers: srv.authHeaders(sTok2),
        body: JSON.stringify({ answers: { 'q-tm-1': 'opt-2' } }),
      });
      assert.ok([400, 403].includes(closedPut.status));

      const dupSubmit = await srv.request(`/api/exams/${examId}/submit`, {
        method: 'POST',
        headers: srv.authHeaders(sTok2),
        body: JSON.stringify({ answers: { 'q-tm-1': 'opt-2' } }),
      });
      assert.equal(dupSubmit.status, 409);

      // 5. Past 60s grace period: second student starts & expires > 125s ago -> POST /submit rejected 403 & DB unchanged
      const s2Tok = (await srv.login(
        (await readDbJson(dbFile)).users.find((u: any) => u.id === student2Cls10Id).username,
        'Student2@Pass2026',
        'student'
      )).token;
      assert.equal((await srv.request(`/api/exams/${examId}/take`, { headers: srv.authHeaders(s2Tok) })).status, 200);

      await srv.stop();
      const dbPastGrace = await readDbJson(dbFile);
      const att2 = dbPastGrace.examAttempts.find((a: any) => a.examId === examId && a.studentId === student2Cls10Id);
      att2.startedAt = new Date(Date.now() - 135_000).toISOString(); // 75s past 1m deadline > 60s grace
      const subCountBefore = dbPastGrace.submissions.length;
      const bonusBefore = Number(dbPastGrace.users.find((u: any) => u.id === student2Cls10Id).bonusPoints) || 0;
      fs.writeFileSync(dbFile, JSON.stringify(dbPastGrace, null, 2), 'utf-8');

      srv = await startTestServer({ DB_FILE: dbFile, DATABASE_URL: '' });
      const s2Tok2 = (await srv.login(
        (await readDbJson(dbFile)).users.find((u: any) => u.id === student2Cls10Id).username,
        'Student2@Pass2026',
        'student'
      )).token;
      const lateSubmit = await srv.request(`/api/exams/${examId}/submit`, {
        method: 'POST',
        headers: srv.authHeaders(s2Tok2),
        body: JSON.stringify({ answers: { 'q-tm-1': 'opt-1' } }),
      });
      assert.equal(lateSubmit.status, 403);
      assert.equal(lateSubmit.body.expired, true);

      const dbFinal = await readDbJson(dbFile);
      assert.equal(dbFinal.submissions.length, subCountBefore);
      assert.equal(Number(dbFinal.users.find((u: any) => u.id === student2Cls10Id).bonusPoints) || 0, bonusBefore);
    } finally {
      if (srv) await srv.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('P2B-RESCHED-1: Reschedule resets attempt timer & answers, isolates old proctoring, preserves audit history, and reverses bonusPoints once', async () => {
    const createRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: 'Reschedule & Bonus Reversal Exam',
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        status: 'published',
        startTime: new Date(Date.now() - 60_000).toISOString(),
        endTime: new Date(Date.now() + 3600_000).toISOString(),
        durationMinutes: 20,
        passingScore: 50,
        questions: [
          {
            id: 'q-res-1',
            text: 'SI unit of energy?',
            type: 'single',
            options: [
              { id: 'opt-1', text: 'Joule' },
              { id: 'opt-2', text: 'Watt' },
            ],
            correctAnswer: 'opt-1',
            points: 10,
          },
        ],
      }),
    });
    assert.equal(createRes.status, 201);
    const examId = createRes.body.exam.id;

    // Student 2 starts exam, answers, hits 3 violations -> flagged & submitted (+100 bonus)
    const dbBefore = await readDbJson(server.dbPath);
    const initialBonus = Number(dbBefore.users.find((u: any) => u.id === student2Cls10Id).bonusPoints) || 0;

    const take1 = await server.request(`/api/exams/${examId}/take`, { headers: server.authHeaders(student2Cls10Token) });
    assert.equal(take1.status, 200);
    const oldAttemptId = take1.body.attempt.id;

    assert.equal(
      (await server.request(`/api/exams/${examId}/attempt/answers`, {
        method: 'PUT',
        headers: server.authHeaders(student2Cls10Token),
        body: JSON.stringify({ answers: { 'q-res-1': 'opt-1' } }),
      })).status,
      200
    );

    for (let i = 1; i <= 3; i++) {
      const ch = await server.request('/api/student/cheating-event', {
        method: 'POST',
        headers: server.authHeaders(student2Cls10Token),
        body: JSON.stringify({ examId, violationCount: i, reason: 'blur', eventId: `evt-r-${i}` }),
      });
      assert.equal(ch.status, 200);
    }

    const sub1 = await server.request(`/api/exams/${examId}/submit`, {
      method: 'POST',
      headers: server.authHeaders(student2Cls10Token),
      body: JSON.stringify({ answers: { 'q-res-1': 'opt-1' }, cheatingLog: { violationCount: 3, cheatingFlagged: true } }),
    });
    assert.equal(sub1.status, 201);
    assert.equal(sub1.body.submission.cheatingFlagged, true);
    const sub1Id = sub1.body.submission.id;

    const dbAfterSub1 = await readDbJson(server.dbPath);
    assert.equal(dbAfterSub1.users.find((u: any) => u.id === student2Cls10Id).bonusPoints, initialBonus + 100);

    // Reschedule twice -> bonusPoints reversed EXACTLY ONCE
    const resched1 = await server.request('/api/teacher/reschedule', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ submissionId: sub1Id }),
    });
    assert.equal(resched1.status, 200);

    const resched2 = await server.request('/api/teacher/reschedule', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ submissionId: sub1Id }),
    });
    assert.equal(resched2.status, 200);

    const dbAfterResched = await readDbJson(server.dbPath);
    assert.equal(dbAfterResched.users.find((u: any) => u.id === student2Cls10Id).bonusPoints, initialBonus);

    // Historical submission & cheating evidence preserved with superseded/rescheduled markers
    const histSub = dbAfterResched.submissions.find((s: any) => s.id === sub1Id);
    assert.ok(histSub && histSub.rescheduled === true && histSub.bonusPointsReversed === true);
    assert.ok(
      dbAfterResched.cheatingAudits.some(
        (c: any) => c.studentId === student2Cls10Id && c.examId === examId && c.superseded === true
      )
    );

    // Retake receives fresh attempt ID, fresh startedAt, blank savedAnswers, and 0 violations
    const take2 = await server.request(`/api/exams/${examId}/take`, { headers: server.authHeaders(student2Cls10Token) });
    assert.equal(take2.status, 200);
    assert.notEqual(take2.body.attempt.id, oldAttemptId);
    assert.deepEqual(take2.body.attempt.savedAnswers, {});
    assert.equal(take2.body.attempt.serverViolationCount, 0);
    assert.ok(take2.body.attempt.remainingSeconds > 1100);

    // Autosave and clean retake submit succeed without old cheating contamination
    assert.equal(
      (await server.request(`/api/exams/${examId}/attempt/answers`, {
        method: 'PUT',
        headers: server.authHeaders(student2Cls10Token),
        body: JSON.stringify({ answers: { 'q-res-1': 'opt-2' } }),
      })).status,
      200
    );

    const sub2 = await server.request(`/api/exams/${examId}/submit`, {
      method: 'POST',
      headers: server.authHeaders(student2Cls10Token),
      body: JSON.stringify({ answers: { 'q-res-1': 'opt-2' }, cheatingLog: { violationCount: 0, cheatingFlagged: false } }),
    });
    assert.equal(sub2.status, 201);
    assert.equal(sub2.body.submission.cheatingFlagged, false);
    assert.equal(sub2.body.submission.cheatingDetails.violationCount, 0);
    assert.equal(sub2.body.submission.score, 0);
  });

  test('P2B-PERSIST-1: All five persistence fixes survive server restart and bonus reversal clamps at zero', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-p2b-persist-'));
    const customDbPath = path.join(tmpDir, 'db.json');
    let srv: TestServer | null = null;
    try {
      const seed = await readDbJson(server.dbPath);
      fs.writeFileSync(customDbPath, JSON.stringify(seed, null, 2), 'utf-8');

      srv = await startTestServer({ DB_FILE: customDbPath, DATABASE_URL: '' });
      let aTok = (await srv.login('admin', 'Admin@Nexus2026', 'superadmin')).token;
      let tTok = (await srv.login('teacher.demo', 'Teacher@Nexus2026', 'teacher')).token;
      let sTok = (await srv.login('student.demo', 'Student@Nexus2026', 'student')).token;

      // 1. Create QB question -> delete it
      const qbRes = await srv.request('/api/teacher/question-bank', {
        method: 'POST',
        headers: srv.authHeaders(tTok),
        body: JSON.stringify({
          text: 'Persist Delete Q',
          options: ['A', 'B'],
          correctAnswer: 'A',
          subjectId: 'sub-phy',
          classId: 'cls-10',
        }),
      });
      assert.equal(qbRes.status, 201);
      const qbId = qbRes.body.question.id;
      assert.equal(
        (await srv.request(`/api/teacher/question-bank/${qbId}`, {
          method: 'DELETE',
          headers: srv.authHeaders(tTok),
        })).status,
        200
      );

      // 2. Academic rules update
      const rulesBefore = await srv.request('/api/teacher/academic-rules', {
        headers: srv.authHeaders(tTok),
      });
      const updatedTiers = [
        ...(rulesBefore.body.config?.standingTiers || []),
      ];
      if (updatedTiers.length > 0) {
        updatedTiers[0] = { ...updatedTiers[0], minAveragePercentage: 92 };
      }
      assert.equal(
        (await srv.request('/api/teacher/academic-rules', {
          method: 'PUT',
          headers: srv.authHeaders(aTok),
          body: JSON.stringify({ standingTiers: updatedTiers }),
        })).status,
        200
      );

      // 3. Create 2 exams: one for cheating-event & reschedule persistence, one for submission delete
      const ex1Res = await srv.request('/api/teacher/exams', {
        method: 'POST',
        headers: srv.authHeaders(tTok),
        body: JSON.stringify({
          title: 'Persist Cheat & Reschedule Exam',
          subjectId: 'sub-phy',
          classId: 'cls-10',
          divisionId: 'div-10a',
          status: 'published',
          startTime: new Date(Date.now() - 60_000).toISOString(),
          endTime: new Date(Date.now() + 3600_000).toISOString(),
          durationMinutes: 30,
          passingScore: 50,
          questions: [{ id: 'qp-1', text: 'Q', type: 'single', options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], correctAnswer: 'a', points: 10 }],
        }),
      });
      const ex1Id = ex1Res.body.exam.id;

      // Student takes ex1, gets 1 violation (to test proctoring persistence across restart)
      assert.equal((await srv.request(`/api/exams/${ex1Id}/take`, { headers: srv.authHeaders(sTok) })).status, 200);
      const chPersist = await srv.request('/api/student/cheating-event', {
        method: 'POST',
        headers: srv.authHeaders(sTok),
        body: JSON.stringify({ examId: ex1Id, violationCount: 1, reason: 'tab switch', eventId: 'evt-persist-1' }),
      });
      assert.equal(chPersist.status, 200);

      // Second exam submitted & deleted
      const ex2Res = await srv.request('/api/teacher/exams', {
        method: 'POST',
        headers: srv.authHeaders(tTok),
        body: JSON.stringify({
          title: 'Persist Delete Submission Exam',
          subjectId: 'sub-phy',
          classId: 'cls-10',
          divisionId: 'div-10a',
          status: 'published',
          startTime: new Date(Date.now() - 60_000).toISOString(),
          endTime: new Date(Date.now() + 3600_000).toISOString(),
          durationMinutes: 30,
          passingScore: 50,
          questions: [{ id: 'qp-2', text: 'Q', type: 'single', options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], correctAnswer: 'a', points: 10 }],
        }),
      });
      const ex2Id = ex2Res.body.exam.id;
      const sub2Res = await srv.request(`/api/exams/${ex2Id}/submit`, {
        method: 'POST',
        headers: srv.authHeaders(sTok),
        body: JSON.stringify({ answers: { 'qp-2': 'a' } }),
      });
      assert.equal(sub2Res.status, 201);
      const sub2Id = sub2Res.body.submission.id;

      assert.equal(
        (await srv.request(`/api/teacher/submissions/${sub2Id}`, {
          method: 'DELETE',
          headers: srv.authHeaders(tTok),
        })).status,
        200
      );

      // Simulate full server restart against same persistent customDbPath
      await srv.stop();
      srv = await startTestServer({ DB_FILE: customDbPath, DATABASE_URL: '' });
      tTok = (await srv.login('teacher.demo', 'Teacher@Nexus2026', 'teacher')).token;
      sTok = (await srv.login('student.demo', 'Student@Nexus2026', 'student')).token;

      const dbRestarted = await readDbJson(customDbPath);
      // QB delete persisted
      assert.equal(dbRestarted.questionBank.some((q: any) => q.id === qbId), false);
      // Academic rules persisted
      if (updatedTiers.length > 0) {
        assert.equal(dbRestarted.academicConfig.standingTiers[0].minAveragePercentage, 92);
      }
      // Submission delete + archive persisted
      assert.equal(dbRestarted.submissions.some((s: any) => s.id === sub2Id), false);
      assert.ok(dbRestarted.submissionAudits.some((a: any) => a.id === sub2Id && a.archivedReason === 'submission_deleted'));

      // Proctoring violation persisted and hydrated via /take after restart
      const takeAfterRestart = await srv.request(`/api/exams/${ex1Id}/take`, {
        headers: srv.authHeaders(sTok),
      });
      assert.equal(takeAfterRestart.status, 200);
      assert.equal(takeAfterRestart.body.attempt.serverViolationCount, 1);

      // Reschedule persisted across restart
      assert.equal(
        (await srv.request('/api/teacher/reschedule', {
          method: 'POST',
          headers: srv.authHeaders(tTok),
          body: JSON.stringify({ studentId: 'usr-student-demo', examId: ex1Id }),
        })).status,
        200
      );
      await srv.stop();
      srv = await startTestServer({ DB_FILE: customDbPath, DATABASE_URL: '' });
      sTok = (await srv.login('student.demo', 'Student@Nexus2026', 'student')).token;

      const takeAfterReschedRestart = await srv.request(`/api/exams/${ex1Id}/take`, {
        headers: srv.authHeaders(sTok),
      });
      assert.equal(takeAfterReschedRestart.status, 200);
      assert.equal(takeAfterReschedRestart.body.attempt.serverViolationCount, 0);

      // 4. Verify bonusPoints reversal clamps at 0 even if current student bonusPoints < bonusPointsAwarded
      await srv.stop();
      const seedClamp = await readDbJson(customDbPath);
      const st = seedClamp.users.find((u: any) => u.id === 'usr-student-demo');
      st.bonusPoints = 15;
      seedClamp.submissions.unshift({
        id: 'subm-clamp-check',
        examId: ex1Id,
        examTitle: 'Clamp Check',
        subjectName: 'Physics',
        studentId: 'usr-student-demo',
        studentName: st.name,
        studentRollNo: st.rollNo,
        classId: 'cls-10',
        divisionId: 'div-10a',
        answers: {},
        score: 10,
        totalMarks: 10,
        percentage: 100,
        passed: true,
        bonusPointsAwarded: 100,
        bonusPointsReversed: false,
        submittedAt: new Date().toISOString(),
        cheatingFlagged: false,
        rescheduled: false,
      });
      fs.writeFileSync(customDbPath, JSON.stringify(seedClamp, null, 2), 'utf-8');

      srv = await startTestServer({ DB_FILE: customDbPath, DATABASE_URL: '' });
      const clampTeach = (await srv.login('teacher.demo', 'Teacher@Nexus2026', 'teacher')).token;
      assert.equal(
        (await srv.request('/api/teacher/submissions/subm-clamp-check', {
          method: 'DELETE',
          headers: srv.authHeaders(clampTeach),
        })).status,
        200
      );
      const dbClamped = await readDbJson(customDbPath);
      assert.equal(dbClamped.users.find((u: any) => u.id === 'usr-student-demo').bonusPoints, 0);
    } finally {
      if (srv) await srv.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('P2B-PROCTOR-1: Duplicate cheating events do not inflate, client cannot reduce count, and 3rd strike flags submit', async () => {
    const exRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: 'Proctoring Dedup & 3rd Strike Exam',
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        status: 'published',
        startTime: new Date(Date.now() - 60_000).toISOString(),
        endTime: new Date(Date.now() + 3600_000).toISOString(),
        durationMinutes: 20,
        passingScore: 50,
        questions: [{ id: 'q-pr-1', text: 'Q', type: 'single', options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], correctAnswer: 'a', points: 10 }],
      }),
    });
    const examId = exRes.body.exam.id;

    // Duplicate requests with same eventId keep count at 1
    const e1a = await server.request('/api/student/cheating-event', {
      method: 'POST',
      headers: server.authHeaders(studentToken),
      body: JSON.stringify({ examId, violationCount: 1, reason: 'blur', eventId: 'evt-dup-1' }),
    });
    const e1b = await server.request('/api/student/cheating-event', {
      method: 'POST',
      headers: server.authHeaders(studentToken),
      body: JSON.stringify({ examId, violationCount: 1, reason: 'blur', eventId: 'evt-dup-1' }),
    });
    assert.equal(e1a.status, 200);
    assert.equal(e1b.status, 200);
    assert.equal(e1a.body.violationCount, 1);
    assert.equal(e1b.body.violationCount, 1);
    assert.equal(e1b.body.duplicate, true);

    // Strike 2: even if client tries sending violationCount: 0, server never decrements and moves to 2
    const e2 = await server.request('/api/student/cheating-event', {
      method: 'POST',
      headers: server.authHeaders(studentToken),
      body: JSON.stringify({ examId, violationCount: 0, reason: 'blur', eventId: 'evt-dup-2' }),
    });
    assert.equal(e2.status, 200);
    assert.equal(e2.body.violationCount, 2);

    // Strike 3 recorded on server; submit even with spoofed cheatingLog { violationCount: 2, cheatingFlagged: false }
    const e3 = await server.request('/api/student/cheating-event', {
      method: 'POST',
      headers: server.authHeaders(studentToken),
      body: JSON.stringify({ examId, violationCount: 3, reason: 'blur', eventId: 'evt-dup-3' }),
    });
    assert.equal(e3.status, 200);
    assert.equal(e3.body.violationCount, 3);

    // Refresh /take reflects 3 violations
    const takeCheck = await server.request(`/api/exams/${examId}/take`, { headers: server.authHeaders(studentToken) });
    assert.equal(takeCheck.status, 200);
    assert.equal(takeCheck.body.attempt.serverViolationCount, 3);

    const submit = await server.request(`/api/exams/${examId}/submit`, {
      method: 'POST',
      headers: server.authHeaders(studentToken),
      body: JSON.stringify({ answers: { 'q-pr-1': 'a' }, cheatingLog: { violationCount: 2, cheatingFlagged: false } }),
    });
    assert.equal(submit.status, 201);
    assert.equal(submit.body.result.cheatingFlagged, true);
    assert.equal(submit.body.submission.cheatingDetails.violationCount, 3);
  });

  test('P2B-MARKS-1: Marks/points remain consistent across create, edit, bulk upload, and grading including zero values', async () => {
    // 1. Create using `marks` field + passingScore: 0 (must preserve 0 instead of 40)
    const exRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: 'Marks Parity & Zero Preserved Exam',
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        status: 'published',
        startTime: new Date(Date.now() - 60_000).toISOString(),
        endTime: new Date(Date.now() + 3600_000).toISOString(),
        durationMinutes: 30,
        passingScore: 0,
        questions: [
          { id: 'qm-1', text: '5 marks question', type: 'single', options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], correctAnswer: 'a', marks: 5 },
          { id: 'qm-2', text: '0 marks practice question', type: 'single', options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], correctAnswer: 'a', points: 0 },
        ],
      }),
    });
    assert.equal(exRes.status, 201);
    assert.equal(exRes.body.exam.totalMarks, 5);
    assert.equal(exRes.body.exam.passingScore, 0);
    assert.equal(exRes.body.exam.questions[0].points, 5);
    assert.equal(exRes.body.exam.questions[1].points, 0);

    // Edit preserving marks=0 and passingScore=0
    const editRes = await server.request(`/api/teacher/exams/${exRes.body.exam.id}`, {
      method: 'PUT',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        questions: [
          { id: 'qm-1', text: '6 marks', type: 'single', options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], correctAnswer: 'a', marks: 6 },
          { id: 'qm-2', text: '0 marks', type: 'single', options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], correctAnswer: 'a', marks: 0 },
        ],
        passingScore: 0,
      }),
    });
    assert.equal(editRes.status, 200);
    assert.equal(editRes.body.exam.totalMarks, 6);
    assert.equal(editRes.body.exam.passingScore, 0);

    // Submit all incorrect -> score 0/6 (0%), passingScore: 0 => passed: true (no division-by-zero / nullish coercion bug)
    const subZero = await server.request(`/api/exams/${exRes.body.exam.id}/submit`, {
      method: 'POST',
      headers: server.authHeaders(studentToken),
      body: JSON.stringify({ answers: { 'qm-1': 'wrong', 'qm-2': 'a' } }),
    });
    assert.equal(subZero.status, 201);
    assert.equal(subZero.body.score, 0);
    assert.equal(subZero.body.totalMarks, 6);
    assert.equal(subZero.body.percentage, 0);
    assert.equal(subZero.body.passed, true);

    // All-0-points exam: no NaN/Infinity division by zero!
    const zeroTotalEx = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: 'All Zero Marks Safe Exam',
        subjectId: 'sub-phy',
        classId: 'cls-10',
        divisionId: 'div-10a',
        status: 'published',
        startTime: new Date(Date.now() - 60_000).toISOString(),
        endTime: new Date(Date.now() + 3600_000).toISOString(),
        durationMinutes: 15,
        passingScore: 0,
        questions: [{ id: 'qz-1', text: 'Survey', type: 'single', options: [{ id: 'a', text: 'Yes' }, { id: 'b', text: 'No' }], correctAnswer: 'a', points: 0 }],
      }),
    });
    assert.equal(zeroTotalEx.status, 201);
    assert.equal(zeroTotalEx.body.exam.totalMarks, 0);

    const zeroTotalSub = await server.request(`/api/exams/${zeroTotalEx.body.exam.id}/submit`, {
      method: 'POST',
      headers: server.authHeaders(student2Cls10Token),
      body: JSON.stringify({ answers: { 'qz-1': 'a' } }),
    });
    assert.equal(zeroTotalSub.status, 201);
    assert.equal(zeroTotalSub.body.totalMarks, 0);
    assert.equal(zeroTotalSub.body.percentage, 0);

    // Bulk upload using marks=3 & passingScore=0 preserves consistent values
    const bulkRes = await server.request('/api/teacher/bulk-questions', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        questions: [{ text: 'Bulk Q1', type: 'single', options: [{ id: 'a', text: '1' }, { id: 'b', text: '2' }], correctAnswer: 'a', marks: 3, classId: 'cls-10', subjectId: 'sub-phy' }],
        autoScheduleExam: true,
        examDetails: {
          title: 'Bulk Marks Exam',
          classId: 'cls-10',
          divisionId: 'div-10a',
          subjectId: 'sub-phy',
          durationMinutes: 20,
          passingScore: 0,
        },
      }),
    });
    assert.equal(bulkRes.status, 201);
    assert.equal(bulkRes.body.exam.totalMarks, 3);
    assert.equal(bulkRes.body.exam.passingScore, 0);
  });

  test('P2B-VALID-1: Invalid schedule, class, division, subject, teacher authorization, and passingScore are rejected atomically', async () => {
    const dbBefore = await readDbJson(server.dbPath);
    const examCountBefore = dbBefore.exams.length;
    const qbCountBefore = dbBefore.questionBank.length;

    const invalidCreatePayloads = [
      { title: 'No Class', subjectId: 'sub-phy', classId: '' }, // empty classId -> 400
      { title: 'Bad Class', subjectId: 'sub-phy', classId: 'cls-nonexistent' }, // nonexistent class -> 400
      { title: 'Bad Subject', subjectId: 'sub-fake', classId: 'cls-10' }, // nonexistent subject -> 400
      { title: 'Wrong Class Subject', subjectId: 'sub-soc', classId: 'cls-9', useAdmin: true }, // cls-9 doesn't offer sub-soc -> 400
      { title: 'Bad Division', subjectId: 'sub-phy', classId: 'cls-10', divisionId: 'div-9a' }, // division belongs to cls-9 -> 400
      { title: 'Bad Dates', subjectId: 'sub-phy', classId: 'cls-10', startTime: 'not-a-date', endTime: new Date().toISOString() },
      {
        title: 'Start After End',
        subjectId: 'sub-phy',
        classId: 'cls-10',
        startTime: new Date(Date.now() + 7200_000).toISOString(),
        endTime: new Date(Date.now() + 3600_000).toISOString(),
      },
      { title: 'Zero Duration', subjectId: 'sub-phy', classId: 'cls-10', durationMinutes: 0 },
      { title: 'Negative Duration', subjectId: 'sub-phy', classId: 'cls-10', durationMinutes: -10 },
      { title: 'Passing Negative', subjectId: 'sub-phy', classId: 'cls-10', passingScore: -1 },
      { title: 'Passing Over 100', subjectId: 'sub-phy', classId: 'cls-10', passingScore: 101 },
    ];

    for (const p of invalidCreatePayloads) {
      const { useAdmin, ...body } = p as any;
      const res = await server.request('/api/teacher/exams', {
        method: 'POST',
        headers: server.authHeaders(useAdmin ? adminToken : teacherToken),
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 400, `Expected 400 for "${p.title}", got ${res.status}`);
    }

    // Teacher assigned to sub-phy/sub-math in cls-10 cannot create exam for sub-cs -> 403
    const unauthSubjectRes = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        title: 'Unassigned Subject Exam',
        subjectId: 'sub-cs',
        classId: 'cls-10',
        divisionId: 'div-10a',
      }),
    });
    assert.equal(unauthSubjectRes.status, 403);

    // Bulk upload with invalid autoScheduleExam config leaves DB completely untouched
    const invalidBulkRes = await server.request('/api/teacher/bulk-questions', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        questions: [{ text: 'Q1', classId: 'cls-10', subjectId: 'sub-phy', options: ['A'], correctAnswer: 'A' }],
        autoScheduleExam: true,
        examDetails: {
          title: 'Invalid Bulk Window',
          classId: 'cls-10',
          divisionId: 'div-10a',
          subjectId: 'sub-phy',
          durationMinutes: -5,
          passingScore: 120,
        },
      }),
    });
    assert.equal(invalidBulkRes.status, 400);

    // Invalid PUT edit leaves target exam untouched
    const validEx = await server.request('/api/teacher/exams', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ title: 'Valid Edit Guard', subjectId: 'sub-phy', classId: 'cls-10', divisionId: 'div-10a' }),
    });
    assert.equal(validEx.status, 201);
    const badPut = await server.request(`/api/teacher/exams/${validEx.body.exam.id}`, {
      method: 'PUT',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ durationMinutes: -1, passingScore: 150 }),
    });
    assert.equal(badPut.status, 400);

    const dbAfter = await readDbJson(server.dbPath);
    assert.equal(dbAfter.exams.length, examCountBefore + 1); // only validEx added
    assert.equal(dbAfter.questionBank.length, qbCountBefore);
    assert.equal(dbAfter.exams.find((e: any) => e.id === validEx.body.exam.id).durationMinutes, 30);
  });

  test('P2B-DEL-1: Exam deletion cleans active submissions/attempts, preserves audits, reverses bonus, and unauthorized teachers are blocked', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-p2b-del-'));
    const customDbPath = path.join(tmpDir, 'db.json');
    let srv: TestServer | null = null;
    try {
      const seed = await readDbJson(server.dbPath);
      fs.writeFileSync(customDbPath, JSON.stringify(seed, null, 2), 'utf-8');

      srv = await startTestServer({ DB_FILE: customDbPath, DATABASE_URL: '' });
      const tTok = (await srv.login('teacher.demo', 'Teacher@Nexus2026', 'teacher')).token;
      const sTok = (await srv.login('student.demo', 'Student@Nexus2026', 'student')).token;
      const t9User = seed.users.find((u: any) => u.role === 'teacher' && u.id !== 'usr-teacher-demo');
      const t9Tok = (await srv.login(t9User.username, 'Teacher9@Pass2026', 'teacher')).token;
      const s2User = seed.users.find((u: any) => u.id === student2Cls10Id);
      const s2Tok = (await srv.login(s2User.username, 'Student2@Pass2026', 'student')).token;

      const exRes = await srv.request('/api/teacher/exams', {
        method: 'POST',
        headers: srv.authHeaders(tTok),
        body: JSON.stringify({
          title: 'Exam Deletion Cleanup Target',
          subjectId: 'sub-phy',
          classId: 'cls-10',
          divisionId: 'div-10a',
          status: 'published',
          startTime: new Date(Date.now() - 60_000).toISOString(),
          endTime: new Date(Date.now() + 3600_000).toISOString(),
          durationMinutes: 20,
          passingScore: 40,
          questions: [{ id: 'qd-ex-1', text: 'Q', type: 'single', options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], correctAnswer: 'a', points: 10 }],
        }),
      });
      assert.equal(exRes.status, 201);
      const examId = exRes.body.exam.id;

      // Student 1 starts & leaves in_progress attempt; Student 2 submits (+100 bonus) with a cheating strike
      assert.equal((await srv.request(`/api/exams/${examId}/take`, { headers: srv.authHeaders(sTok) })).status, 200);
      assert.equal((await srv.request(`/api/exams/${examId}/take`, { headers: srv.authHeaders(s2Tok) })).status, 200);
      await srv.request('/api/student/cheating-event', {
        method: 'POST',
        headers: srv.authHeaders(s2Tok),
        body: JSON.stringify({ examId, violationCount: 1, eventId: 'evt-del-1' }),
      });
      const dbBeforeSubmit = await readDbJson(customDbPath);
      const bonusBefore = Number(dbBeforeSubmit.users.find((u: any) => u.id === student2Cls10Id).bonusPoints) || 0;

      const subRes = await srv.request(`/api/exams/${examId}/submit`, {
        method: 'POST',
        headers: srv.authHeaders(s2Tok),
        body: JSON.stringify({ answers: { 'qd-ex-1': 'a' } }),
      });
      assert.equal(subRes.status, 201);
      const submId = subRes.body.submission.id;

      // Unauthorized teacher (cls9 teacher) cannot delete cls-10 exam, submission, or academic rules
      assert.equal((await srv.request(`/api/teacher/exams/${examId}`, { method: 'DELETE', headers: srv.authHeaders(t9Tok) })).status, 403);
      assert.equal((await srv.request(`/api/teacher/submissions/${submId}`, { method: 'DELETE', headers: srv.authHeaders(t9Tok) })).status, 403);
      assert.equal((await srv.request('/api/teacher/reschedule', { method: 'POST', headers: srv.authHeaders(t9Tok), body: JSON.stringify({ submissionId: submId }) })).status, 403);
      assert.equal((await srv.request('/api/teacher/academic-rules', { method: 'PUT', headers: srv.authHeaders(t9Tok), body: JSON.stringify({ standingTiers: [] }) })).status, 403);

      // Owner deletes exam -> active attempts & submissions purged, bonus reversed, audits preserved, persisted on restart
      const delRes = await srv.request(`/api/teacher/exams/${examId}`, {
        method: 'DELETE',
        headers: srv.authHeaders(tTok),
      });
      assert.equal(delRes.status, 200);

      await srv.stop();
      srv = await startTestServer({ DB_FILE: customDbPath, DATABASE_URL: '' });
      const dbAfter = await readDbJson(customDbPath);
      assert.equal(dbAfter.exams.some((e: any) => e.id === examId), false);
      assert.equal(dbAfter.submissions.some((s: any) => s.examId === examId), false);
      assert.equal(dbAfter.examAttempts.some((a: any) => a.examId === examId), false);
      assert.ok(dbAfter.submissionAudits.some((a: any) => a.id === submId && a.archivedReason === 'exam_deleted'));
      assert.ok(dbAfter.cheatingAudits.some((c: any) => c.examId === examId && c.superseded === true));
      assert.equal(dbAfter.users.find((u: any) => u.id === student2Cls10Id).bonusPoints, bonusBefore);
    } finally {
      if (srv) await srv.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
