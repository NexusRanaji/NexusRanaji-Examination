import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  PostgresQuestionBankRepository,
  PoolLike,
  AppDatabaseError,
  QuestionBankRecord,
} from '../server/postgres/index.ts';

interface MockQuestionRow {
  id: string;
  text: string;
  type: string;
  options: any;
  correct_answer: any;
  tolerance: number | null;
  explanation: string | null;
  points: number;
  subject_id: string;
  class_id: string;
  chapter_name: string;
  difficulty: string;
  teacher_id: string | null;
  image_url: string | null;
  created_at: string;
  updated_at: string | null;
}

interface MockDbState {
  classes: Array<{ id: string; archived: boolean }>;
  subjects: Array<{ id: string }>;
  classSubjects: Array<{ class_id: string; subject_id: string }>;
  teacherAssignments: Array<{ teacher_id: string; class_id: string; subject_id: string }>;
  questionBank: MockQuestionRow[];
}

function createStatefulMockPool(initial?: Partial<MockDbState>) {
  const committed: MockDbState = {
    classes: initial?.classes
      ? structuredClone(initial.classes)
      : [
          { id: 'cls-10', archived: false },
          { id: 'cls-arch', archived: true },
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
      : [{ teacher_id: 'tch-1', class_id: 'cls-10', subject_id: 'sub-math' }],
    questionBank: initial?.questionBank ? structuredClone(initial.questionBank) : [],
  };

  const executedSql: Array<{ sql: string; params?: any[] }> = [];

  const filterRows = (rows: MockQuestionRow[], sql: string, params: any[]) => {
    let idx = 0;
    const classId = sql.includes('class_id = $') ? params[idx++] : undefined;
    const subjectId = sql.includes('subject_id = $') ? params[idx++] : undefined;
    const chapterName = sql.includes('chapter_name = $') ? params[idx++] : undefined;
    const teacherId = sql.includes('teacher_id = $') ? params[idx++] : undefined;
    const type = sql.includes('type = $') ? params[idx++] : undefined;

    return rows.filter(
      (q) =>
        (classId === undefined || q.class_id === classId) &&
        (subjectId === undefined || q.subject_id === subjectId) &&
        (chapterName === undefined || q.chapter_name === chapterName) &&
        (teacherId === undefined || q.teacher_id === teacherId) &&
        (type === undefined || q.type === type)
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
    if (sql.startsWith('SELECT 1 FROM teacher_assignments WHERE teacher_id = $1 AND class_id = $2 AND subject_id = $3')) {
      const found = state.teacherAssignments.some(
        (ta) => ta.teacher_id === params[0] && ta.class_id === params[1] && ta.subject_id === params[2]
      );
      return { rows: found ? [{ '?column?': 1 }] : [], rowCount: found ? 1 : 0 };
    }

    if (sql.startsWith('SELECT COUNT(*)::int AS total FROM question_bank')) {
      const filtered = filterRows(state.questionBank, sql, params);
      return { rows: [{ total: filtered.length }], rowCount: 1 };
    }

    if (sql.includes('FROM question_bank') && sql.includes('ORDER BY created_at DESC, id ASC LIMIT')) {
      const limit = Number(params[params.length - 2]);
      const offset = Number(params[params.length - 1]);
      const filterParams = params.slice(0, params.length - 2);
      const filtered = filterRows(state.questionBank, sql, filterParams).sort(
        (a, b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id)
      );
      const paged = filtered.slice(offset, offset + limit).map((r) => structuredClone(r));
      return { rows: paged, rowCount: paged.length };
    }

    if (sql.startsWith('SELECT') && sql.includes('FROM question_bank WHERE id = $1')) {
      const row = state.questionBank.find((q) => q.id === params[0]);
      return { rows: row ? [structuredClone(row)] : [], rowCount: row ? 1 : 0 };
    }

    if (sql.startsWith('INSERT INTO question_bank (')) {
      const [
        id,
        text,
        type,
        optionsJson,
        correctAnswerJson,
        tolerance,
        explanation,
        points,
        subject_id,
        class_id,
        chapter_name,
        difficulty,
        teacher_id,
        image_url,
        created_at,
      ] = params;

      if (state.questionBank.some((q) => q.id === id)) {
        throw Object.assign(new Error('duplicate key value violates unique constraint "question_bank_pkey"'), {
          code: '23505',
        });
      }

      const row: MockQuestionRow = {
        id,
        text,
        type,
        options: JSON.parse(optionsJson),
        correct_answer: correctAnswerJson === null ? null : JSON.parse(correctAnswerJson),
        tolerance,
        explanation,
        points: Number(points),
        subject_id,
        class_id,
        chapter_name,
        difficulty,
        teacher_id,
        image_url,
        created_at,
        updated_at: null,
      };
      state.questionBank.push(row);
      return { rows: [structuredClone(row)], rowCount: 1 };
    }

    if (sql.startsWith('UPDATE question_bank SET text = $1')) {
      const id = params[12];
      const row = state.questionBank.find((q) => q.id === id);
      if (!row) return { rows: [], rowCount: 0 };
      row.text = params[0];
      row.type = params[1];
      row.options = JSON.parse(params[2]);
      row.correct_answer = params[3] === null ? null : JSON.parse(params[3]);
      row.tolerance = params[4];
      row.explanation = params[5];
      row.points = Number(params[6]);
      row.subject_id = params[7];
      row.class_id = params[8];
      row.chapter_name = params[9];
      row.difficulty = params[10];
      row.image_url = params[11];
      row.updated_at = new Date().toISOString();
      return { rows: [structuredClone(row)], rowCount: 1 };
    }

    if (sql === 'DELETE FROM question_bank WHERE id = $1') {
      const idx = state.questionBank.findIndex((q) => q.id === params[0]);
      if (idx === -1) return { rows: [], rowCount: 0 };
      state.questionBank.splice(idx, 1);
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

describe('Phase 4A-4B-3: PostgresQuestionBankRepository (isolated)', () => {
  test('supports all 7 canonical question types, legacy aliases, JSONB round-trip, and rejects unsupported types', async () => {
    const { pool, executedSql } = createStatefulMockPool();
    const repo = new PostgresQuestionBankRepository(pool);

    const samples: Array<{ input: any; expectedType: string }> = [
      {
        input: {
          id: 'q-1',
          text: '2 + 2 = ?',
          type: 'mcq', // alias -> single
          options: [
            { id: 'a', text: '3' },
            { id: 'b', text: '4' },
          ],
          correctAnswer: 'b',
          points: 5,
          subjectId: 'sub-math',
          classId: 'cls-10',
          chapterName: 'Arithmetic',
          difficulty: 'easy',
          teacherId: 'tch-1',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        expectedType: 'single',
      },
      {
        input: {
          id: 'q-2',
          text: 'Zero is even.',
          type: 'boolean', // alias -> true_false
          options: [],
          correctAnswer: true,
          points: 2,
          subjectId: 'sub-math',
          classId: 'cls-10',
          chapterName: 'Arithmetic',
          difficulty: 'easy',
          teacherId: 'tch-1',
          createdAt: '2026-01-02T00:00:00.000Z',
        },
        expectedType: 'true_false',
      },
      {
        input: {
          id: 'q-3',
          text: 'Select primes',
          type: 'multi-select', // alias -> multi
          options: [
            { id: 'o1', text: '2' },
            { id: 'o2', text: '3' },
            { id: 'o3', text: '4' },
          ],
          correctAnswer: ['o1', 'o2'],
          points: 4,
          subjectId: 'sub-math',
          classId: 'cls-10',
          chapterName: 'Primes',
          difficulty: 'medium',
          teacherId: 'tch-1',
          createdAt: '2026-01-03T00:00:00.000Z',
        },
        expectedType: 'multi',
      },
      {
        input: {
          id: 'q-4',
          text: 'Unit of force?',
          type: 'short-answer', // alias -> short
          options: [],
          correctAnswer: 'Newton',
          points: 3,
          subjectId: 'sub-phy',
          classId: 'cls-10',
          chapterName: 'Laws',
          difficulty: 'easy',
          createdAt: '2026-01-04T00:00:00.000Z',
        },
        expectedType: 'short',
      },
      {
        input: {
          id: 'q-5',
          text: 'Value of pi to 2 decimals?',
          type: 'numeric', // alias -> numerical
          options: [],
          correctAnswer: 3.14,
          tolerance: 0.02,
          points: 5,
          subjectId: 'sub-math',
          classId: 'cls-10',
          chapterName: 'Geometry',
          difficulty: 'medium',
          createdAt: '2026-01-05T00:00:00.000Z',
        },
        expectedType: 'numerical',
      },
      {
        input: {
          id: 'q-6',
          text: 'Water boils at ___ C.',
          type: 'fill-in-the-blank', // alias -> fill_blank
          options: [],
          correctAnswer: '100',
          points: 2,
          subjectId: 'sub-phy',
          classId: 'cls-10',
          chapterName: 'Heat',
          difficulty: 'easy',
          createdAt: '2026-01-06T00:00:00.000Z',
        },
        expectedType: 'fill_blank',
      },
      {
        input: {
          id: 'q-7',
          text: 'Explain Pythagoras theorem.',
          type: 'essay', // alias -> subjective
          options: [],
          correctAnswer: '',
          points: 10,
          subjectId: 'sub-math',
          classId: 'cls-10',
          chapterName: 'Geometry',
          difficulty: 'hard',
          createdAt: '2026-01-07T00:00:00.000Z',
        },
        expectedType: 'subjective',
      },
    ];

    for (const s of samples) {
      const created = await repo.createQuestion(s.input as QuestionBankRecord);
      assert.equal(created.type, s.expectedType);
      const fetched = await repo.findById(created.id);
      assert.deepEqual(fetched?.options, created.options);
      assert.deepEqual(fetched?.correctAnswer, created.correctAnswer);
    }

    const subj = await repo.findById('q-7');
    assert.equal(subj?.correctAnswer, null);

    const num = await repo.findById('q-5');
    assert.equal(num?.tolerance, 0.02);

    // Unsupported question type rejected
    await assert.rejects(
      () =>
        repo.createQuestion({
          id: 'q-bad',
          text: 'Bad type',
          type: 'matching_matrix' as any,
          options: [],
          correctAnswer: 'x',
          points: 5,
          subjectId: 'sub-math',
          classId: 'cls-10',
          chapterName: 'Ch1',
          difficulty: 'easy',
          createdAt: '2026-01-08T00:00:00.000Z',
        }),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 400
    );

    assert.ok(executedSql.some((q) => q.sql.includes('INSERT INTO question_bank') && q.sql.includes('$1')));
  });

  test('preserves zero points/marks and zero tolerance, and rejects invalid numeric values and corrupt JSONB', async () => {
    const { pool, state } = createStatefulMockPool();
    const repo = new PostgresQuestionBankRepository(pool);

    const zeroPoints = await repo.createQuestion({
      id: 'q-zero',
      text: 'Practice numerical',
      type: 'numerical',
      options: [],
      correctAnswer: 42,
      tolerance: 0,
      points: 0,
      subjectId: 'sub-math',
      classId: 'cls-10',
      chapterName: 'Practice',
      difficulty: 'easy',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    assert.equal(zeroPoints.points, 0);
    assert.equal(zeroPoints.tolerance, 0);

    // Invalid negative points
    await assert.rejects(
      () =>
        repo.createQuestion({
          ...zeroPoints,
          id: 'q-neg',
          points: -1,
        }),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 400
    );

    // Invalid negative tolerance
    await assert.rejects(
      () =>
        repo.createQuestion({
          ...zeroPoints,
          id: 'q-neg-tol',
          tolerance: -0.1,
        }),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 400
    );

    // Corrupt JSONB stored in DB must not be returned as a valid question
    state.questionBank.push({
      id: 'q-corrupt',
      text: 'Corrupt',
      type: 'single',
      options: 'not-an-array',
      correct_answer: 'a',
      tolerance: null,
      explanation: null,
      points: 5,
      subject_id: 'sub-math',
      class_id: 'cls-10',
      chapter_name: 'Ch1',
      difficulty: 'easy',
      teacher_id: null,
      image_url: null,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: null,
    });
    await assert.rejects(
      () => repo.findById('q-corrupt'),
      (err: unknown) => err instanceof AppDatabaseError && err.code === 'CORRUPT_JSONB_DATA' && err.httpStatus === 500
    );
  });

  test('enforces teacher ownership, class/subject assignment scope, and immutable identifiers', async () => {
    const { pool } = createStatefulMockPool();
    const repo = new PostgresQuestionBankRepository(pool);

    // Teacher creates within assigned scope (cls-10, sub-math)
    const created = await repo.createQuestion(
      {
        id: 'q-t1',
        text: 'Solve x=1',
        type: 'short',
        options: [],
        correctAnswer: '1',
        points: 5,
        subjectId: 'sub-math',
        classId: 'cls-10',
        chapterName: 'Algebra',
        difficulty: 'easy',
        teacherId: 'tch-1',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      undefined,
      { id: 'tch-1', role: 'teacher' }
    );
    assert.equal(created.teacherId, 'tch-1');

    // Spoofed teacherId rejected
    await assert.rejects(
      () =>
        repo.createQuestion(
          {
            ...created,
            id: 'q-spoof',
            teacherId: 'tch-other',
          },
          undefined,
          { id: 'tch-1', role: 'teacher' }
        ),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 403
    );

    // Unassigned subject rejected for teacher
    await assert.rejects(
      () =>
        repo.createQuestion(
          {
            ...created,
            id: 'q-unassigned',
            subjectId: 'sub-phy',
          },
          undefined,
          { id: 'tch-1', role: 'teacher' }
        ),
      (err: unknown) => err instanceof AppDatabaseError && err.code === 'FORBIDDEN_SCOPE' && err.httpStatus === 403
    );

    // Another teacher cannot update or delete tch-1's question
    await assert.rejects(
      () => repo.updateQuestion('q-t1', { text: 'Hijacked' }, undefined, { id: 'tch-2', role: 'teacher' }),
      (err: unknown) => err instanceof AppDatabaseError && err.code === 'FORBIDDEN_OWNERSHIP' && err.httpStatus === 403
    );
    await assert.rejects(
      () => repo.deleteQuestion('q-t1', undefined, { id: 'tch-2', role: 'teacher' }),
      (err: unknown) => err instanceof AppDatabaseError && err.code === 'FORBIDDEN_OWNERSHIP' && err.httpStatus === 403
    );

    // Immutable id / teacherId cannot be reassigned via updateQuestion
    await assert.rejects(
      () => repo.updateQuestion('q-t1', { teacherId: 'tch-2' }),
      (err: unknown) => err instanceof AppDatabaseError && err.code === 'FORBIDDEN_FIELD_UPDATE' && err.httpStatus === 403
    );

    const updated = await repo.updateQuestion(
      'q-t1',
      { text: 'Solve x=2', points: 0 },
      undefined,
      { id: 'tch-1', role: 'teacher' }
    );
    assert.equal(updated?.text, 'Solve x=2');
    assert.equal(updated?.points, 0);

    assert.equal(await repo.deleteQuestion('q-t1', undefined, { id: 'tch-1', role: 'teacher' }), true);
    assert.equal(await repo.findById('q-t1'), null);
  });

  test('handles bulk transactional atomicity, duplicate/reference errors, and deterministic pagination', async () => {
    const { pool } = createStatefulMockPool();
    const repo = new PostgresQuestionBankRepository(pool);

    // Bulk rollback when second item is invalid
    await assert.rejects(
      () =>
        repo.createQuestionsBulk([
          {
            id: 'q-b1',
            text: 'Valid 1',
            type: 'short',
            options: [],
            correctAnswer: 'yes',
            points: 5,
            subjectId: 'sub-math',
            classId: 'cls-10',
            chapterName: 'Ch1',
            difficulty: 'easy',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
          {
            id: 'q-b2',
            text: 'Invalid subject not offered in cls-10',
            type: 'short',
            options: [],
            correctAnswer: 'no',
            points: 5,
            subjectId: 'sub-art',
            classId: 'cls-10',
            chapterName: 'Ch1',
            difficulty: 'easy',
            createdAt: '2026-01-02T00:00:00.000Z',
          },
        ]),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 400
    );
    assert.equal(await repo.findById('q-b1'), null);

    // Valid bulk insert
    const inserted = await repo.createQuestionsBulk([
      {
        id: 'q-b1',
        text: 'Q1',
        type: 'short',
        options: [],
        correctAnswer: 'a1',
        points: 1,
        subjectId: 'sub-math',
        classId: 'cls-10',
        chapterName: 'Ch1',
        difficulty: 'easy',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'q-b2',
        text: 'Q2',
        type: 'numerical',
        options: [],
        correctAnswer: 10,
        points: 2,
        subjectId: 'sub-math',
        classId: 'cls-10',
        chapterName: 'Ch1',
        difficulty: 'medium',
        createdAt: '2026-01-02T00:00:00.000Z',
      },
    ]);
    assert.equal(inserted.length, 2);

    // Duplicate ID -> 409
    await assert.rejects(
      () => repo.createQuestion(inserted[0]),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 409
    );

    // Archived class -> 400
    await assert.rejects(
      () => repo.createQuestion({ ...inserted[0], id: 'q-arch', classId: 'cls-arch' }),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 400
    );

    // Deterministic ordering (created_at DESC, id ASC) & type filtering
    const page1 = await repo.listQuestions({ classId: 'cls-10' }, { page: 1, limit: 1 });
    assert.equal(page1.total, 2);
    assert.equal(page1.items[0].id, 'q-b2');

    const numOnly = await repo.listQuestions({ type: 'numeric' });
    assert.equal(numOnly.total, 1);
    assert.equal(numOnly.items[0].id, 'q-b2');
  });
});
