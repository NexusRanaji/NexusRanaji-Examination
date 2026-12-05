import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  PostgresUserAuthRepository,
  PoolLike,
  AppDatabaseError,
} from '../server/postgres/index.ts';

interface MockUserRow {
  id: string;
  name: string;
  username: string;
  email: string | null;
  phone: string | null;
  role: 'superadmin' | 'teacher' | 'parent' | 'student';
  password_hash: string;
  must_change_password: boolean;
  roll_no: string | null;
  employee_id: string | null;
  class_id: string | null;
  division_id: string | null;
  bonus_points: number;
  created_at: string;
  updated_at: string | null;
}

interface MockDbState {
  users: MockUserRow[];
  classes: Array<{ id: string; name: string }>;
  divisions: Array<{ id: string; class_id: string; name: string }>;
  subjects: Array<{ id: string; name: string }>;
  parentChildren: Array<{ parent_id: string; student_id: string }>;
  teacherAssignments: Array<{
    teacher_id: string;
    class_id: string;
    division_id: string | null;
    subject_id: string;
  }>;
  loginAudits: Array<{
    id: string;
    occurred_at: string;
    user_id: string | null;
    user_name: string | null;
    role: string;
    identifier: string;
    ip_address: string | null;
    user_agent: string | null;
    status: 'Success' | 'Failed';
    failure_reason: string | null;
  }>;
  deletedCredentialAudits: Array<{
    id: string;
    deleted_user_id: string;
    deleted_user_name: string;
    role: string;
    identifier: string;
    deleted_by: string;
    reason: string | null;
  }>;
}

