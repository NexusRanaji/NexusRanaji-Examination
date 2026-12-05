import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  PostgresAdapter,
  PoolLike,
  AppDatabaseError,
} from '../server/postgres/index.ts';

interface IntegratedMockState {
  classes: Array<any>;
  divisions: Array<any>;
  subjects: Array<any>;
  classSubjects: Array<any>;
  users: Array<any>;
  parentChildren: Array<any>;
  teacherAssignments: Array<any>;
  exams: Array<any>;
  examQuestions: Array<any>;
  examAttempts: Array<any>;
  submissions: Array<any>;
  notifications: Array<any>;
  notificationReads: Array<any>;
  studyMaterials: Array<any>;
  supportTickets: Array<any>;
  ticketReplies: Array<any>;
  uploadedFiles: Array<any>;
  schoolNotices: Array<any>;
  loginAudits: Array<any>;
}

function createIntegratedMockPool() {
  const committed: IntegratedMockState = {
    classes: [],
    divisions: [],
    subjects: [],
    classSubjects: [],
    users: [],
    parentChildren: [],
    teacherAssignments: [],
    exams: [],
    examQuestions: [],
    examAttempts: [],
    submissions: [],
    notifications: [],
    notificationReads: [],
    studyMaterials: [],
    supportTickets: [],
    ticketReplies: [],
    uploadedFiles: [],
    schoolNotices: [],
    loginAudits: [],
  };

  let poolQueryCallsDuringTx = 0;
  let inTx = false;
  let clientReleased = 0;
  let endCalls = 0;
  const txCommands: string[] = [];

  const runSql = (state: IntegratedMockState, rawSql: string, params: any[] = []): { rows: any[]; rowCount: number } => {
    const sql = rawSql.replace(/\s+/g, ' ').trim();

    if (sql === 'SELECT 1') return { rows: [{ '?column?': 1 }], rowCount: 1 };

    // Classes / Divisions / Subjects
    if (sql.startsWith('INSERT INTO classes')) {
      const row = { id: params[0], name: params[1], level: params[2], archived: Boolean(params[3]) };
      state.classes.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql === 'SELECT id FROM classes WHERE id = $1' || sql === 'SELECT id, archived FROM classes WHERE id = $1' || sql === 'SELECT id, name, level, archived FROM classes WHERE id = $1') {
      const r = state.classes.find((c) => c.id === params[0]);
      return { rows: r ? [r] : [], rowCount: r ? 1 : 0 };
    }
    if (sql.startsWith('INSERT INTO divisions')) {
      const row = { id: params[0], class_id: params[1], name: params[2], room_number: params[3], archived: Boolean(params[4]) };
      state.divisions.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql === 'SELECT id, class_id, archived FROM divisions WHERE id = $1') {
      const r = state.divisions.find((d) => d.id === params[0]);
      return { rows: r ? [r] : [], rowCount: r ? 1 : 0 };
    }
    if (sql.startsWith('INSERT INTO subjects')) {
      const row = { id: params[0], name: params[1], code: params[2], icon: params[3] };
      state.subjects.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql === 'SELECT id FROM subjects WHERE id = $1') {
      const r = state.subjects.find((s) => s.id === params[0]);
      return { rows: r ? [r] : [], rowCount: r ? 1 : 0 };
    }
    if (sql === 'SELECT subject_id FROM class_subjects WHERE class_id = $1') {
      const rows = state.classSubjects.filter((cs) => cs.class_id === params[0]);
      return { rows, rowCount: rows.length };
    }
    if (sql === 'SELECT id FROM classes WHERE id = $1 FOR UPDATE' || sql === 'SELECT id, name, level, archived FROM classes WHERE id = $1 FOR UPDATE') {
      const r = state.classes.find((c) => c.id === params[0]);
      return { rows: r ? [r] : [], rowCount: r ? 1 : 0 };
    }
    if (sql === 'SELECT id FROM subjects WHERE id = ANY($1::text[])') {
      const ids: string[] = params[0] || [];
      const rows = state.subjects.filter((s) => ids.includes(s.id)).map((s) => ({ id: s.id }));
      return { rows, rowCount: rows.length };
    }
    if (sql === 'DELETE FROM class_subjects WHERE class_id = $1') {
      state.classSubjects = state.classSubjects.filter((cs) => cs.class_id !== params[0]);
      return { rows: [], rowCount: 0 };
    }
    if (sql === 'INSERT INTO class_subjects (class_id, subject_id) VALUES ($1, $2)') {
      state.classSubjects.push({ class_id: params[0], subject_id: params[1] });
      return { rows: [], rowCount: 1 };
    }

    // Users & Assignments & Parent-Child
    if (sql.startsWith('INSERT INTO users (')) {
      const row = {
        id: params[0],
        name: params[1],
        username: params[2],
        email: params[3],
        phone: params[4],
        role: params[5],
        password_hash: params[6],
        must_change_password: params[7],
        roll_no: params[8],
        employee_id: params[9],
        class_id: params[10],
        division_id: params[11],
        bonus_points: params[12],
        created_at: params[13],
        updated_at: null,
      };
      state.users.push(row);
      const { password_hash: _ph, ...pub } = row;
      return { rows: [pub], rowCount: 1 };
    }
    if (sql === 'SELECT id, role FROM users WHERE id = $1') {
      const r = state.users.find((u) => u.id === params[0]);
      return { rows: r ? [{ id: r.id, role: r.role }] : [], rowCount: r ? 1 : 0 };
    }
    if (sql === 'SELECT id, role FROM users WHERE id = ANY($1::text[])') {
      const ids: string[] = params[0] || [];
      const rows = state.users.filter((u) => ids.includes(u.id)).map((u) => ({ id: u.id, role: u.role }));
      return { rows, rowCount: rows.length };
    }
    if (sql === 'INSERT INTO parent_children (parent_id, student_id) VALUES ($1, $2)') {
      state.parentChildren.push({ parent_id: params[0], student_id: params[1] });
      return { rows: [], rowCount: 1 };
    }
    if (sql === 'SELECT id, class_id FROM divisions WHERE id = $1') {
      const r = state.divisions.find((d) => d.id === params[0]);
      return { rows: r ? [r] : [], rowCount: r ? 1 : 0 };
    }
    if (sql.startsWith('INSERT INTO teacher_assignments (teacher_id, class_id, division_id, subject_id)')) {
      const row = { teacher_id: params[0], class_id: params[1], division_id: params[2], subject_id: params[3] };
      state.teacherAssignments.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.startsWith('SELECT 1 FROM teacher_assignments WHERE teacher_id = $1 AND class_id = $2 AND subject_id = $3')) {
      const ok = state.teacherAssignments.some(
        (ta) =>
          ta.teacher_id === params[0] &&
          ta.class_id === params[1] &&
          ta.subject_id === params[2] &&
          (params[3] === undefined || ta.division_id === null || ta.division_id === params[3])
      );
      return { rows: ok ? [{ '?column?': 1 }] : [], rowCount: ok ? 1 : 0 };
    }

    // Exams & Exam Questions
    if (sql.startsWith('INSERT INTO exams (')) {
      const row = {
        id: params[0],
        title: params[1],
        description: params[2],
        subject_id: params[3],
        class_id: params[4],
        division_id: params[5],
        is_all_divisions: Boolean(params[6]),
        teacher_id: params[7],
        status: params[8],
        start_time: params[9],
        end_time: params[10],
        duration_minutes: Number(params[11]),
        passing_score: Number(params[12]),
        total_marks: Number(params[13]),
        created_at: params[14],
        updated_at: null,
      };
      state.exams.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO exam_questions (')) {
      const row = {
        id: params[0],
        exam_id: params[1],
        position: Number(params[2]),
        text: params[3],
        type: params[4],
        options: JSON.parse(params[5]),
        correct_answer: params[6] === null ? null : JSON.parse(params[6]),
        tolerance: params[7],
        explanation: params[8],
        points: Number(params[9]),
        image_url: params[10],
      };
      state.examQuestions.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.startsWith('SELECT') && sql.includes('FROM exams WHERE id = $1')) {
      const r = state.exams.find((e) => e.id === params[0]);
      return { rows: r ? [structuredClone(r)] : [], rowCount: r ? 1 : 0 };
    }
    if (sql === 'SELECT id FROM exam_questions WHERE exam_id = $1') {
      const rows = state.examQuestions.filter((q) => q.exam_id === params[0]).map((q) => ({ id: q.id }));
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('SELECT id, type, options, correct_answer, tolerance, points FROM exam_questions WHERE exam_id = $1')) {
      const rows = state.examQuestions.filter((q) => q.exam_id === params[0]);
      return { rows, rowCount: rows.length };
    }

    // Attempts & Submissions
    if (sql.startsWith('SELECT') && sql.includes('FROM exam_attempts WHERE exam_id = $1 AND student_id = $2 AND rescheduled = FALSE')) {
      const r = state.examAttempts.find((a) => a.exam_id === params[0] && a.student_id === params[1] && !a.rescheduled);
      return { rows: r ? [structuredClone(r)] : [], rowCount: r ? 1 : 0 };
    }
    if (sql.startsWith('SELECT') && sql.includes('FROM exam_attempts WHERE id = $1')) {
      const r = state.examAttempts.find((a) => a.id === params[0]);
      return { rows: r ? [structuredClone(r)] : [], rowCount: r ? 1 : 0 };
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
      const r = state.examAttempts.find((a) => a.id === params[1]);
      r.saved_answers = JSON.parse(params[0]);
      return { rows: [structuredClone(r)], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE exam_attempts SET status = 'completed', completed_at = $1 WHERE id = $2")) {
      const r = state.examAttempts.find((a) => a.id === params[1]);
      r.status = 'completed';
      r.completed_at = params[0];
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('SELECT') && sql.includes('FROM submissions WHERE exam_id = $1 AND student_id = $2 AND rescheduled = FALSE AND deleted = FALSE')) {
      const r = state.submissions.find((s) => s.exam_id === params[0] && s.student_id === params[1] && !s.rescheduled && !s.deleted);
      return { rows: r ? [structuredClone(r)] : [], rowCount: r ? 1 : 0 };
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
        deleted: false,
        idempotency_key: params[16],
        submitted_at: params[17],
      };
      state.submissions.push(row);
      return { rows: [structuredClone(row)], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE users SET bonus_points = GREATEST(0, bonus_points + $1)')) {
      const u = state.users.find((x) => x.id === params[1]);
      if (u) u.bonus_points = Math.max(0, Number(u.bonus_points) + Number(params[0]));
      return { rows: [], rowCount: u ? 1 : 0 };
    }

    // Notifications / Files / Audits
    if (sql.startsWith('INSERT INTO notifications (')) {
      state.notifications.push({
        id: params[0],
        title: params[1],
        message: params[2],
        category: params[3],
        target_role: params[4],
        target_user_id: params[5],
        link_tab: params[6],
        link_id: params[7],
        metadata: JSON.parse(params[8]),
        event_key: params[9],
        legacy_read_all: params[10],
        created_at: params[11],
      });
      return { rows: [{ id: params[0] }], rowCount: 1 };
    }
    if (sql.includes('FROM notifications n LEFT JOIN notification_reads nr')) {
      if (sql.startsWith('SELECT COUNT(*)::int AS total')) {
        return { rows: [{ total: state.notifications.length }], rowCount: 1 };
      }
      return { rows: state.notifications.map((n) => ({ ...n, is_read: false })), rowCount: state.notifications.length };
    }
    if (sql.startsWith('SELECT') && sql.includes('FROM uploaded_files WHERE filename = $1')) {
      const r = state.uploadedFiles.find((f) => f.filename === params[0]);
      return { rows: r ? [structuredClone(r)] : [], rowCount: r ? 1 : 0 };
    }
    if (sql.startsWith('INSERT INTO uploaded_files (')) {
      const row = { filename: params[0], uploaded_by: params[1], uploader_role: params[2], is_private: Boolean(params[3]), created_at: params[4] };
      state.uploadedFiles.push(row);
      return { rows: [row], rowCount: 1 };
    }

    throw new Error(`Unhandled SQL in integrated mock: ${sql}`);
  };

  const pool: PoolLike = {
    async query(sql: string, params?: any[]) {
      if (inTx) poolQueryCallsDuringTx++;
      return runSql(committed, sql, params) as any;
    },
    async connect() {
      let working: IntegratedMockState | null = null;
      return {
        async query(sql: string, params?: any[]) {
          const clean = sql.replace(/\s+/g, ' ').trim();
          if (clean.startsWith('BEGIN')) {
            inTx = true;
            txCommands.push('BEGIN');
            working = structuredClone(committed);
            return { rows: [], rowCount: 0 } as any;
          }
          if (clean === 'COMMIT') {
            txCommands.push('COMMIT');
            if (working) {
              Object.assign(committed, working);
              working = null;
            }
            inTx = false;
            return { rows: [], rowCount: 0 } as any;
          }
          if (clean === 'ROLLBACK') {
            txCommands.push('ROLLBACK');
            working = null;
            inTx = false;
            return { rows: [], rowCount: 0 } as any;
          }
          return runSql(working ?? committed, sql, params) as any;
        },
        release() {
          clientReleased++;
        },
      } as any;
    },
    async end() {
      endCalls++;
    },
    on() {
      return this;
    },
  };

  return {
    pool,
    state: committed,
    getMetrics: () => ({ poolQueryCallsDuringTx, clientReleased, endCalls, txCommands: [...txCommands] }),
  };
}

describe('Phase 4A-4B-8: Complete Repository Integration & Contract Verification', () => {
  test('adapter enforces lazy initialization, single shared pool, and clean shutdown', async () => {
    const adapter = new PostgresAdapter();
    const preHealth = await adapter.healthCheck();
    assert.equal(preHealth.ok, false);
    assert.throws(() => adapter.repositories, /not initialized/);

    const { pool, getMetrics } = createIntegratedMockPool();
    const isolated = PostgresAdapter.fromPool(pool);
    await isolated.initialize({ DATABASE_URL: 'postgresql://user:pass@localhost:5432/nexus_ranaji_dev' });

    const health = await isolated.healthCheck();
    assert.equal(health.ok, true);

    const bundle = isolated.repositories;
    assert.ok(bundle.academicStructure);
    assert.ok(bundle.userAuth);
    assert.ok(bundle.questionBank);
    assert.ok(bundle.exams);
    assert.ok(bundle.attemptsAndSubmissions);
    assert.ok(bundle.notifications);
    assert.ok(bundle.communications);
    assert.ok(bundle.storageMetadata);
    assert.ok(bundle.audits);
    assert.ok(isolated.getMigrationTracker());

    await isolated.shutdown();
    assert.equal(getMetrics().endCalls, 1);
    assert.equal((await isolated.healthCheck()).ok, false);
  });

  test('propagates shared tx client across repositories without touching global pool and rolls back atomically on failure', async () => {
    const { pool, state, getMetrics } = createIntegratedMockPool();
    const adapter = PostgresAdapter.fromPool(pool);
    await adapter.initialize({ DATABASE_URL: 'postgresql://user:pass@localhost:5432/nexus_ranaji_dev' });

    const r = adapter.repositories;

    // Multi-repo transaction that fails mid-way must roll back ALL writes and preserve original error
    await assert.rejects(
      () =>
        adapter.withTransaction(async (tx) => {
          await r.academicStructure.createClass({ id: 'cls-rb', name: 'Class RB', level: 9, archived: false }, tx);
          await r.academicStructure.createSubject({ id: 'sub-rb', name: 'Physics' }, tx);
          throw new Error('SIMULATED_MID_TX_FAILURE');
        }),
      (err: unknown) => err instanceof Error && err.message === 'SIMULATED_MID_TX_FAILURE'
    );

    assert.equal(state.classes.length, 0);
    assert.equal(state.subjects.length, 0);
    assert.equal(getMetrics().poolQueryCallsDuringTx, 0);
    assert.equal(getMetrics().clientReleased, 1);
    assert.deepEqual(getMetrics().txCommands, ['BEGIN', 'ROLLBACK']);

    // Multi-repo transaction that succeeds commits all writes on the same tx client
    await adapter.withTransaction(async (tx) => {
      await r.academicStructure.createClass({ id: 'cls-10', name: 'Class 10', level: 10, archived: false }, tx);
      await r.academicStructure.createDivision(
        { id: 'div-10a', classId: 'cls-10', name: 'A', archived: false },
        tx
      );
      await r.academicStructure.createSubject({ id: 'sub-math', name: 'Mathematics' }, tx);
      await r.academicStructure.replaceClassSubjects('cls-10', ['sub-math'], tx);

      await r.userAuth.createUser(
        {
          id: 'tch-1',
          name: 'Teacher One',
          username: 't1',
          role: 'teacher',
          passwordHash: 'hash',
          mustChangePassword: false,
          bonusPoints: 0,
          createdAt: '2026-06-01T00:00:00.000Z',
        },
        tx
      );
      await r.userAuth.createUser(
        {
          id: 'stu-1',
          name: 'Student One',
          username: 's1',
          role: 'student',
          passwordHash: 'hash',
          mustChangePassword: false,
          classId: 'cls-10',
          divisionId: 'div-10a',
          bonusPoints: 0,
          createdAt: '2026-06-01T00:00:00.000Z',
        },
        tx
      );
      await r.userAuth.createUser(
        {
          id: 'par-1',
          name: 'Parent One',
          username: 'p1',
          role: 'parent',
          passwordHash: 'hash',
          mustChangePassword: false,
          bonusPoints: 0,
          createdAt: '2026-06-01T00:00:00.000Z',
        },
        tx
      );
      await r.userAuth.linkParentChild('par-1', 'stu-1', tx);
      await r.userAuth.addTeacherAssignment(
        { teacherId: 'tch-1', classId: 'cls-10', divisionId: null, subjectId: 'sub-math' },
        tx
      );
    });

    assert.equal(state.classes.length, 1);
    assert.equal(state.users.length, 3);
    assert.equal(getMetrics().poolQueryCallsDuringTx, 0);
    assert.equal(getMetrics().clientReleased, 2);
  });

  test('executes end-to-end cross-repository exam workflow and preserves security boundaries', async () => {
    const { pool } = createIntegratedMockPool();
    const adapter = PostgresAdapter.fromPool(pool);
    await adapter.initialize({ DATABASE_URL: 'postgresql://user:pass@localhost:5432/nexus_ranaji_dev' });
    const r = adapter.repositories;

    await adapter.withTransaction(async (tx) => {
      await r.academicStructure.createClass({ id: 'cls-10', name: 'Class 10', level: 10, archived: false }, tx);
      await r.academicStructure.createSubject({ id: 'sub-math', name: 'Mathematics' }, tx);
      await r.academicStructure.replaceClassSubjects('cls-10', ['sub-math'], tx);
      await r.userAuth.createUser(
        {
          id: 'tch-1',
          name: 'Teacher',
          username: 't1',
          role: 'teacher',
          passwordHash: 'secret',
          mustChangePassword: false,
          bonusPoints: 0,
          createdAt: '2026-06-01T00:00:00.000Z',
        },
        tx
      );
      await r.userAuth.createUser(
        {
          id: 'stu-1',
          name: 'Student',
          username: 's1',
          role: 'student',
          passwordHash: 'secret',
          mustChangePassword: false,
          classId: 'cls-10',
          bonusPoints: 0,
          createdAt: '2026-06-01T00:00:00.000Z',
        },
        tx
      );
      await r.userAuth.addTeacherAssignment(
        { teacherId: 'tch-1', classId: 'cls-10', divisionId: null, subjectId: 'sub-math' },
        tx
      );
    });

    const exam = await r.exams.createExamWithQuestions(
      {
        id: 'ex-1',
        title: 'Algebra Test',
        description: '',
        subjectId: 'sub-math',
        classId: 'cls-10',
        divisionId: null,
        isAllDivisions: true,
        teacherId: 'tch-1',
        status: 'published',
        startTime: '2026-06-01T09:00:00.000Z',
        endTime: '2026-06-01T11:00:00.000Z',
        durationMinutes: 30,
        passingScore: 40,
        totalMarks: 5,
        questions: [
          {
            id: 'q-1',
            examId: 'ex-1',
            position: 0,
            text: '2+2=?',
            type: 'short',
            options: [],
            correctAnswer: '4',
            points: 5,
          },
        ],
        createdAt: '2026-05-01T00:00:00.000Z',
      },
      undefined,
      { id: 'tch-1', role: 'teacher' }
    );

    const attempt = await r.attemptsAndSubmissions.createOrGetAttempt({
      id: 'att-1',
      examId: exam.id,
      studentId: 'stu-1',
      startedAt: '2026-06-01T09:00:00.000Z',
      savedAnswers: {},
      serverViolationCount: 0,
      processedEventIds: [],
      status: 'in_progress',
      rescheduled: false,
    });
    await r.attemptsAndSubmissions.saveAttemptAnswers(
      attempt.id,
      { 'q-1': '4' },
      undefined,
      { studentId: 'stu-1', now: new Date('2026-06-01T09:10:00.000Z') }
    );

    const sub = await r.attemptsAndSubmissions.createSubmission(
      {
        id: 'sub-1',
        examId: exam.id,
        studentId: 'stu-1',
        classId: 'cls-10',
        answers: { 'q-1': '4' },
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
        submittedAt: '2026-06-01T09:15:00.000Z',
      },
      undefined,
      { now: new Date('2026-06-01T09:15:00.000Z') }
    );
    assert.equal(sub.score, 5);
    assert.equal(sub.passed, true);

    await r.notifications.createIfNotExists({
      id: 'n-res',
      title: 'Result Published',
      message: 'You scored 100%',
      category: 'result',
      targetRole: 'student',
      targetUserId: 'stu-1',
      linkTab: 'results',
      eventKey: 'result:sub-1',
      metadata: { submissionId: 'sub-1' },
      legacyReadAll: false,
      createdAt: '2026-06-01T09:15:01.000Z',
    });

    const parentVisible = await r.notifications.listVisibleForUser({
      userId: 'par-1',
      role: 'parent',
      linkedChildIds: ['stu-1'],
    });
    assert.equal(parentVisible.total, 1);

    // Security boundaries preserved across integrated bundle
    await r.storageMetadata.upsertFileMetadata(
      {
        filename: 'private-key.png',
        uploadedBy: 'tch-1',
        uploaderRole: 'teacher',
        isPrivate: true,
        createdAt: '2026-06-01T00:00:00.000Z',
      },
      undefined,
      { id: 'tch-1', role: 'teacher' }
    );
    await assert.rejects(
      () => r.storageMetadata.findByFilename('private-key.png', undefined, { id: 'stu-1', role: 'student' }),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 403
    );
    await assert.rejects(
      () => r.audits.listLoginAudits({}, { page: 1, limit: 10 }, { id: 'tch-1', role: 'teacher' }),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 403
    );
  });
});
