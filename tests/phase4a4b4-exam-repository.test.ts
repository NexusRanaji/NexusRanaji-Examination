import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  PostgresExamRepository,
  PoolLike,
  AppDatabaseError,
  ExamRecord,
} from '../server/postgres/index.ts';

interface MockExamRow {
  id: string;
  title: string;
  description: string;
  subject_id: string;
  class_id: string;
  division_id: string | null;
  is_all_divisions: boolean;
  teacher_id: string | null;
  status: 'draft' | 'published' | 'completed' | 'cancelled';
  start_time: string;
  end_time: string;
  duration_minutes: number;
  passing_score: number;
  total_marks: number;
  created_at: string;
  updated_at: string | null;
}

interface MockExamQuestionRow {
  id: string;
  exam_id: string;
  position: number;
  text: string;
  type: string;
  options: any;
  correct_answer: any;
  tolerance: number | null;
  explanation: string | null;
  points: number;
  image_url: string | null;
}

interface MockDbState {
  classes: Array<{ id: string; archived: boolean }>;
  divisions: Array<{ id: string; class_id: string; archived: boolean }>;
  subjects: Array<{ id: string }>;
  classSubjects: Array<{ class_id: string; subject_id: string }>;
  teacherAssignments: Array<{ teacher_id: string; class_id: string; division_id: string | null; subject_id: string }>;
  exams: MockExamRow[];
  examQuestions: MockExamQuestionRow[];
}