function createStatefulMockPool(initial?: Partial<MockDbState>) {
  const committed: MockDbState = {
    users: initial?.users ? structuredClone(initial.users) : [],
    classes: initial?.classes ? structuredClone(initial.classes) : [{ id: 'c-1', name: 'Class 10' }],
    divisions: initial?.divisions
      ? structuredClone(initial.divisions)
      : [
          { id: 'd-1a', class_id: 'c-1', name: 'A' },
          { id: 'd-2a', class_id: 'c-2', name: 'A' },
        ],
    subjects: initial?.subjects ? structuredClone(initial.subjects) : [{ id: 'sub-math', name: 'Mathematics' }],
    parentChildren: initial?.parentChildren ? structuredClone(initial.parentChildren) : [],
    teacherAssignments: initial?.teacherAssignments ? structuredClone(initial.teacherAssignments) : [],
    loginAudits: initial?.loginAudits ? structuredClone(initial.loginAudits) : [],
    deletedCredentialAudits: initial?.deletedCredentialAudits
      ? structuredClone(initial.deletedCredentialAudits)
      : [],
  };

  const executedSql: Array<{ sql: string; params?: any[] }> = [];

  const runSql = (state: MockDbState, rawSql: string, params: any[] = []): { rows: any[]; rowCount: number } => {
    const sql = rawSql.replace(/\s+/g, ' ').trim();
    executedSql.push({ sql, params });

    // listUsers COUNT
    if (sql.startsWith('SELECT COUNT(*)::int AS total FROM users')) {
      const filtered = filterUsers(state.users, sql, params);
      return { rows: [{ total: filtered.length }], rowCount: 1 };
    }

    // listUsers SELECT
    if (sql.includes('FROM users') && sql.includes('ORDER BY role ASC, name ASC, id ASC LIMIT')) {
      const limit = Number(params[params.length - 2]);
      const offset = Number(params[params.length - 1]);
      const filterParams = params.slice(0, params.length - 2);
      const filtered = filterUsers(state.users, sql, filterParams).sort(
        (a, b) => a.role.localeCompare(b.role) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
      );
      const paged = filtered.slice(offset, offset + limit).map(stripHashForPublicSelect);
      return { rows: paged, rowCount: paged.length };
    }

    // findById / locked SELECT FOR UPDATE
    if (
      sql.includes('FROM users WHERE id = $1') &&
      !sql.startsWith('SELECT id, role FROM users') &&
      !sql.startsWith('DELETE')
    ) {
      const row = state.users.find((u) => u.id === params[0]);
      return { rows: row ? [stripHashForPublicSelect(row)] : [], rowCount: row ? 1 : 0 };
    }

    // findByIdentifier
    if (sql.includes('FROM users WHERE LOWER(username) = $1 OR LOWER(email) = $1 LIMIT 1')) {
      const iden = String(params[0]).toLowerCase();
      const row = state.users.find(
        (u) => u.username.toLowerCase() === iden || (u.email && u.email.toLowerCase() === iden)
      );
      return { rows: row ? [stripHashForPublicSelect(row)] : [], rowCount: row ? 1 : 0 };
    }

    // findAuthCredentialsByIdentifier
    if (sql.startsWith('SELECT id, username, role, password_hash, must_change_password FROM users')) {
      const iden = String(params[0]).toLowerCase();
      const expectedRole = params[1];
      const row = state.users.find(
        (u) =>
          (u.username.toLowerCase() === iden || (u.email && u.email.toLowerCase() === iden)) &&
          (!expectedRole || u.role === expectedRole)
      );
      return {
        rows: row
          ? [
              {
                id: row.id,
                username: row.username,
                role: row.role,
                password_hash: row.password_hash,
                must_change_password: row.must_change_password,
              },
            ]
          : [],
        rowCount: row ? 1 : 0,
      };
    }

    // createUser
    if (sql.startsWith('INSERT INTO users (')) {
      const [
        id,
        name,
        username,
        email,
        phone,
        role,
        password_hash,
        must_change_password,
        roll_no,
        employee_id,
        class_id,
        division_id,
        bonus_points,
        created_at,
      ] = params;

      if (
        state.users.some(
          (u) =>
            u.id === id ||
            u.username.toLowerCase() === String(username).toLowerCase() ||
            (email && u.email && u.email.toLowerCase() === String(email).toLowerCase())
        )
      ) {
        throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
      }

      const row: MockUserRow = {
        id,
        name,
        username,
        email,
        phone,
        role,
        password_hash,
        must_change_password,
        roll_no,
        employee_id,
        class_id,
        division_id,
        bonus_points,
        created_at,
        updated_at: null,
      };
      state.users.push(row);
      return { rows: [stripHashForPublicSelect(row)], rowCount: 1 };
    }

    // updateUser
    if (sql.startsWith('UPDATE users SET name = $1, email = $2')) {
      const id = params[8];
      const row = state.users.find((u) => u.id === id);
      if (!row) return { rows: [], rowCount: 0 };
      if (
        params[1] &&
        state.users.some((u) => u.id !== id && u.email && u.email.toLowerCase() === String(params[1]).toLowerCase())
      ) {
        throw Object.assign(new Error('duplicate email'), { code: '23505' });
      }
      row.name = params[0];
      row.email = params[1];
      row.phone = params[2];
      row.roll_no = params[3];
      row.employee_id = params[4];
      row.class_id = params[5];
      row.division_id = params[6];
      row.must_change_password = Boolean(params[7]);
      row.updated_at = new Date().toISOString();
      return { rows: [stripHashForPublicSelect(row)], rowCount: 1 };
    }

    // updatePasswordHash
    if (sql.startsWith('UPDATE users SET password_hash = $1, must_change_password = $2')) {
      const row = state.users.find((u) => u.id === params[2]);
      if (!row) return { rows: [], rowCount: 0 };
      row.password_hash = params[0];
      row.must_change_password = Boolean(params[1]);
      row.updated_at = new Date().toISOString();
      return { rows: [], rowCount: 1 };
    }

    // adjustStudentBonusPoints
    if (sql.startsWith('UPDATE users SET bonus_points = GREATEST(0, bonus_points + $1)')) {
      const row = state.users.find((u) => u.id === params[1] && u.role === 'student');
      if (!row) return { rows: [], rowCount: 0 };
      row.bonus_points = Math.max(0, row.bonus_points + Number(params[0]));
      row.updated_at = new Date().toISOString();
      return { rows: [{ bonus_points: row.bonus_points }], rowCount: 1 };
    }

    // deleteUser
    if (sql === 'DELETE FROM users WHERE id = $1') {
      const idx = state.users.findIndex((u) => u.id === params[0]);
      if (idx === -1) return { rows: [], rowCount: 0 };
      state.users.splice(idx, 1);
      return { rows: [], rowCount: 1 };
    }

    // deleted_credential_audits
    if (sql.startsWith('INSERT INTO deleted_credential_audits')) {
      state.deletedCredentialAudits.push({
        id: params[0],
        deleted_user_id: params[1],
        deleted_user_name: params[2],
        role: params[3],
        identifier: params[4],
        deleted_by: params[5],
        reason: params[6],
      });
      return { rows: [], rowCount: 1 };
    }

    // Role checks
    if (sql === 'SELECT id, role FROM users WHERE id = ANY($1::text[])') {
      const ids: string[] = params[0] || [];
      const rows = state.users.filter((u) => ids.includes(u.id)).map((u) => ({ id: u.id, role: u.role }));
      return { rows, rowCount: rows.length };
    }
    if (sql === 'SELECT id, role FROM users WHERE id = $1 FOR UPDATE' || sql === 'SELECT id, role FROM users WHERE id = $1') {
      const row = state.users.find((u) => u.id === params[0]);
      return { rows: row ? [{ id: row.id, role: row.role }] : [], rowCount: row ? 1 : 0 };
    }

    // Parent-children
    if (sql === 'SELECT student_id FROM parent_children WHERE parent_id = $1 ORDER BY student_id ASC') {
      const rows = state.parentChildren
        .filter((pc) => pc.parent_id === params[0])
        .sort((a, b) => a.student_id.localeCompare(b.student_id))
        .map((pc) => ({ student_id: pc.student_id }));
      return { rows, rowCount: rows.length };
    }
    if (sql === 'SELECT parent_id FROM parent_children WHERE student_id = $1 ORDER BY parent_id ASC') {
      const rows = state.parentChildren
        .filter((pc) => pc.student_id === params[0])
        .sort((a, b) => a.parent_id.localeCompare(b.parent_id))
        .map((pc) => ({ parent_id: pc.parent_id }));
      return { rows, rowCount: rows.length };
    }
    if (sql === 'INSERT INTO parent_children (parent_id, student_id) VALUES ($1, $2)') {
      if (state.parentChildren.some((pc) => pc.parent_id === params[0] && pc.student_id === params[1])) {
        throw Object.assign(new Error('duplicate parent_children'), { code: '23505' });
      }
      state.parentChildren.push({ parent_id: params[0], student_id: params[1] });
      return { rows: [], rowCount: 1 };
    }
    if (sql === 'DELETE FROM parent_children WHERE parent_id = $1 AND student_id = $2') {
      const before = state.parentChildren.length;
      state.parentChildren = state.parentChildren.filter(
        (pc) => !(pc.parent_id === params[0] && pc.student_id === params[1])
      );
      return { rows: [], rowCount: before - state.parentChildren.length };
    }
    if (sql === 'DELETE FROM parent_children WHERE parent_id = $1') {
      const before = state.parentChildren.length;
      state.parentChildren = state.parentChildren.filter((pc) => pc.parent_id !== params[0]);
      return { rows: [], rowCount: before - state.parentChildren.length };
    }

    // Classes / Subjects / Divisions lookups for teacher assignments
    if (sql === 'SELECT id FROM classes WHERE id = $1') {
      const row = state.classes.find((c) => c.id === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql === 'SELECT id FROM subjects WHERE id = $1') {
      const row = state.subjects.find((s) => s.id === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql === 'SELECT id, class_id FROM divisions WHERE id = $1') {
      const row = state.divisions.find((d) => d.id === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }

    // Teacher assignments
    if (
      sql ===
      'SELECT teacher_id, class_id, division_id, subject_id FROM teacher_assignments WHERE teacher_id = $1 ORDER BY class_id ASC, subject_id ASC'
    ) {
      const rows = state.teacherAssignments
        .filter((ta) => ta.teacher_id === params[0])
        .sort((a, b) => a.class_id.localeCompare(b.class_id) || a.subject_id.localeCompare(b.subject_id));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('INNER JOIN teacher_assignments ta ON ta.teacher_id = u.id')) {
      const classId = params[0];
      let idx = 1;
      const divId = sql.includes('ta.division_id IS NULL OR ta.division_id =') ? params[idx++] : undefined;
      const subId = sql.includes('ta.subject_id =') ? params[idx++] : undefined;

      const matchingTeacherIds = new Set(
        state.teacherAssignments
          .filter(
            (ta) =>
              ta.class_id === classId &&
              (divId === undefined || ta.division_id === null || ta.division_id === divId) &&
              (subId === undefined || ta.subject_id === subId)
          )
          .map((ta) => ta.teacher_id)
      );

      const rows = state.users
        .filter((u) => u.role === 'teacher' && matchingTeacherIds.has(u.id))
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
        .map(stripHashForPublicSelect);
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('INSERT INTO teacher_assignments (teacher_id, class_id, division_id, subject_id)')) {
      const [teacher_id, class_id, division_id, subject_id] = params;
      const dup = state.teacherAssignments.some(
        (ta) =>
          ta.teacher_id === teacher_id &&
          ta.class_id === class_id &&
          ta.subject_id === subject_id &&
          (ta.division_id ?? '') === (division_id ?? '')
      );
      if (dup) {
        throw Object.assign(new Error('uq_teacher_assignments_scope'), { code: '23505' });
      }
      const row = { teacher_id, class_id, division_id: division_id ?? null, subject_id };
      state.teacherAssignments.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.startsWith('DELETE FROM teacher_assignments WHERE teacher_id = $1 AND class_id = $2')) {
      const [teacher_id, class_id, subject_id, divKey] = params;
      const before = state.teacherAssignments.length;
      state.teacherAssignments = state.teacherAssignments.filter(
        (ta) =>
          !(
            ta.teacher_id === teacher_id &&
            ta.class_id === class_id &&
            ta.subject_id === subject_id &&
            (ta.division_id ?? '') === divKey
          )
      );
      return { rows: [], rowCount: before - state.teacherAssignments.length };
    }
    if (sql === 'DELETE FROM teacher_assignments WHERE teacher_id = $1') {
      const before = state.teacherAssignments.length;
      state.teacherAssignments = state.teacherAssignments.filter((ta) => ta.teacher_id !== params[0]);
      return { rows: [], rowCount: before - state.teacherAssignments.length };
    }

    // Login audits
    if (sql.startsWith('INSERT INTO login_audits')) {
      state.loginAudits.push({
        id: params[0],
        occurred_at: params[1],
        user_id: params[2],
        user_name: params[3],
        role: params[4],
        identifier: params[5],
        ip_address: params[6],
        user_agent: params[7],
        status: params[8],
        failure_reason: params[9],
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('SELECT COUNT(*)::int AS total FROM login_audits')) {
      const filtered = filterAudits(state.loginAudits, sql, params);
      return { rows: [{ total: filtered.length }], rowCount: 1 };
    }
    if (sql.includes('FROM login_audits') && sql.includes('ORDER BY occurred_at DESC, id ASC LIMIT')) {
      const limit = Number(params[params.length - 2]);
      const offset = Number(params[params.length - 1]);
      const filterParams = params.slice(0, params.length - 2);
      const filtered = filterAudits(state.loginAudits, sql, filterParams).sort(
        (a, b) => b.occurred_at.localeCompare(a.occurred_at) || a.id.localeCompare(b.id)
      );
      const paged = filtered.slice(offset, offset + limit);
      return { rows: paged, rowCount: paged.length };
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

function stripHashForPublicSelect(u: MockUserRow) {
  const { password_hash: _ph, ...rest } = u;
  return { ...rest };
}

function filterUsers(users: MockUserRow[], sql: string, params: any[]) {
  let idx = 0;
  const role = sql.includes('role = $') ? params[idx++] : undefined;
  const classId = sql.includes('class_id = $') ? params[idx++] : undefined;
  const divisionId = sql.includes('division_id = $') ? params[idx++] : undefined;
  const search = sql.includes('LOWER(name) LIKE $') ? String(params[idx++]).replace(/%/g, '') : undefined;

  return users.filter(
    (u) =>
      (role === undefined || u.role === role) &&
      (classId === undefined || u.class_id === classId) &&
      (divisionId === undefined || u.division_id === divisionId) &&
      (search === undefined ||
        u.name.toLowerCase().includes(search) ||
        u.username.toLowerCase().includes(search))
  );
}

function filterAudits(audits: MockDbState['loginAudits'], sql: string, params: any[]) {
  let idx = 0;
  const userId = sql.includes('user_id = $') ? params[idx++] : undefined;
  const status = sql.includes('status = $') ? params[idx++] : undefined;
  return audits.filter(
    (a) =>
      (userId === undefined || a.user_id === userId) &&
      (status === undefined || a.status === status)
  );
}

describe('Phase 4A-4B-2: PostgresUserAuthRepository (isolated)', () => {
  test('creates users, finds/lists with pagination, and never leaks passwordHash in ordinary results', async () => {
    const { pool, executedSql } = createStatefulMockPool();
    const repo = new PostgresUserAuthRepository(pool);

    const s1 = await repo.createUser({
      id: 'stu-1',
      name: 'Aarav Sharma',
      username: 'aarav.s',
      email: 'aarav@school.test',
      phone: '9990001111',
      role: 'student',
      passwordHash: '$2b$10$secretHashAarav',
      mustChangePassword: true,
      rollNo: '101',
      employeeId: null,
      classId: 'c-1',
      divisionId: 'd-1a',
      bonusPoints: 5,
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    assert.equal(s1.id, 'stu-1');
    assert.equal('passwordHash' in (s1 as any), false);

    await repo.createUser({
      id: 'stu-2',
      name: 'Diya Patel',
      username: 'diya.p',
      email: 'diya@school.test',
      phone: null,
      role: 'student',
      passwordHash: '$2b$10$secretHashDiya',
      mustChangePassword: false,
      rollNo: '102',
      employeeId: null,
      classId: 'c-1',
      divisionId: 'd-1a',
      bonusPoints: 0,
      createdAt: '2026-01-02T00:00:00.000Z',
    });

    const foundById = await repo.findById('stu-1');
    assert.ok(foundById);
    assert.equal('passwordHash' in (foundById as any), false);

    const foundByIden = await repo.findByIdentifier('AARAV@SCHOOL.TEST');
    assert.equal(foundByIden?.id, 'stu-1');
    assert.equal('passwordHash' in (foundByIden as any), false);

    const page1 = await repo.listUsers({ role: 'student', classId: 'c-1' }, { page: 1, limit: 1 });
    assert.equal(page1.total, 2);
    assert.equal(page1.totalPages, 2);
    assert.equal(page1.items.length, 1);
    assert.equal(page1.items[0].name, 'Aarav Sharma');
    assert.equal('passwordHash' in (page1.items[0] as any), false);

    // Narrowly scoped credential lookup
    const creds = await repo.findAuthCredentialsByIdentifier('aarav.s', 'student');
    assert.ok(creds);
    assert.equal(creds.passwordHash, '$2b$10$secretHashAarav');
    assert.equal(creds.mustChangePassword, true);

    const wrongRoleCreds = await repo.findAuthCredentialsByIdentifier('aarav.s', 'teacher');
    assert.equal(wrongRoleCreds, null);

    // Parameterized SQL check
    assert.ok(executedSql.some((q) => q.sql.includes('INSERT INTO users') && q.sql.includes('$1')));
  });

  test('enforces updateUser allowlist, supports updatePasswordHash, and rejects duplicate username/email', async () => {
    const { pool } = createStatefulMockPool();
    const repo = new PostgresUserAuthRepository(pool);

    await repo.createUser({
      id: 'u-1',
      name: 'Teacher One',
      username: 't.one',
      email: 't1@school.test',
      phone: null,
      role: 'teacher',
      passwordHash: 'hash-1',
      mustChangePassword: true,
      rollNo: null,
      employeeId: 'EMP-1',
      classId: null,
      divisionId: null,
      bonusPoints: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    await assert.rejects(
      () => repo.updateUser('u-1', { role: 'superadmin' } as any),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 403 && err.code === 'FORBIDDEN_FIELD_UPDATE'
    );

    await assert.rejects(
      () => repo.updateUser('u-1', { passwordHash: 'hacked' } as any),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 403
    );

    const updated = await repo.updateUser('u-1', { name: 'Teacher One Updated', phone: '9876543210' });
    assert.equal(updated?.name, 'Teacher One Updated');
    assert.equal(updated?.role, 'teacher');

    const pwUpdated = await repo.updatePasswordHash('u-1', 'hash-2', false);
    assert.equal(pwUpdated, true);
    const creds = await repo.findAuthCredentialsByIdentifier('t.one');
    assert.equal(creds?.passwordHash, 'hash-2');
    assert.equal(creds?.mustChangePassword, false);

    // Duplicate username -> 409
    await assert.rejects(
      () =>
        repo.createUser({
          id: 'u-2',
          name: 'Duplicate',
          username: 'T.ONE',
          email: 'other@school.test',
          phone: null,
          role: 'teacher',
          passwordHash: 'h',
          mustChangePassword: false,
          rollNo: null,
          employeeId: null,
          classId: null,
          divisionId: null,
          bonusPoints: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
        }),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 409
    );
  });

  test('deletes user and writes deleted_credential_audits atomically', async () => {
    const { pool, state } = createStatefulMockPool();
    const repo = new PostgresUserAuthRepository(pool);

    await repo.createUser({
      id: 'u-del',
      name: 'Temp Student',
      username: 'temp.s',
      email: null,
      phone: null,
      role: 'student',
      passwordHash: 'hash',
      mustChangePassword: false,
      rollNo: '999',
      employeeId: null,
      classId: 'c-1',
      divisionId: 'd-1a',
      bonusPoints: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    const deleted = await repo.deleteUser('u-del', {
      id: 'aud-1',
      deletedUserName: 'Temp Student',
      role: 'student',
      identifier: 'temp.s',
      deletedBy: 'admin-1',
      reason: 'Withdrawn',
    });
    assert.equal(deleted, true);
    assert.equal(await repo.findById('u-del'), null);
    assert.equal(state.deletedCredentialAudits.length, 1);
    assert.equal(state.deletedCredentialAudits[0].deleted_user_id, 'u-del');

    const missing = await repo.deleteUser('no-such-user', {
      id: 'aud-2',
      deletedUserName: 'None',
      role: 'student',
      identifier: 'none',
      deletedBy: 'admin-1',
    });
    assert.equal(missing, false);
    assert.equal(state.deletedCredentialAudits.length, 1);
  });

  test('manages parent-child links, enforces roles/self-link, and rolls back invalid replaceParentChildren', async () => {
    const { pool } = createStatefulMockPool();
    const repo = new PostgresUserAuthRepository(pool);

    await repo.createUser({
      id: 'par-1',
      name: 'Parent 1',
      username: 'par1',
      email: null,
      phone: null,
      role: 'parent',
      passwordHash: 'h',
      mustChangePassword: false,
      rollNo: null,
      employeeId: null,
      classId: null,
      divisionId: null,
      bonusPoints: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    await repo.createUser({
      id: 'stu-1',
      name: 'Student 1',
      username: 'stu1',
      email: null,
      phone: null,
      role: 'student',
      passwordHash: 'h',
      mustChangePassword: false,
      rollNo: '1',
      employeeId: null,
      classId: 'c-1',
      divisionId: 'd-1a',
      bonusPoints: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    await repo.linkParentChild('par-1', 'stu-1');
    assert.deepEqual(await repo.getLinkedChildIds('par-1'), ['stu-1']);
    assert.deepEqual(await repo.getLinkedParentIds('stu-1'), ['par-1']);

    // Duplicate link -> 409
    await assert.rejects(
      () => repo.linkParentChild('par-1', 'stu-1'),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 409
    );

    // Self link -> 400
    await assert.rejects(
      () => repo.linkParentChild('par-1', 'par-1'),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 400
    );

    // Transactional rollback on invalid student in replaceParentChildren
    await assert.rejects(
      () => repo.replaceParentChildren('par-1', ['stu-1', 'missing-student']),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 404
    );
    assert.deepEqual(await repo.getLinkedChildIds('par-1'), ['stu-1']);

    assert.equal(await repo.unlinkParentChild('par-1', 'stu-1'), true);
    assert.deepEqual(await repo.getLinkedChildIds('par-1'), []);
  });

  test('manages teacher assignments with nullable divisionId, class-division validation, and rollback', async () => {
    const { pool } = createStatefulMockPool();
    const repo = new PostgresUserAuthRepository(pool);

    await repo.createUser({
      id: 'tch-1',
      name: 'Math Teacher',
      username: 'math.t',
      email: null,
      phone: null,
      role: 'teacher',
      passwordHash: 'h',
      mustChangePassword: false,
      rollNo: null,
      employeeId: 'E1',
      classId: null,
      divisionId: null,
      bonusPoints: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    // Null divisionId (all divisions in class)
    const allDiv = await repo.addTeacherAssignment({
      teacherId: 'tch-1',
      classId: 'c-1',
      divisionId: null,
      subjectId: 'sub-math',
    });
    assert.equal(allDiv.divisionId, null);

    // Duplicate null divisionId -> 409
    await assert.rejects(
      () =>
        repo.addTeacherAssignment({
          teacherId: 'tch-1',
          classId: 'c-1',
          divisionId: null,
          subjectId: 'sub-math',
        }),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 409
    );

    // Division belonging to another class -> 400 INVALID_DIVISION_CLASS_MISMATCH
    await assert.rejects(
      () =>
        repo.addTeacherAssignment({
          teacherId: 'tch-1',
          classId: 'c-1',
          divisionId: 'd-2a',
          subjectId: 'sub-math',
        }),
      (err: unknown) =>
        err instanceof AppDatabaseError && err.code === 'INVALID_DIVISION_CLASS_MISMATCH' && err.httpStatus === 400
    );

    const matchedTeachers = await repo.listTeachersByClassOrSubject({
      classId: 'c-1',
      divisionId: 'd-1a',
      subjectId: 'sub-math',
    });
    assert.equal(matchedTeachers.length, 1);
    assert.equal('passwordHash' in (matchedTeachers[0] as any), false);

    // Transactional rollback on invalid replaceTeacherAssignments
    await assert.rejects(
      () =>
        repo.replaceTeacherAssignments('tch-1', [
          { teacherId: 'tch-1', classId: 'c-1', divisionId: 'd-1a', subjectId: 'sub-math' },
          { teacherId: 'tch-1', classId: 'c-1', divisionId: 'd-2a', subjectId: 'sub-math' },
        ]),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 400
    );
    const preserved = await repo.getTeacherAssignments('tch-1');
    assert.equal(preserved.length, 1);
    assert.equal(preserved[0].divisionId, null);

    assert.equal(
      await repo.removeTeacherAssignment({ teacherId: 'tch-1', classId: 'c-1', divisionId: null, subjectId: 'sub-math' }),
      true
    );
    assert.equal((await repo.getTeacherAssignments('tch-1')).length, 0);
  });

  test('adjusts student bonus points (clamped >= 0) and records/lists login audits', async () => {
    const { pool } = createStatefulMockPool();
    const repo = new PostgresUserAuthRepository(pool);

    await repo.createUser({
      id: 'stu-b',
      name: 'Bonus Student',
      username: 'bonus.s',
      email: null,
      phone: null,
      role: 'student',
      passwordHash: 'h',
      mustChangePassword: false,
      rollNo: '10',
      employeeId: null,
      classId: 'c-1',
      divisionId: 'd-1a',
      bonusPoints: 10,
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    assert.equal(await repo.adjustStudentBonusPoints('stu-b', 5), 15);
    assert.equal(await repo.adjustStudentBonusPoints('stu-b', -50), 0);

    await repo.recordLoginAudit({
      id: 'la-1',
      occurredAt: '2026-01-01T10:00:00.000Z',
      userId: 'stu-b',
      userName: 'Bonus Student',
      role: 'student',
      identifier: 'bonus.s',
      ipAddress: '127.0.0.1',
      userAgent: 'TestAgent',
      status: 'Success',
      failureReason: null,
    });
    await repo.recordLoginAudit({
      id: 'la-2',
      occurredAt: '2026-01-01T11:00:00.000Z',
      userId: 'stu-b',
      userName: 'Bonus Student',
      role: 'student',
      identifier: 'bonus.s',
      ipAddress: '127.0.0.1',
      userAgent: 'TestAgent',
      status: 'Failed',
      failureReason: 'Bad password',
    });

    const failedOnly = await repo.listLoginAudits({ userId: 'stu-b', status: 'Failed' }, { page: 1, limit: 10 });
    assert.equal(failedOnly.total, 1);
    assert.equal(failedOnly.items[0].id, 'la-2');
    assert.equal(failedOnly.items[0].failureReason, 'Bad password');
  });
});
