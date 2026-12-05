import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  PostgresAcademicStructureRepository,
  PoolLike,
  AppDatabaseError,
} from '../server/postgres/index.ts';

interface MockDbState {
  academicYears: Array<{ id: string; name: string; is_current: boolean }>;
  classes: Array<{ id: string; name: string; level: number; archived: boolean }>;
  divisions: Array<{ id: string; class_id: string; name: string; room_number: string | null; archived: boolean }>;
  subjects: Array<{ id: string; name: string; code: string | null; icon: string | null }>;
  classSubjects: Array<{ class_id: string; subject_id: string }>;
  academicConfig: { test_badges: any[]; overall_badges: any[]; standing_tiers: any[] } | null;
}

function createStatefulMockPool(initial?: Partial<MockDbState>) {
  const committed: MockDbState = {
    academicYears: initial?.academicYears ? structuredClone(initial.academicYears) : [],
    classes: initial?.classes ? structuredClone(initial.classes) : [],
    divisions: initial?.divisions ? structuredClone(initial.divisions) : [],
    subjects: initial?.subjects ? structuredClone(initial.subjects) : [],
    classSubjects: initial?.classSubjects ? structuredClone(initial.classSubjects) : [],
    academicConfig: initial?.academicConfig ? structuredClone(initial.academicConfig) : null,
  };
  const executedSql: Array<{ sql: string; params?: any[] }> = [];
  let injectNext40001OnSetCurrent = false;

  const runSql = (state: MockDbState, rawSql: string, params: any[] = []): { rows: any[]; rowCount: number } => {
    const sql = rawSql.replace(/\s+/g, ' ').trim();
    executedSql.push({ sql, params });

    // Academic Years
    if (sql.startsWith('SELECT id, name, is_current FROM academic_years WHERE id = $1')) {
      const row = state.academicYears.find((y) => y.id === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith('SELECT id, name, is_current FROM academic_years ORDER BY')) {
      const rows = [...state.academicYears].sort((a, b) => Number(b.is_current) - Number(a.is_current) || b.name.localeCompare(a.name));
      return { rows, rowCount: rows.length };
    }
    if (sql === 'UPDATE academic_years SET is_current = FALSE WHERE is_current = TRUE') {
      state.academicYears.forEach((y) => { y.is_current = false; });
      return { rows: [], rowCount: 1 };
    }
    if (sql === 'UPDATE academic_years SET is_current = FALSE WHERE is_current = TRUE AND id <> $1') {
      state.academicYears.forEach((y) => { if (y.id !== params[0]) y.is_current = false; });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO academic_years')) {
      if (state.academicYears.some((y) => y.id === params[0] || y.name === params[1])) {
        throw Object.assign(new Error('duplicate key'), { code: '23505' });
      }
      if (params[2] && state.academicYears.some((y) => y.is_current)) {
        throw Object.assign(new Error('uq_academic_years_single_current'), { code: '23505' });
      }
      const row = { id: params[0], name: params[1], is_current: Boolean(params[2]) };
      state.academicYears.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql === 'UPDATE academic_years SET name = $1, is_current = $2 WHERE id = $3 RETURNING id, name, is_current') {
      const row = state.academicYears.find((y) => y.id === params[2]);
      if (!row) return { rows: [], rowCount: 0 };
      row.name = params[0];
      row.is_current = Boolean(params[1]);
      return { rows: [row], rowCount: 1 };
    }
    if (sql === 'UPDATE academic_years SET is_current = TRUE WHERE id = $1 RETURNING id, name, is_current') {
      if (injectNext40001OnSetCurrent) {
        injectNext40001OnSetCurrent = false;
        throw Object.assign(new Error('could not serialize access'), { code: '40001' });
      }
      const row = state.academicYears.find((y) => y.id === params[0]);
      if (!row) return { rows: [], rowCount: 0 };
      row.is_current = true;
      return { rows: [row], rowCount: 1 };
    }

    // Classes
    if (sql.startsWith('SELECT id, name, level, archived FROM classes WHERE id = $1')) {
      const row = state.classes.find((c) => c.id === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith('SELECT id, name, level, archived FROM classes')) {
      const onlyActive = sql.includes('WHERE archived = FALSE');
      const rows = state.classes.filter((c) => !onlyActive || !c.archived).sort((a, b) => b.level - a.level);
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('INSERT INTO classes')) {
      if (state.classes.some((c) => c.id === params[0])) {
        throw Object.assign(new Error('duplicate key'), { code: '23505' });
      }
      const row = { id: params[0], name: params[1], level: params[2], archived: Boolean(params[3]) };
      state.classes.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE classes SET name = $1, level = $2, archived = $3 WHERE id = $4')) {
      const row = state.classes.find((c) => c.id === params[3]);
      if (!row) return { rows: [], rowCount: 0 };
      row.name = params[0];
      row.level = params[1];
      row.archived = Boolean(params[2]);
      return { rows: [row], rowCount: 1 };
    }
    if (sql === 'DELETE FROM classes WHERE id = $1') {
      if (state.divisions.some((d) => d.class_id === params[0])) {
        throw Object.assign(new Error('fk violation'), { code: '23503' });
      }
      const before = state.classes.length;
      state.classes = state.classes.filter((c) => c.id !== params[0]);
      return { rows: [], rowCount: before - state.classes.length };
    }

    // Divisions
    if (sql.startsWith('SELECT id, class_id, name, room_number, archived FROM divisions WHERE id = $1')) {
      const row = state.divisions.find((d) => d.id === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith('SELECT id, class_id, name, room_number, archived FROM divisions')) {
      let rows = [...state.divisions];
      if (sql.includes('class_id = $1')) rows = rows.filter((d) => d.class_id === params[0]);
      if (sql.includes('archived = FALSE')) rows = rows.filter((d) => !d.archived);
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('INSERT INTO divisions')) {
      if (!state.classes.some((c) => c.id === params[1])) {
        throw Object.assign(new Error('fk violation'), { code: '23503' });
      }
      if (state.divisions.some((d) => d.id === params[0] || (d.class_id === params[1] && d.name === params[2]))) {
        throw Object.assign(new Error('unique violation'), { code: '23505' });
      }
      const row = { id: params[0], class_id: params[1], name: params[2], room_number: params[3], archived: Boolean(params[4]) };
      state.divisions.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE divisions SET')) {
      const row = state.divisions.find((d) => d.id === params[4]);
      if (!row) return { rows: [], rowCount: 0 };
      if (!state.classes.some((c) => c.id === params[0])) {
        throw Object.assign(new Error('fk violation'), { code: '23503' });
      }
      row.class_id = params[0];
      row.name = params[1];
      row.room_number = params[2];
      row.archived = Boolean(params[3]);
      return { rows: [row], rowCount: 1 };
    }
    if (sql === 'DELETE FROM divisions WHERE id = $1') {
      const before = state.divisions.length;
      state.divisions = state.divisions.filter((d) => d.id !== params[0]);
      return { rows: [], rowCount: before - state.divisions.length };
    }

    // Subjects
    if (sql.startsWith('SELECT id, name, code, icon FROM subjects WHERE id = $1')) {
      const row = state.subjects.find((s) => s.id === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith('SELECT id, name, code, icon FROM subjects ORDER BY')) {
      return { rows: [...state.subjects].sort((a, b) => a.name.localeCompare(b.name)), rowCount: state.subjects.length };
    }
    if (sql.startsWith('INSERT INTO subjects')) {
      if (state.subjects.some((s) => s.id === params[0])) {
        throw Object.assign(new Error('duplicate key'), { code: '23505' });
      }
      const row = { id: params[0], name: params[1], code: params[2], icon: params[3] };
      state.subjects.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE subjects SET name = $1, code = $2, icon = $3 WHERE id = $4')) {
      const row = state.subjects.find((s) => s.id === params[3]);
      if (!row) return { rows: [], rowCount: 0 };
      row.name = params[0];
      row.code = params[1];
      row.icon = params[2];
      return { rows: [row], rowCount: 1 };
    }
    if (sql === 'DELETE FROM subjects WHERE id = $1') {
      const before = state.subjects.length;
      state.subjects = state.subjects.filter((s) => s.id !== params[0]);
      return { rows: [], rowCount: before - state.subjects.length };
    }

    // Class-Subjects
    if (sql.startsWith('SELECT id FROM classes WHERE id = $1 FOR UPDATE')) {
      const row = state.classes.find((c) => c.id === params[0]);
      return { rows: row ? [{ id: row.id }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith('SELECT class_id, subject_id FROM class_subjects')) {
      const rows = params.length > 0 ? state.classSubjects.filter((cs) => cs.class_id === params[0]) : [...state.classSubjects];
      return { rows, rowCount: rows.length };
    }
    if (sql === 'INSERT INTO class_subjects (class_id, subject_id) VALUES ($1, $2) RETURNING class_id, subject_id' || sql === 'INSERT INTO class_subjects (class_id, subject_id) VALUES ($1, $2)') {
      if (!state.classes.some((c) => c.id === params[0]) || !state.subjects.some((s) => s.id === params[1])) {
        throw Object.assign(new Error('fk violation'), { code: '23503' });
      }
      if (state.classSubjects.some((cs) => cs.class_id === params[0] && cs.subject_id === params[1])) {
        throw Object.assign(new Error('unique violation'), { code: '23505' });
      }
      const row = { class_id: params[0], subject_id: params[1] };
      state.classSubjects.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql === 'DELETE FROM class_subjects WHERE class_id = $1 AND subject_id = $2') {
      const before = state.classSubjects.length;
      state.classSubjects = state.classSubjects.filter((cs) => !(cs.class_id === params[0] && cs.subject_id === params[1]));
      return { rows: [], rowCount: before - state.classSubjects.length };
    }
    if (sql === 'DELETE FROM class_subjects WHERE class_id = $1') {
      const before = state.classSubjects.length;
      state.classSubjects = state.classSubjects.filter((cs) => cs.class_id !== params[0]);
      return { rows: [], rowCount: before - state.classSubjects.length };
    }

    // Academic Config
    if (sql.startsWith('SELECT test_badges, overall_badges, standing_tiers FROM academic_config')) {
      return { rows: state.academicConfig ? [state.academicConfig] : [], rowCount: state.academicConfig ? 1 : 0 };
    }
    if (sql.startsWith('INSERT INTO academic_config')) {
      state.academicConfig = {
        test_badges: JSON.parse(params[0]),
        overall_badges: JSON.parse(params[1]),
        standing_tiers: JSON.parse(params[2]),
      };
      return { rows: [], rowCount: 1 };
    }

    throw new Error(`Unhandled mock SQL: ${sql}`);
  };

  const pool: PoolLike = {
    async query(sql: string, params?: any[]) {
      return runSql(committed, sql, params) as any;
    },
    async connect() {
      let txState: MockDbState | null = null;
      const client: any = {
        async query(rawSql: string, params?: any[]) {
          const s = rawSql.trim();
          if (s.startsWith('BEGIN')) {
            txState = structuredClone(committed);
            return { rows: [], rowCount: 0 };
          }
          if (s === 'COMMIT') {
            if (txState) {
              Object.assign(committed, txState);
              txState = null;
            }
            return { rows: [], rowCount: 0 };
          }
          if (s === 'ROLLBACK') {
            txState = null;
            return { rows: [], rowCount: 0 };
          }
          return runSql(txState || committed, s, params);
        },
        release() {},
      };
      return client;
    },
    async end() {},
    on() { return this; },
  };

  return {
    pool,
    committed,
    executedSql,
    triggerNext40001() { injectNext40001OnSetCurrent = true; },
  };
}

describe('Phase 4A-4B-1 AcademicStructureRepository Isolated Tests', () => {
  test('1. Academic years CRUD + single-current invariant + 40001 concurrency retry', async () => {
    const mock = createStatefulMockPool();
    const repo = new PostgresAcademicStructureRepository(mock.pool);

    const y1 = await repo.createAcademicYear({ id: 'ay-1', name: '2025-2026', isCurrent: true });
    assert.equal(y1.isCurrent, true);

    const y2 = await repo.createAcademicYear({ id: 'ay-2', name: '2026-2027', isCurrent: true });
    assert.equal(y2.isCurrent, true);

    const allYears = await repo.listAcademicYears();
    assert.equal(allYears.filter((y) => y.isCurrent).length, 1);
    assert.equal(allYears.find((y) => y.isCurrent)?.id, 'ay-2');

    // Simulate serialization failure on switch -> retries cleanly and succeeds
    mock.triggerNext40001();
    const switched = await repo.setCurrentAcademicYear('ay-1');
    assert.equal(switched.id, 'ay-1');
    assert.equal(switched.isCurrent, true);
    assert.equal((await repo.listAcademicYears()).filter((y) => y.isCurrent).length, 1);

    // Nonexistent academic year -> 404 AppDatabaseError
    await assert.rejects(
      () => repo.setCurrentAcademicYear('ay-missing'),
      (err: any) => err instanceof AppDatabaseError && err.httpStatus === 404
    );
  });

  test('2. Classes & Divisions CRUD, archived filtering, and FK RESTRICT protection', async () => {
    const mock = createStatefulMockPool();
    const repo = new PostgresAcademicStructureRepository(mock.pool);

    const cls = await repo.createClass({ id: 'cls-10', name: 'Standard 10', level: 10 });
    assert.equal(cls.archived, false);

    // Invalid level rejected
    await assert.rejects(
      () => repo.createClass({ id: 'cls-bad', name: 'Bad', level: 99 }),
      (err: any) => err instanceof AppDatabaseError && err.httpStatus === 400
    );

    const divA = await repo.createDivision({ id: 'div-10a', classId: 'cls-10', name: 'Division A', roomNumber: '201' });
    assert.equal(divA.roomNumber, '201');

    // Missing classId -> 400 DB_FOREIGN_KEY_VIOLATION
    await assert.rejects(
      () => repo.createDivision({ id: 'div-x', classId: 'cls-missing', name: 'Division X' }),
      (err: any) => err instanceof AppDatabaseError && err.httpStatus === 400 && err.code === 'DB_FOREIGN_KEY_VIOLATION'
    );

    // Duplicate division name in same class -> 409 DB_UNIQUE_VIOLATION
    await assert.rejects(
      () => repo.createDivision({ id: 'div-dup', classId: 'cls-10', name: 'Division A' }),
      (err: any) => err instanceof AppDatabaseError && err.httpStatus === 409 && err.code === 'DB_UNIQUE_VIOLATION'
    );

    // Cannot delete class while division exists (ON DELETE RESTRICT -> 400)
    await assert.rejects(
      () => repo.deleteClass('cls-10'),
      (err: any) => err instanceof AppDatabaseError && err.httpStatus === 400
    );

    // Archive class & verify includeArchived flag
    await repo.updateClass('cls-10', { archived: true });
    assert.equal((await repo.listClasses(false)).length, 0);
    assert.equal((await repo.listClasses(true)).length, 1);

    // Delete division then class succeeds
    assert.equal(await repo.deleteDivision('div-10a'), true);
    assert.equal(await repo.deleteClass('cls-10'), true);
  });

  test('3. Subjects CRUD, Class-Subject integrity, and transactional rollback on replaceClassSubjects', async () => {
    const mock = createStatefulMockPool({
      classes: [{ id: 'cls-10', name: 'Standard 10', level: 10, archived: false }],
    });
    const repo = new PostgresAcademicStructureRepository(mock.pool);

    const phy = await repo.createSubject({ id: 'sub-phy', name: 'Physics', code: 'PHY-10', icon: 'Atom' });
    assert.equal(phy.code, 'PHY-10');
    await repo.createSubject({ id: 'sub-math', name: 'Mathematics', code: 'MTH-10' });

    await repo.addClassSubject('cls-10', 'sub-phy');
    assert.equal((await repo.listClassSubjects('cls-10')).length, 1);

    // Duplicate class-subject rejected with 409
    await assert.rejects(
      () => repo.addClassSubject('cls-10', 'sub-phy'),
      (err: any) => err instanceof AppDatabaseError && err.httpStatus === 409
    );

    // Failed replaceClassSubjects (missing subject) rolls back cleanly, preserving existing ['sub-phy']!
    await assert.rejects(
      () => repo.replaceClassSubjects('cls-10', ['sub-math', 'sub-nonexistent']),
      (err: any) => err instanceof AppDatabaseError && err.httpStatus === 400
    );
    assert.deepEqual(await repo.listClassSubjects('cls-10'), [{ classId: 'cls-10', subjectId: 'sub-phy' }]);

    // Valid replaceClassSubjects updates atomically
    const replaced = await repo.replaceClassSubjects('cls-10', ['sub-math', 'sub-phy']);
    assert.equal(replaced.length, 2);

    assert.equal(await repo.removeClassSubject('cls-10', 'sub-phy'), true);
    assert.equal((await repo.listClassSubjects('cls-10')).length, 1);
  });

  test('4. Academic config get/update and parameterized SQL verification', async () => {
    const mock = createStatefulMockPool();
    const repo = new PostgresAcademicStructureRepository(mock.pool);

    const emptyCfg = await repo.getAcademicConfig();
    assert.deepEqual(emptyCfg, { testBadges: [], overallBadges: [], standingTiers: [] });

    await repo.updateAcademicConfig({
      testBadges: [{ id: 'tb-1', name: 'Centurion' }],
      overallBadges: [],
      standingTiers: [{ id: 'st-1', tierName: 'Distinction' }],
    });
    const saved = await repo.getAcademicConfig();
    assert.equal((saved.testBadges as any[]).length, 1);
    assert.equal((saved.standingTiers as any[]).length, 1);

    // Verify no SQL statement interpolated raw input values directly
    const cls = await repo.createClass({ id: 'cls-sql', name: "O'Reilly Test", level: 8 });
    assert.equal(cls.name, "O'Reilly Test");
    const insertCall = mock.executedSql.find((q) => q.sql.startsWith('INSERT INTO classes'));
    assert.ok(insertCall);
    assert.equal(insertCall.sql.includes("O'Reilly"), false);
  });
});