function createStatefulMockPool(initial?: Partial<MockDbState>) {
  const committed: MockDbState = {
    classes: initial?.classes
      ? structuredClone(initial.classes)
      : [
          { id: 'cls-10', archived: false },
          { id: 'cls-arch', archived: true },
        ],
    divisions: initial?.divisions
      ? structuredClone(initial.divisions)
      : [
          { id: 'div-10a', class_id: 'cls-10', archived: false },
          { id: 'div-10b', class_id: 'cls-10', archived: false },
          { id: 'div-arch', class_id: 'cls-10', archived: true },
        ],
    subjects: initial?.subjects
      ? structuredClone(initial.subjects)
      : [{ id: 'sub-math' }, { id: 'sub-phy' }, { id: 'sub-art' }],
    classSubjects: initial?.classSubjects
      ? structuredClone(initial.classSubjects)
      : [
          { class_id: 'cls-10', subject_id: 'sub-math' },
          { class_id: 'cls-10', subject_id: 'sub-phy' },
        ],
    teacherAssignments: initial?.teacherAssignments
      ? structuredClone(initial.teacherAssignments)
      : [{ teacher_id: 'tch-1', class_id: 'cls-10', division_id: null, subject_id: 'sub-math' }],
    exams: initial?.exams ? structuredClone(initial.exams) : [],
    examQuestions: initial?.examQuestions ? structuredClone(initial.examQuestions) : [],
  };

  const executedSql: Array<{ sql: string; params?: any[] }> = [];

  const filterExams = (rows: MockExamRow[], sql: string, params: any[]) => {
    let idx = 0;
    const classId = sql.includes('class_id = $') ? params[idx++] : undefined;
    const divId = sql.includes('is_all_divisions = TRUE OR division_id = $') ? params[idx++] : undefined;
    const allDivOnly = sql.includes('is_all_divisions = TRUE') && !sql.includes('OR division_id = $');
    const subjectId = sql.includes('subject_id = $') ? params[idx++] : undefined;
    const status = sql.includes('status = $') ? params[idx++] : undefined;
    const teacherId = sql.includes('teacher_id = $') ? params[idx++] : undefined;
    const scheduledAfter = sql.includes('start_time >= $') ? params[idx++] : undefined;
    const scheduledBefore = sql.includes('end_time <= $') ? params[idx++] : undefined;

    return rows.filter(
      (e) =>
        (classId === undefined || e.class_id === classId) &&
        (!allDivOnly || e.is_all_divisions) &&
        (divId === undefined || e.is_all_divisions || e.division_id === divId) &&
        (subjectId === undefined || e.subject_id === subjectId) &&
        (status === undefined || e.status === status) &&
        (teacherId === undefined || e.teacher_id === teacherId) &&
        (scheduledAfter === undefined || e.start_time >= scheduledAfter) &&
        (scheduledBefore === undefined || e.end_time <= scheduledBefore)
    );
  };

  const runSql = (state: MockDbState, rawSql: string, params: any[] = []): { rows: any[]; rowCount: number } => {
    const sql = rawSql.replace(/\s+/g, ' ').trim();
    executedSql.push({ sql, params });

    if (sql === 'SELECT id, archived FROM classes WHERE id = $1') {
      const row = state.classes.find((c) => c.id === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql === 'SELECT id FROM subjects WHERE id = $1') {
      const row = state.subjects.find((s) => s.id === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql === 'SELECT subject_id FROM class_subjects WHERE class_id = $1') {
      const rows = state.classSubjects.filter((cs) => cs.class_id === params[0]);
      return { rows, rowCount: rows.length };
    }
    if (sql === 'SELECT id, class_id, archived FROM divisions WHERE id = $1') {
      const row = state.divisions.find((d) => d.id === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith('SELECT 1 FROM teacher_assignments WHERE teacher_id = $1 AND class_id = $2 AND subject_id = $3')) {
      const [teacherId, classId, subjectId, divId] = params;
      const found = state.teacherAssignments.some(
        (ta) =>
          ta.teacher_id === teacherId &&
          ta.class_id === classId &&
          ta.subject_id === subjectId &&
          (divId === undefined || ta.division_id === null || ta.division_id === divId)
      );
      return { rows: found ? [{ '?column?': 1 }] : [], rowCount: found ? 1 : 0 };
    }

    if (sql.startsWith('SELECT COUNT(*)::int AS total FROM exams')) {
      const filtered = filterExams(state.exams, sql, params);
      return { rows: [{ total: filtered.length }], rowCount: 1 };
    }

    if (sql.includes('FROM exams') && sql.includes('ORDER BY created_at DESC, id ASC LIMIT')) {
      const limit = Number(params[params.length - 2]);
      const offset = Number(params[params.length - 1]);
      const filterParams = params.slice(0, params.length - 2);
      const filtered = filterExams(state.exams, sql, filterParams).sort(
        (a, b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id)
      );
      const paged = filtered.slice(offset, offset + limit).map((r) => structuredClone(r));
      return { rows: paged, rowCount: paged.length };
    }

    if (sql.startsWith('SELECT') && sql.includes('FROM exams WHERE id = $1')) {
      const row = state.exams.find((e) => e.id === params[0]);
      return { rows: row ? [structuredClone(row)] : [], rowCount: row ? 1 : 0 };
    }

    if (sql.startsWith('SELECT') && sql.includes('FROM exam_questions WHERE exam_id = ANY($1::text[])')) {
      const ids: string[] = params[0] || [];
      const rows = state.examQuestions
        .filter((q) => ids.includes(q.exam_id))
        .sort((a, b) => a.exam_id.localeCompare(b.exam_id) || a.position - b.position || a.id.localeCompare(b.id))
        .map((r) => structuredClone(r));
      return { rows, rowCount: rows.length };
    }

    if (sql.startsWith('INSERT INTO exams (')) {
      const [
        id,
        title,
        description,
        subject_id,
        class_id,
        division_id,
        is_all_divisions,
        teacher_id,
        status,
        start_time,
        end_time,
        duration_minutes,
        passing_score,
        total_marks,
        created_at,
      ] = params;

      if (state.exams.some((e) => e.id === id)) {
        throw Object.assign(new Error('duplicate key value violates unique constraint "exams_pkey"'), {
          code: '23505',
        });
      }

      const row: MockExamRow = {
        id,
        title,
        description,
        subject_id,
        class_id,
        division_id,
        is_all_divisions: Boolean(is_all_divisions),
        teacher_id,
        status,
        start_time,
        end_time,
        duration_minutes: Number(duration_minutes),
        passing_score: Number(passing_score),
        total_marks: Number(total_marks),
        created_at,
        updated_at: null,
      };
      state.exams.push(row);
      return { rows: [structuredClone(row)], rowCount: 1 };
    }

    if (sql.startsWith('INSERT INTO exam_questions (')) {
      const [id, exam_id, position, text, type, optionsJson, correctAnswerJson, tolerance, explanation, points, image_url] =
        params;
      if (state.examQuestions.some((q) => q.exam_id === exam_id && q.id === id)) {
        throw Object.assign(new Error('duplicate key value violates unique constraint "exam_questions_pkey"'), {
          code: '23505',
        });
      }
      const row: MockExamQuestionRow = {
        id,
        exam_id,
        position: Number(position),
        text,
        type,
        options: JSON.parse(optionsJson),
        correct_answer: correctAnswerJson === null ? null : JSON.parse(correctAnswerJson),
        tolerance,
        explanation,
        points: Number(points),
        image_url,
      };
      state.examQuestions.push(row);
      return { rows: [structuredClone(row)], rowCount: 1 };
    }

    if (sql.startsWith('UPDATE exams SET title = $1')) {
      const id = params[12];
      const row = state.exams.find((e) => e.id === id);
      if (!row) return { rows: [], rowCount: 0 };
      row.title = params[0];
      row.description = params[1];
      row.subject_id = params[2];
      row.class_id = params[3];
      row.division_id = params[4];
      row.is_all_divisions = Boolean(params[5]);
      row.status = params[6];
      row.start_time = params[7];
      row.end_time = params[8];
      row.duration_minutes = Number(params[9]);
      row.passing_score = Number(params[10]);
      row.total_marks = Number(params[11]);
      row.updated_at = new Date().toISOString();
      return { rows: [structuredClone(row)], rowCount: 1 };
    }

    if (sql.startsWith('UPDATE exams SET status = $1, updated_at = NOW() WHERE id = $2')) {
      const row = state.exams.find((e) => e.id === params[1]);
      if (!row) return { rows: [], rowCount: 0 };
      row.status = params[0];
      row.updated_at = new Date().toISOString();
      return { rows: [structuredClone(row)], rowCount: 1 };
    }

    if (sql === 'DELETE FROM exam_questions WHERE exam_id = $1') {
      const before = state.examQuestions.length;
      state.examQuestions = state.examQuestions.filter((q) => q.exam_id !== params[0]);
      return { rows: [], rowCount: before - state.examQuestions.length };
    }

    if (sql === 'DELETE FROM exams WHERE id = $1') {
      const before = state.exams.length;
      state.exams = state.exams.filter((e) => e.id !== params[0]);
      state.examQuestions = state.examQuestions.filter((q) => q.exam_id !== params[0]);
      return { rows: [], rowCount: before - state.exams.length };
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

function makeSampleExam(overrides: Partial<ExamRecord> = {}): ExamRecord {
  return {
    id: 'exam-1',
    title: 'Midterm Algebra',
    description: 'Unit 1',
    subjectId: 'sub-math',
    classId: 'cls-10',
    divisionId: null,
    isAllDivisions: true,
    teacherId: 'tch-1',
    status: 'draft',
    startTime: '2026-06-01T09:00:00.000Z',
    endTime: '2026-06-01T11:00:00.000Z',
    durationMinutes: 60,
    passingScore: 40,
    totalMarks: 10,
    questions: [
      {
        id: 'eq-1',
        examId: 'exam-1',
        position: 0,
        text: '2+2=?',
        type: 'single',
        options: [
          { id: 'a', text: '3' },
          { id: 'b', text: '4' },
        ],
        correctAnswer: 'b',
        points: 5,
      },
      {
        id: 'eq-2',
        examId: 'exam-1',
        position: 1,
        text: 'Pi?',
        type: 'numerical',
        options: [],
        correctAnswer: 3.14,
        tolerance: 0.01,
        points: 5,
      },
    ],
    createdAt: '2026-05-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('Phase 4A-4B-4: PostgresExamRepository (isolated)', () => {
  test('creates, retrieves, lists with all-divisions/scheduling/pagination, and updates status', async () => {
    const { pool, executedSql } = createStatefulMockPool();
    const repo = new PostgresExamRepository(pool);

    const created = await repo.createExamWithQuestions(
      makeSampleExam({ passingScore: 0 }),
      undefined,
      { id: 'tch-1', role: 'teacher' }
    );
    assert.equal(created.isAllDivisions, true);
    assert.equal(created.divisionId, null);
    assert.equal(created.passingScore, 0);
    assert.equal(created.totalMarks, 10);
    assert.equal(created.questions.length, 2);
    assert.equal(created.questions[0].position, 0);
    assert.equal(created.questions[1].position, 1);

    const fetched = await repo.findById('exam-1');
    assert.ok(fetched);
    assert.equal(fetched.questions.length, 2);

    // Filtering by specific division matches is_all_divisions = TRUE
    const byDiv = await repo.listExams({ classId: 'cls-10', divisionId: 'div-10a', subjectId: 'sub-math' });
    assert.equal(byDiv.total, 1);

    // Status update
    const published = await repo.updateExamStatus('exam-1', 'published', undefined, { id: 'tch-1', role: 'teacher' });
    assert.equal(published?.status, 'published');

    const byStatus = await repo.listExams({
      status: 'published',
      scheduledAfter: '2026-06-01T08:00:00.000Z',
      scheduledBefore: '2026-06-01T12:00:00.000Z',
    });
    assert.equal(byStatus.total, 1);

    assert.ok(executedSql.some((q) => q.sql.includes('INSERT INTO exams') && q.sql.includes('$1')));
  });

  test('validates zero marks, zero duration rejection, passingScore bounds, scheduling, and academic refs', async () => {
    const { pool } = createStatefulMockPool();
    const repo = new PostgresExamRepository(pool);

    // Zero points question -> totalMarks = 0 preserved
    const zeroMarksExam = await repo.createExamWithQuestions(
      makeSampleExam({
        id: 'exam-zero',
        passingScore: 0,
        questions: [
          {
            id: 'eq-z',
            examId: 'exam-zero',
            position: 0,
            text: 'Practice',
            type: 'short',
            options: [],
            correctAnswer: 'ok',
            points: 0,
          },
        ],
      })
    );
    assert.equal(zeroMarksExam.totalMarks, 0);
    assert.equal(zeroMarksExam.questions[0].points, 0);

    // durationMinutes: 0 rejected
    await assert.rejects(
      () => repo.createExamWithQuestions(makeSampleExam({ id: 'e-bad-dur', durationMinutes: 0 })),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 400
    );

    // passingScore > 100 rejected
    await assert.rejects(
      () => repo.createExamWithQuestions(makeSampleExam({ id: 'e-bad-pass', passingScore: 101 })),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 400
    );

    // endTime <= startTime rejected
    await assert.rejects(
      () =>
        repo.createExamWithQuestions(
          makeSampleExam({
            id: 'e-bad-win',
            startTime: '2026-06-01T11:00:00.000Z',
            endTime: '2026-06-01T09:00:00.000Z',
          })
        ),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 400
    );

    // Archived class / unoffered subject / archived division rejected
    await assert.rejects(
      () => repo.createExamWithQuestions(makeSampleExam({ id: 'e-arch-cls', classId: 'cls-arch' })),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 400
    );
    await assert.rejects(
      () => repo.createExamWithQuestions(makeSampleExam({ id: 'e-bad-sub', subjectId: 'sub-art' })),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 400
    );
    await assert.rejects(
      () =>
        repo.createExamWithQuestions(
          makeSampleExam({ id: 'e-arch-div', isAllDivisions: false, divisionId: 'div-arch' })
        ),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 400
    );
  });

  test('enforces teacher ownership, assignment scope, immutable fields, and deleteExam', async () => {
    const { pool } = createStatefulMockPool();
    const repo = new PostgresExamRepository(pool);

    await repo.createExamWithQuestions(makeSampleExam({ id: 'exam-own' }), undefined, {
      id: 'tch-1',
      role: 'teacher',
    });

    // Another teacher cannot update, publish, or delete
    await assert.rejects(
      () =>
        repo.updateExamWithQuestions(
          'exam-own',
          makeSampleExam({ id: 'exam-own', title: 'Hijack' }),
          false,
          undefined,
          { id: 'tch-2', role: 'teacher' }
        ),
      (err: unknown) => err instanceof AppDatabaseError && err.code === 'FORBIDDEN_OWNERSHIP' && err.httpStatus === 403
    );
    await assert.rejects(
      () => repo.updateExamStatus('exam-own', 'published', undefined, { id: 'tch-2', role: 'teacher' }),
      (err: unknown) => err instanceof AppDatabaseError && err.code === 'FORBIDDEN_OWNERSHIP' && err.httpStatus === 403
    );
    await assert.rejects(
      () => repo.deleteExam('exam-own', undefined, { id: 'tch-2', role: 'teacher' }),
      (err: unknown) => err instanceof AppDatabaseError && err.code === 'FORBIDDEN_OWNERSHIP' && err.httpStatus === 403
    );

    // Immutable teacherId rejected
    await assert.rejects(
      () =>
        repo.updateExamWithQuestions(
          'exam-own',
          makeSampleExam({ id: 'exam-own', teacherId: 'tch-2' }),
          false
        ),
      (err: unknown) => err instanceof AppDatabaseError && err.code === 'FORBIDDEN_FIELD_UPDATE' && err.httpStatus === 403
    );

    // Unassigned subject for teacher rejected
    await assert.rejects(
      () =>
        repo.createExamWithQuestions(
          makeSampleExam({ id: 'exam-unassigned', subjectId: 'sub-phy' }),
          undefined,
          { id: 'tch-1', role: 'teacher' }
        ),
      (err: unknown) => err instanceof AppDatabaseError && err.code === 'FORBIDDEN_SCOPE' && err.httpStatus === 403
    );

    assert.equal(await repo.deleteExam('exam-own', undefined, { id: 'tch-1', role: 'teacher' }), true);
    assert.equal(await repo.findById('exam-own'), null);
  });

  test('rolls back transactional question replacement on duplicate/invalid questions and maps duplicate exam ID to 409', async () => {
    const { pool } = createStatefulMockPool();
    const repo = new PostgresExamRepository(pool);

    await repo.createExamWithQuestions(makeSampleExam({ id: 'exam-tx' }));

    // Duplicate exam ID -> 409
    await assert.rejects(
      () => repo.createExamWithQuestions(makeSampleExam({ id: 'exam-tx' })),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 409
    );

    // Duplicate question ID in replacement rolls back without wiping existing questions
    await assert.rejects(
      () =>
        repo.updateExamWithQuestions(
          'exam-tx',
          makeSampleExam({
            id: 'exam-tx',
            title: 'Should Roll Back',
            questions: [
              {
                id: 'dup-q',
                examId: 'exam-tx',
                position: 0,
                text: 'First',
                type: 'short',
                options: [],
                correctAnswer: 'a',
                points: 5,
              },
              {
                id: 'dup-q',
                examId: 'exam-tx',
                position: 1,
                text: 'Second',
                type: 'short',
                options: [],
                correctAnswer: 'b',
                points: 5,
              },
            ],
          }),
          true
        ),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 409
    );

    const preserved = await repo.findById('exam-tx');
    assert.equal(preserved?.title, 'Midterm Algebra');
    assert.equal(preserved?.questions.length, 2);
  });
});
