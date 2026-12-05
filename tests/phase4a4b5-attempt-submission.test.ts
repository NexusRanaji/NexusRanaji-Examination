import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  PostgresAttemptSubmissionRepository,
  computeServerAttemptTiming,
  EXAM_SUBMIT_GRACE_MS,
  PoolLike,
  AppDatabaseError,
} from '../server/postgres/index.ts';

interface MockDbState {
  users: Array<{ id: string; bonus_points: number }>;
  exams: Array<{
    id: string;
    class_id: string;
    division_id: string | null;
    teacher_id: string | null;
    status: string;
    start_time: string;
    end_time: string;
    duration_minutes: number;
    passing_score: number;
    total_marks: number;
  }>;
  examQuestions: Array<{
    id: string;
    exam_id: string;
    position: number;
    type: string;
    options: any[];
    correct_answer: any;
    tolerance: number | null;
    points: number;
  }>;
  teacherAssignments: Array<{ teacher_id: string; class_id: string }>;
  examAttempts: Array<any>;
  submissions: Array<any>;
  submissionAudits: Array<any>;
  cheatingAudits: Array<any>;
}

function createStatefulMockPool(initial?: Partial<MockDbState>) {
  const committed: MockDbState = {
    users: initial?.users
      ? structuredClone(initial.users)
      : [
          { id: 'stu-1', bonus_points: 10 },
          { id: 'stu-2', bonus_points: 0 },
        ],
    exams: initial?.exams
      ? structuredClone(initial.exams)
      : [
          {
            id: 'exam-obj',
            class_id: 'cls-10',
            division_id: null,
            teacher_id: 'tch-1',
            status: 'published',
            start_time: '2026-06-01T09:00:00.000Z',
            end_time: '2026-06-01T11:00:00.000Z',
            duration_minutes: 30,
            passing_score: 40,
            total_marks: 10,
          },
          {
            id: 'exam-subj',
            class_id: 'cls-10',
            division_id: null,
            teacher_id: 'tch-1',
            status: 'published',
            start_time: '2026-06-01T09:00:00.000Z',
            end_time: '2026-06-01T11:00:00.000Z',
            duration_minutes: 60,
            passing_score: 50,
            total_marks: 10,
          },
        ],
    examQuestions: initial?.examQuestions
      ? structuredClone(initial.examQuestions)
      : [
          {
            id: 'q1',
            exam_id: 'exam-obj',
            position: 0,
            type: 'single',
            options: [
              { id: 'a', text: '3' },
              { id: 'b', text: '4' },
            ],
            correct_answer: 'b',
            tolerance: null,
            points: 5,
          },
          {
            id: 'q2',
            exam_id: 'exam-obj',
            position: 1,
            type: 'numerical',
            options: [],
            correct_answer: 3.14,
            tolerance: 0.02,
            points: 5,
          },
          {
            id: 'qs1',
            exam_id: 'exam-subj',
            position: 0,
            type: 'single',
            options: [
              { id: 't', text: 'Yes' },
              { id: 'f', text: 'No' },
            ],
            correct_answer: 't',
            tolerance: null,
            points: 4,
          },
          {
            id: 'qs2',
            exam_id: 'exam-subj',
            position: 1,
            type: 'subjective',
            options: [],
            correct_answer: null,
            tolerance: null,
            points: 6,
          },
        ],
    teacherAssignments: initial?.teacherAssignments
      ? structuredClone(initial.teacherAssignments)
      : [{ teacher_id: 'tch-1', class_id: 'cls-10' }],
    examAttempts: initial?.examAttempts ? structuredClone(initial.examAttempts) : [],
    submissions: initial?.submissions ? structuredClone(initial.submissions) : [],
    submissionAudits: initial?.submissionAudits ? structuredClone(initial.submissionAudits) : [],
    cheatingAudits: initial?.cheatingAudits ? structuredClone(initial.cheatingAudits) : [],
  };

  const executedSql: Array<{ sql: string; params?: any[] }> = [];

  const runSql = (state: MockDbState, rawSql: string, params: any[] = []): { rows: any[]; rowCount: number } => {
    const sql = rawSql.replace(/\s+/g, ' ').trim();
    executedSql.push({ sql, params });

    // Attempts
    if (sql.startsWith('SELECT') && sql.includes('FROM exam_attempts WHERE id = $1')) {
      const row = state.examAttempts.find((a) => a.id === params[0]);
      return { rows: row ? [structuredClone(row)] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith('SELECT') && sql.includes('FROM exam_attempts WHERE exam_id = $1 AND student_id = $2 AND rescheduled = FALSE')) {
      const row = state.examAttempts.find(
        (a) => a.exam_id === params[0] && a.student_id === params[1] && !a.rescheduled
      );
      return { rows: row ? [structuredClone(row)] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith('SELECT COUNT(*)::int AS total FROM exam_attempts')) {
      return { rows: [{ total: state.examAttempts.length }], rowCount: 1 };
    }
    if (sql.includes('FROM exam_attempts') && sql.includes('ORDER BY started_at DESC, id ASC LIMIT')) {
      const limit = Number(params[params.length - 2]);
      const offset = Number(params[params.length - 1]);
      const rows = [...state.examAttempts]
        .sort((a, b) => b.started_at.localeCompare(a.started_at) || a.id.localeCompare(b.id))
        .slice(offset, offset + limit)
        .map((r) => structuredClone(r));
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('INSERT INTO exam_attempts (')) {
      const row = {
        id: params[0],
        exam_id: params[1],
        student_id: params[2],
        started_at: params[3],
        completed_at: null,
        saved_answers: JSON.parse(params[4]),
        server_violation_count: 0,
        processed_event_ids: [],
        status: 'in_progress',
        rescheduled: false,
      };
      state.examAttempts.push(row);
      return { rows: [structuredClone(row)], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE exam_attempts SET saved_answers = $1::jsonb WHERE id = $2')) {
      const row = state.examAttempts.find((a) => a.id === params[1]);
      if (!row) return { rows: [], rowCount: 0 };
      row.saved_answers = JSON.parse(params[0]);
      return { rows: [structuredClone(row)], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE exam_attempts SET status = 'expired' WHERE id = $1")) {
      const row = state.examAttempts.find((a) => a.id === params[0]);
      if (!row) return { rows: [], rowCount: 0 };
      row.status = 'expired';
      return { rows: [structuredClone(row)], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE exam_attempts SET status = 'completed', completed_at = $1 WHERE id = $2")) {
      const row = state.examAttempts.find((a) => a.id === params[1]);
      if (!row) return { rows: [], rowCount: 0 };
      row.status = 'completed';
      row.completed_at = params[0];
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE exam_attempts SET status = 'rescheduled', rescheduled = TRUE WHERE exam_id = $1 AND student_id = $2")) {
      state.examAttempts.forEach((a) => {
        if (a.exam_id === params[0] && a.student_id === params[1] && !a.rescheduled) {
          a.status = 'rescheduled';
          a.rescheduled = true;
        }
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE exam_attempts SET server_violation_count = $1, processed_event_ids = $2::jsonb WHERE id = $3')) {
      const row = state.examAttempts.find((a) => a.id === params[2]);
      if (!row) return { rows: [], rowCount: 0 };
      row.server_violation_count = Number(params[0]);
      row.processed_event_ids = JSON.parse(params[1]);
      return { rows: [], rowCount: 1 };
    }

    // Exams & Questions
    if (sql.startsWith('SELECT') && sql.includes('FROM exams WHERE id = $1')) {
      const row = state.exams.find((e) => e.id === params[0]);
      return { rows: row ? [structuredClone(row)] : [], rowCount: row ? 1 : 0 };
    }
    if (sql === 'SELECT id FROM exam_questions WHERE exam_id = $1') {
      const rows = state.examQuestions.filter((q) => q.exam_id === params[0]).map((q) => ({ id: q.id }));
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('SELECT id, type, options, correct_answer, tolerance, points FROM exam_questions WHERE exam_id = $1')) {
      const rows = state.examQuestions
        .filter((q) => q.exam_id === params[0])
        .sort((a, b) => a.position - b.position)
        .map((r) => structuredClone(r));
      return { rows, rowCount: rows.length };
    }
    if (sql === 'SELECT 1 FROM teacher_assignments WHERE teacher_id = $1 AND class_id = $2 LIMIT 1') {
      const found = state.teacherAssignments.some((ta) => ta.teacher_id === params[0] && ta.class_id === params[1]);
      return { rows: found ? [{ '?column?': 1 }] : [], rowCount: found ? 1 : 0 };
    }

    // Submissions
    if (sql.startsWith('SELECT') && sql.includes('FROM submissions WHERE exam_id = $1 AND student_id = $2 AND rescheduled = FALSE AND deleted = FALSE')) {
      const row = state.submissions.find(
        (s) => s.exam_id === params[0] && s.student_id === params[1] && !s.rescheduled && !s.deleted
      );
      return { rows: row ? [structuredClone(row)] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith('SELECT') && sql.includes('FROM submissions WHERE exam_id = $1 AND student_id = $2 AND idempotency_key = $3')) {
      const row = state.submissions.find(
        (s) =>
          s.exam_id === params[0] &&
          s.student_id === params[1] &&
          s.idempotency_key === params[2] &&
          !s.rescheduled &&
          !s.deleted
      );
      return { rows: row ? [structuredClone(row)] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith('SELECT') && sql.includes('FROM submissions WHERE id = $1')) {
      const row = state.submissions.find((s) => s.id === params[0]);
      return { rows: row ? [structuredClone(row)] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith('SELECT COUNT(*)::int AS total FROM submissions')) {
      const active = state.submissions.filter((s) => !s.rescheduled && !s.deleted);
      return { rows: [{ total: active.length }], rowCount: 1 };
    }
    if (sql.includes('FROM submissions') && sql.includes('ORDER BY submitted_at DESC, id ASC LIMIT')) {
      const limit = Number(params[params.length - 2]);
      const offset = Number(params[params.length - 1]);
      const rows = state.submissions
        .filter((s) => !s.rescheduled && !s.deleted)
        .sort((a, b) => b.submitted_at.localeCompare(a.submitted_at) || a.id.localeCompare(b.id))
        .slice(offset, offset + limit)
        .map((r) => structuredClone(r));
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('INSERT INTO submissions (')) {
      const row = {
        id: params[0],
        exam_id: params[1],
        student_id: params[2],
        class_id: params[3],
        division_id: params[4],
        answers: JSON.parse(params[5]),
        manual_grades: {},
        feedback: {},
        question_evaluations: JSON.parse(params[6]),
        score: Number(params[7]),
        total_marks: Number(params[8]),
        percentage: Number(params[9]),
        passed: params[10],
        evaluation_status: params[11],
        status: params[12],
        bonus_points_awarded: Number(params[13]),
        bonus_points_reversed: false,
        cheating_flagged: Boolean(params[14]),
        cheating_details: JSON.parse(params[15]),
        rescheduled: false,
        rescheduled_at: null,
        rescheduled_by: null,
        deleted: false,
        idempotency_key: params[16],
        submitted_at: params[17],
        evaluated_by: null,
        evaluated_at: null,
      };
      state.submissions.push(row);
      return { rows: [structuredClone(row)], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE submissions SET manual_grades = $1::jsonb')) {
      const row = state.submissions.find((s) => s.id === params[12]);
      if (!row) return { rows: [], rowCount: 0 };
      row.manual_grades = JSON.parse(params[0]);
      row.feedback = JSON.parse(params[1]);
      row.question_evaluations = JSON.parse(params[2]);
      row.score = Number(params[3]);
      row.total_marks = Number(params[4]);
      row.percentage = Number(params[5]);
      row.passed = params[6];
      row.evaluation_status = params[7];
      row.status = params[8];
      row.bonus_points_awarded = Number(params[9]);
      row.evaluated_by = params[10];
      row.evaluated_at = params[11];
      return { rows: [structuredClone(row)], rowCount: 1 };
    }
    if (sql === 'UPDATE submissions SET bonus_points_reversed = TRUE WHERE id = $1') {
      const row = state.submissions.find((s) => s.id === params[0]);
      if (row) row.bonus_points_reversed = true;
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith('UPDATE submissions SET rescheduled = TRUE, rescheduled_at = NOW(), rescheduled_by = $1 WHERE id = $2')) {
      const row = state.submissions.find((s) => s.id === params[1]);
      if (row) {
        row.rescheduled = true;
        row.rescheduled_at = new Date().toISOString();
        row.rescheduled_by = params[0];
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    // Users bonus points
    if (sql.startsWith('UPDATE users SET bonus_points = GREATEST(0, bonus_points + $1)')) {
      const u = state.users.find((x) => x.id === params[1]);
      if (u) u.bonus_points = Math.max(0, u.bonus_points + Number(params[0]));
      return { rows: [], rowCount: u ? 1 : 0 };
    }
    if (sql.startsWith('UPDATE users SET bonus_points = GREATEST(0, bonus_points - $1)')) {
      const u = state.users.find((x) => x.id === params[1]);
      if (u) u.bonus_points = Math.max(0, u.bonus_points - Number(params[0]));
      return { rows: [], rowCount: u ? 1 : 0 };
    }

    // Audits
    if (sql.startsWith('INSERT INTO submission_audits')) {
      state.submissionAudits.push({
        submission_id: params[0],
        exam_id: params[1],
        student_id: params[2],
        snapshot_payload: JSON.parse(params[3]),
        archived_reason: 'rescheduled',
        archived_by: params[4],
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO cheating_audits')) {
      state.cheatingAudits.push({
        id: params[0],
        occurred_at: params[1],
        student_id: params[2],
        exam_id: params[5],
        violation_count: params[7],
        action_taken: params[8],
        details: params[9],
      });
      return { rows: [], rowCount: 1 };
    }

    throw new Error(`Unhandled SQL in mock pool: ${sql}`);
  };

  const pool: PoolLike = {
    async query(sql: string, params?: any[]) {
      return runSql(committed, sql, params) as any;
    },
    async connect() {
      let working: MockDbState | null = null;
      return {
        async query(sql: string, params?: any[]) {
          const clean = sql.replace(/\s+/g, ' ').trim();
          if (clean.startsWith('BEGIN')) {
            working = structuredClone(committed);
            return { rows: [], rowCount: 0 } as any;
          }
          if (clean === 'COMMIT') {
            if (working) {
              Object.assign(committed, working);
              working = null;
            }
            return { rows: [], rowCount: 0 } as any;
          }
          if (clean === 'ROLLBACK') {
            working = null;
            return { rows: [], rowCount: 0 } as any;
          }
          return runSql(working ?? committed, sql, params) as any;
        },
        release() {},
      } as any;
    },
    async end() {},
    on() {
      return this;
    },
  };

  return { pool, state: committed, executedSql };
}

describe('Phase 4A-4B-5: PostgresAttemptSubmissionRepository (isolated)', () => {
  test('enforces server-side earlier-of-two-deadlines, safe answer saving, and cross-student/invalid-question rejection', async () => {
    const { pool, executedSql } = createStatefulMockPool();
    const repo = new PostgresAttemptSubmissionRepository(pool);

    const attempt = await repo.createOrGetAttempt({
      id: 'att-1',
      examId: 'exam-obj',
      studentId: 'stu-1',
      startedAt: '2026-06-01T09:00:00.000Z',
      savedAnswers: {},
      serverViolationCount: 0,
      processedEventIds: [],
      status: 'in_progress',
      rescheduled: false,
    });
    // Idempotent second call returns same attempt
    const again = await repo.createOrGetAttempt({ ...attempt, id: 'att-other' });
    assert.equal(again.id, 'att-1');

    // Earlier-of-two-deadlines: startedAt (09:00) + 30m = 09:30 < endTime (11:00)
    const timing = computeServerAttemptTiming(
      { duration_minutes: 30, end_time: '2026-06-01T11:00:00.000Z' },
      { started_at: '2026-06-01T09:00:00.000Z' },
      new Date('2026-06-01T09:20:00.000Z').getTime()
    );
    assert.equal(timing.isExpired, false);
    assert.equal(timing.remainingSeconds, 600);

    // Save answer for q1, then q2 without overwriting q1
    const s1 = await repo.saveAttemptAnswers(
      'att-1',
      { q1: 'b' },
      undefined,
      { studentId: 'stu-1', now: new Date('2026-06-01T09:10:00.000Z') }
    );
    assert.deepEqual(s1?.savedAnswers, { q1: 'b' });

    const s2 = await repo.saveAttemptAnswers(
      'att-1',
      { q2: 3.15 },
      undefined,
      { studentId: 'stu-1', now: new Date('2026-06-01T09:15:00.000Z') }
    );
    assert.deepEqual(s2?.savedAnswers, { q1: 'b', q2: 3.15 });

    // Invalid question ID rejected
    await assert.rejects(
      () =>
        repo.saveAttemptAnswers('att-1', { 'q-not-in-exam': 'x' }, undefined, {
          studentId: 'stu-1',
          now: new Date('2026-06-01T09:15:00.000Z'),
        }),
      (err: unknown) => err instanceof AppDatabaseError && err.code === 'INVALID_QUESTION_ID'
    );

    // Cross-student access rejected
    await assert.rejects(
      () => repo.findAttemptById('att-1', undefined, { id: 'stu-2', role: 'student' }),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 403
    );
    await assert.rejects(
      () =>
        repo.saveAttemptAnswers('att-1', { q1: 'a' }, undefined, {
          studentId: 'stu-2',
          now: new Date('2026-06-01T09:15:00.000Z'),
        }),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 403
    );

    // Parent access allowed only for linked child
    const parentOk = await repo.findAttemptById('att-1', undefined, {
      id: 'par-1',
      role: 'parent',
      linkedChildIds: ['stu-1'],
    });
    assert.equal(parentOk?.id, 'att-1');

    // Late answer after 09:30 rejected and marks attempt expired
    await assert.rejects(
      () =>
        repo.saveAttemptAnswers('att-1', { q1: 'a' }, undefined, {
          studentId: 'stu-1',
          now: new Date('2026-06-01T09:31:00.000Z'),
        }),
      (err: unknown) => err instanceof AppDatabaseError && err.code === 'ATTEMPT_EXPIRED'
    );
    const expiredAttempt = await repo.findAttemptById('att-1');
    assert.equal(expiredAttempt?.status, 'expired');
    assert.ok(executedSql.some((q) => q.sql.includes('UPDATE exam_attempts SET saved_answers = $1::jsonb')));
  });

  test('grades objective/numerical answers, enforces idempotency and grace window, and marks attempt completed', async () => {
    const { pool, state } = createStatefulMockPool();
    const repo = new PostgresAttemptSubmissionRepository(pool);

    await repo.createOrGetAttempt({
      id: 'att-obj',
      examId: 'exam-obj',
      studentId: 'stu-1',
      startedAt: '2026-06-01T09:00:00.000Z',
      savedAnswers: { q1: 'b', q2: 3.15 },
      serverViolationCount: 0,
      processedEventIds: [],
      status: 'in_progress',
      rescheduled: false,
    });

    // Submit within 60s grace window (09:30:30 <= 09:30:00 + 60s)
    const sub = await repo.createSubmission(
      {
        id: 'sub-1',
        examId: 'exam-obj',
        studentId: 'stu-1',
        classId: 'cls-10',
        answers: { q1: 'b', q2: 3.15 }, // 3.15 within 0.02 of 3.14 -> full 10/10
        manualGrades: {},
        feedback: {},
        questionEvaluations: {},
        score: 0,
        totalMarks: 0,
        percentage: 0,
        passed: null,
        evaluationStatus: 'evaluated',
        status: 'evaluated',
        bonusPointsAwarded: 0,
        bonusPointsReversed: false,
        cheatingFlagged: false,
        cheatingDetails: {},
        rescheduled: false,
        deleted: false,
        idempotencyKey: 'idem-1',
        submittedAt: '2026-06-01T09:30:30.000Z',
      },
      undefined,
      { now: new Date('2026-06-01T09:30:30.000Z') }
    );

    assert.equal(sub.score, 10);
    assert.equal(sub.totalMarks, 10);
    assert.equal(sub.percentage, 100);
    assert.equal(sub.passed, true);
    assert.equal(sub.bonusPointsAwarded, 100);
    assert.equal(state.users[0].bonus_points, 110);

    const completedAtt = await repo.findAttemptById('att-obj');
    assert.equal(completedAtt?.status, 'completed');

    // Idempotent replay returns same submission without double-awarding bonus points
    const replay = await repo.createSubmission({ ...sub, id: 'sub-replay' });
    assert.equal(replay.id, 'sub-1');
    assert.equal(state.users[0].bonus_points, 110);

    // Duplicate active submission without matching idempotency key -> 409
    await assert.rejects(
      () => repo.createSubmission({ ...sub, id: 'sub-dup', idempotencyKey: 'idem-2' }),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 409
    );

    // Submission beyond grace window rejected
    await repo.createOrGetAttempt({
      id: 'att-late',
      examId: 'exam-obj',
      studentId: 'stu-2',
      startedAt: '2026-06-01T09:00:00.000Z',
      savedAnswers: {},
      serverViolationCount: 0,
      processedEventIds: [],
      status: 'in_progress',
      rescheduled: false,
    });
    await assert.rejects(
      () =>
        repo.createSubmission(
          { ...sub, id: 'sub-late', studentId: 'stu-2', idempotencyKey: 'idem-late' },
          undefined,
          { now: new Date(new Date('2026-06-01T09:30:00.000Z').getTime() + EXAM_SUBMIT_GRACE_MS + 1000) }
        ),
      (err: unknown) => err instanceof AppDatabaseError && err.code === 'SUBMISSION_EXPIRED'
    );
  });

  test('supports subjective pending evaluation, manual grading bounds, reschedule, bonus reversal, and proctoring deduplication', async () => {
    const { pool, state } = createStatefulMockPool();
    const repo = new PostgresAttemptSubmissionRepository(pool);

    const att = await repo.createOrGetAttempt({
      id: 'att-subj',
      examId: 'exam-subj',
      studentId: 'stu-1',
      startedAt: '2026-06-01T09:00:00.000Z',
      savedAnswers: { qs1: 't', qs2: 'Essay response' },
      serverViolationCount: 0,
      processedEventIds: [],
      status: 'in_progress',
      rescheduled: false,
    });

    // Proctoring event idempotency
    const p1 = await repo.recordProctoringEvent({
      auditId: 'cht-1',
      examId: 'exam-subj',
      studentId: 'stu-1',
      eventId: 'evt-1',
      now: new Date('2026-06-01T09:05:00.000Z'),
    });
    assert.equal(p1.duplicate, false);
    assert.equal(p1.violationCount, 1);

    const pDup = await repo.recordProctoringEvent({
      auditId: 'cht-2',
      examId: 'exam-subj',
      studentId: 'stu-1',
      eventId: 'evt-1',
      now: new Date('2026-06-01T09:05:05.000Z'),
    });
    assert.equal(pDup.duplicate, true);
    assert.equal(pDup.violationCount, 1);
    assert.equal(state.cheatingAudits.length, 1);

    // Submit subjective exam -> pending_manual, passed=null, bonus=0
    const sub = await repo.createSubmission(
      {
        id: 'sub-subj',
        examId: 'exam-subj',
        studentId: 'stu-1',
        classId: 'cls-10',
        answers: { qs1: 't', qs2: 'Essay response' },
        manualGrades: {},
        feedback: {},
        questionEvaluations: {},
        score: 0,
        totalMarks: 0,
        percentage: 0,
        passed: null,
        evaluationStatus: 'pending_manual',
        status: 'pending_evaluation',
        bonusPointsAwarded: 0,
        bonusPointsReversed: false,
        cheatingFlagged: false,
        cheatingDetails: {},
        rescheduled: false,
        deleted: false,
        submittedAt: '2026-06-01T09:10:00.000Z',
      },
      undefined,
      { now: new Date('2026-06-01T09:10:00.000Z') }
    );
    assert.equal(sub.evaluationStatus, 'pending_manual');
    assert.equal(sub.passed, null);
    assert.equal(sub.bonusPointsAwarded, 0);

    // Proctoring event on completed attempt rejected
    await assert.rejects(
      () => repo.recordProctoringEvent({ auditId: 'cht-3', examId: 'exam-subj', studentId: 'stu-1', eventId: 'evt-2' }),
      (err: unknown) => err instanceof AppDatabaseError && err.code === 'ATTEMPT_CLOSED'
    );

    // Exceeding question maxPoints (6) rejected
    await assert.rejects(
      () =>
        repo.updateSubmissionEvaluation(
          'sub-subj',
          { manualGrades: { qs2: 7 } },
          undefined,
          { id: 'tch-1', role: 'teacher' }
        ),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 400
    );

    // Valid manual grade (6/6 -> total 10/10 = 100%)
    const evaluated = await repo.updateSubmissionEvaluation(
      'sub-subj',
      { manualGrades: { qs2: 6 }, feedback: { qs2: 'Well written' } },
      undefined,
      { id: 'tch-1', role: 'teacher' }
    );
    assert.equal(evaluated?.evaluationStatus, 'evaluated');
    assert.equal(evaluated?.score, 10);
    assert.equal(evaluated?.percentage, 100);
    assert.equal(evaluated?.passed, true);
    assert.equal(evaluated?.bonusPointsAwarded, 100);
    assert.equal(state.users[0].bonus_points, 110);

    // Reschedule archives to submission_audits, reverses bonus once, and allows retake
    await repo.markSubmissionRescheduled('sub-subj', 'admin-1');
    assert.equal(state.users[0].bonus_points, 10);
    assert.equal(state.submissionAudits.length, 1);
    assert.equal(await repo.reverseBonusPointsOnce('sub-subj'), 0); // idempotent second reversal

    const retake = await repo.createOrGetAttempt({
      ...att,
      id: 'att-retake',
      startedAt: '2026-06-01T09:30:00.000Z',
    });
    assert.equal(retake.id, 'att-retake');
    const allAttempts = await repo.listAttempts({ examId: 'exam-subj', studentId: 'stu-1' });
    assert.equal(allAttempts.total, 2);
  });
});
