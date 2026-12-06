import pg from 'pg';
import { AppDatabaseError, mapPostgresError } from './errors.ts';
import { PoolLike } from './pool.ts';
import { withTransaction } from './transaction.ts';
import {
  AuthCredentialsRecord,
  DbContext,
  DeletedCredentialAuditInput,
  LoginAuditRecord,
  PaginatedResult,
  PaginationParams,
  PublicUserRecord,
  TeacherAssignmentRecord,
  UserAuthRepo,
  UserRecord,
  UserRole,
} from './repositories.ts';

const PUBLIC_USER_COLUMNS = `
  id, name, username, email, phone, role, must_change_password,
  roll_no, employee_id, class_id, division_id, bonus_points, created_at, updated_at
`;

function mapPublicUserRow(row: any): PublicUserRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    username: String(row.username),
    email: row.email ?? null,
    phone: row.phone ?? null,
    role: row.role as UserRole,
    mustChangePassword: Boolean(row.must_change_password),
    rollNo: row.roll_no ?? null,
    employeeId: row.employee_id ?? null,
    classId: row.class_id ?? null,
    divisionId: row.division_id ?? null,
    bonusPoints: Number(row.bonus_points ?? 0),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt: row.updated_at
      ? row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : String(row.updated_at)
      : null,
  };
}

function mapLoginAuditRow(row: any): LoginAuditRecord {
  return {
    id: String(row.id),
    occurredAt: row.occurred_at instanceof Date ? row.occurred_at.toISOString() : String(row.occurred_at),
    userId: row.user_id ?? null,
    userName: row.user_name ?? null,
    role: String(row.role),
    identifier: String(row.identifier),
    ipAddress: row.ip_address ?? null,
    userAgent: row.user_agent ?? null,
    status: row.status as 'Success' | 'Failed',
    failureReason: row.failure_reason ?? null,
  };
}

function assertNonEmpty(val: unknown, field: string): string {
  const s = typeof val === 'string' ? val.trim() : '';
  if (!s) {
    throw new AppDatabaseError({
      code: 'VALIDATION_ERROR',
      httpStatus: 400,
      message: `${field} is required and cannot be empty.`,
    });
  }
  return s;
}

function normalizePagination(pagination?: PaginationParams): { page: number; limit: number; offset: number } {
  const page = Math.max(1, Math.floor(Number(pagination?.page ?? 1) || 1));
  const limit = Math.min(5000, Math.max(1, Math.floor(Number(pagination?.limit ?? 50) || 50)));
  return { page, limit, offset: (page - 1) * limit };
}

export class PostgresUserAuthRepository implements UserAuthRepo {
  constructor(private readonly pool: PoolLike) {}

  private query<R extends pg.QueryResultRow = any>(
    tx: DbContext | undefined,
    sql: string,
    params?: any[]
  ): Promise<pg.QueryResult<R>> {
    return tx ? tx.query<R>(sql, params) : this.pool.query<R>(sql, params);
  }

  private async runInTx<T>(
    tx: DbContext | undefined,
    fn: (client: pg.PoolClient) => Promise<T>
  ): Promise<T> {
    if (tx) return fn(tx);
    return withTransaction(this.pool, fn);
  }

  // ---------------------------------------------------------------------------
  // User Queries & CRUD (Never returns password_hash)
  // ---------------------------------------------------------------------------

  public async listUsers(
    filters: { role?: UserRole; classId?: string; divisionId?: string; search?: string } = {},
    pagination?: PaginationParams,
    tx?: DbContext
  ): Promise<PaginatedResult<PublicUserRecord>> {
    const { page, limit, offset } = normalizePagination(pagination);
    const clauses: string[] = [];
    const params: any[] = [];

    if (filters.role) {
      params.push(filters.role);
      clauses.push(`role = $${params.length}`);
    }
    if (filters.classId) {
      params.push(filters.classId.trim());
      clauses.push(`class_id = $${params.length}`);
    }
    if (filters.divisionId) {
      params.push(filters.divisionId.trim());
      clauses.push(`division_id = $${params.length}`);
    }
    if (filters.search && filters.search.trim()) {
      params.push(`%${filters.search.trim().toLowerCase()}%`);
      clauses.push(`(LOWER(name) LIKE $${params.length} OR LOWER(username) LIKE $${params.length})`);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM users ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);

      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT ${PUBLIC_USER_COLUMNS} FROM users ${where} ORDER BY role ASC, name ASC, id ASC LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map(mapPublicUserRow),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async findById(userId: string, tx?: DbContext): Promise<PublicUserRecord | null> {
    const cleanId = assertNonEmpty(userId, 'User id');
    try {
      const res = await this.query(tx, `SELECT ${PUBLIC_USER_COLUMNS} FROM users WHERE id = $1`, [cleanId]);
      return res.rows[0] ? mapPublicUserRow(res.rows[0]) : null;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async findByIdentifier(identifier: string, tx?: DbContext): Promise<PublicUserRecord | null> {
    const clean = assertNonEmpty(identifier, 'Identifier').toLowerCase();
    try {
      const res = await this.query(
        tx,
        `SELECT ${PUBLIC_USER_COLUMNS} FROM users WHERE LOWER(username) = $1 OR LOWER(email) = $1 LIMIT 1`,
        [clean]
      );
      return res.rows[0] ? mapPublicUserRow(res.rows[0]) : null;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  /**
   * Narrowly scoped credential lookup for authentication verification only.
   */
  public async findAuthCredentialsByIdentifier(
    identifier: string,
    expectedRole?: UserRole,
    tx?: DbContext
  ): Promise<AuthCredentialsRecord | null> {
    const clean = assertNonEmpty(identifier, 'Identifier').toLowerCase();
    try {
      const params: any[] = [clean];
      const roleClause = expectedRole ? `AND role = $2` : '';
      if (expectedRole) params.push(expectedRole);

      const res = await this.query(
        tx,
        `SELECT id, username, role, password_hash, must_change_password
         FROM users
         WHERE (LOWER(username) = $1 OR LOWER(email) = $1) ${roleClause}
         LIMIT 1`,
        params
      );
      if (!res.rows[0]) return null;
      const r = res.rows[0];
      return {
        id: String(r.id),
        username: String(r.username),
        role: r.role as UserRole,
        passwordHash: String(r.password_hash),
        mustChangePassword: Boolean(r.must_change_password),
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async createUser(user: UserRecord, tx?: DbContext): Promise<PublicUserRecord> {
    const id = assertNonEmpty(user?.id, 'User id');
    const name = assertNonEmpty(user?.name, 'User name');
    const username = assertNonEmpty(user?.username, 'Username');
    const passwordHash = assertNonEmpty(user?.passwordHash, 'Password hash');
    const role = user?.role;
    if (!['superadmin', 'teacher', 'parent', 'student'].includes(String(role))) {
      throw new AppDatabaseError({ code: 'VALIDATION_ERROR', httpStatus: 400, message: 'Invalid user role.' });
    }

    const email = user.email ? String(user.email).trim() : null;
    const phone = user.phone ? String(user.phone).trim() : null;

    try {
      const res = await this.query(
        tx,
        `INSERT INTO users (
           id, name, username, email, phone, role, password_hash,
           must_change_password, roll_no, employee_id, class_id, division_id, bonus_points, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         RETURNING ${PUBLIC_USER_COLUMNS}`,
        [
          id,
          name,
          username,
          email,
          phone,
          role,
          passwordHash,
          Boolean(user.mustChangePassword),
          user.rollNo ?? null,
          user.employeeId ?? null,
          user.classId ?? null,
          user.divisionId ?? null,
          Math.max(0, Number(user.bonusPoints ?? 0) || 0),
          user.createdAt || new Date().toISOString(),
        ]
      );
      return mapPublicUserRow(res.rows[0]);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  /**
   * Profile-allowlisted update: never alters role, id, or password_hash.
   */
  public async updateUser(
    userId: string,
    patch: Partial<Pick<PublicUserRecord, 'name' | 'email' | 'phone' | 'rollNo' | 'employeeId' | 'classId' | 'divisionId' | 'mustChangePassword'>>,
    tx?: DbContext
  ): Promise<PublicUserRecord | null> {
    const cleanId = assertNonEmpty(userId, 'User id');
    if ((patch as any)?.role !== undefined || (patch as any)?.passwordHash !== undefined || (patch as any)?.password !== undefined) {
      throw new AppDatabaseError({
        code: 'FORBIDDEN_FIELD_UPDATE',
        httpStatus: 403,
        message: 'Role and password fields cannot be modified via profile update.',
      });
    }
    if (patch.name !== undefined) assertNonEmpty(patch.name, 'User name');

    try {
      return await this.runInTx(tx, async (client) => {
        const curRes = await client.query(`SELECT ${PUBLIC_USER_COLUMNS} FROM users WHERE id = $1 FOR UPDATE`, [
          cleanId,
        ]);
        if (curRes.rows.length === 0) return null;
        const cur = mapPublicUserRow(curRes.rows[0]);

        const upd = await client.query(
          `UPDATE users
           SET name = $1,
               email = $2,
               phone = $3,
               roll_no = $4,
               employee_id = $5,
               class_id = $6,
               division_id = $7,
               must_change_password = $8,
               updated_at = NOW()
           WHERE id = $9
           RETURNING ${PUBLIC_USER_COLUMNS}`,
          [
            patch.name !== undefined ? patch.name.trim() : cur.name,
            patch.email !== undefined ? (patch.email ? String(patch.email).trim() : null) : cur.email,
            patch.phone !== undefined ? (patch.phone ? String(patch.phone).trim() : null) : cur.phone,
            patch.rollNo !== undefined ? patch.rollNo : cur.rollNo,
            patch.employeeId !== undefined ? patch.employeeId : cur.employeeId,
            patch.classId !== undefined ? patch.classId : cur.classId,
            patch.divisionId !== undefined ? patch.divisionId : cur.divisionId,
            patch.mustChangePassword !== undefined ? Boolean(patch.mustChangePassword) : cur.mustChangePassword,
            cleanId,
          ]
        );
        return mapPublicUserRow(upd.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async updatePasswordHash(
    userId: string,
    passwordHash: string,
    mustChangePassword: boolean,
    tx?: DbContext
  ): Promise<boolean> {
    const cleanId = assertNonEmpty(userId, 'User id');
    const cleanHash = assertNonEmpty(passwordHash, 'Password hash');
    try {
      const res = await this.query(
        tx,
        'UPDATE users SET password_hash = $1, must_change_password = $2, updated_at = NOW() WHERE id = $3',
        [cleanHash, Boolean(mustChangePassword), cleanId]
      );
      return (res.rowCount ?? 0) > 0;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async deleteUser(userId: string, audit: DeletedCredentialAuditInput, tx?: DbContext): Promise<boolean> {
    const cleanId = assertNonEmpty(userId, 'User id');
    const auditId = assertNonEmpty(audit?.id, 'Audit id');
    try {
      return await this.runInTx(tx, async (client) => {
        const delRes = await client.query('DELETE FROM users WHERE id = $1', [cleanId]);
        if ((delRes.rowCount ?? 0) === 0) return false;

        await client.query(
          `INSERT INTO deleted_credential_audits
             (id, deleted_user_id, deleted_user_name, role, identifier, deleted_by, reason)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            auditId,
            cleanId,
            audit.deletedUserName,
            audit.role,
            audit.identifier,
            audit.deletedBy,
            audit.reason ?? null,
          ]
        );
        return true;
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  // ---------------------------------------------------------------------------
  // Parent-Child Relationships
  // ---------------------------------------------------------------------------

  private async verifyParentAndStudentRoles(
    client: pg.PoolClient,
    parentId: string,
    studentId: string
  ): Promise<void> {
    if (parentId === studentId) {
      throw new AppDatabaseError({
        code: 'INVALID_RELATIONSHIP',
        httpStatus: 400,
        message: 'A user cannot be linked to themselves.',
      });
    }
    const res = await client.query('SELECT id, role FROM users WHERE id = ANY($1::text[])', [[parentId, studentId]]);
    const parent = res.rows.find((r: any) => r.id === parentId);
    const student = res.rows.find((r: any) => r.id === studentId);
    if (!parent) {
      throw new AppDatabaseError({ code: 'NOT_FOUND', httpStatus: 404, message: `Parent "${parentId}" not found.` });
    }
    if (parent.role !== 'parent') {
      throw new AppDatabaseError({
        code: 'INVALID_ROLE',
        httpStatus: 400,
        message: `User "${parentId}" does not have parent role.`,
      });
    }
    if (!student) {
      throw new AppDatabaseError({ code: 'NOT_FOUND', httpStatus: 404, message: `Student "${studentId}" not found.` });
    }
    if (student.role !== 'student') {
      throw new AppDatabaseError({
        code: 'INVALID_ROLE',
        httpStatus: 400,
        message: `User "${studentId}" does not have student role.`,
      });
    }
  }

  public async getLinkedChildIds(parentId: string, tx?: DbContext): Promise<string[]> {
    const cleanId = assertNonEmpty(parentId, 'Parent id');
    try {
      const res = await this.query(
        tx,
        'SELECT student_id FROM parent_children WHERE parent_id = $1 ORDER BY student_id ASC',
        [cleanId]
      );
      return res.rows.map((r: any) => String(r.student_id));
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async getLinkedParentIds(studentId: string, tx?: DbContext): Promise<string[]> {
    const cleanId = assertNonEmpty(studentId, 'Student id');
    try {
      const res = await this.query(
        tx,
        'SELECT parent_id FROM parent_children WHERE student_id = $1 ORDER BY parent_id ASC',
        [cleanId]
      );
      return res.rows.map((r: any) => String(r.parent_id));
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async linkParentChild(parentId: string, studentId: string, tx?: DbContext): Promise<void> {
    const pId = assertNonEmpty(parentId, 'Parent id');
    const sId = assertNonEmpty(studentId, 'Student id');
    try {
      await this.runInTx(tx, async (client) => {
        await this.verifyParentAndStudentRoles(client, pId, sId);
        await client.query(
          'INSERT INTO parent_children (parent_id, student_id) VALUES ($1, $2)',
          [pId, sId]
        );
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async unlinkParentChild(parentId: string, studentId: string, tx?: DbContext): Promise<boolean> {
    const pId = assertNonEmpty(parentId, 'Parent id');
    const sId = assertNonEmpty(studentId, 'Student id');
    try {
      const res = await this.query(
        tx,
        'DELETE FROM parent_children WHERE parent_id = $1 AND student_id = $2',
        [pId, sId]
      );
      return (res.rowCount ?? 0) > 0;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async replaceParentChildren(parentId: string, studentIds: string[], tx?: DbContext): Promise<void> {
    const pId = assertNonEmpty(parentId, 'Parent id');
    const uniqueStudents = [...new Set((studentIds || []).map((s) => assertNonEmpty(s, 'Student id')))];

    try {
      await this.runInTx(tx, async (client) => {
        const pRes = await client.query('SELECT id, role FROM users WHERE id = $1 FOR UPDATE', [pId]);
        if (pRes.rows.length === 0) {
          throw new AppDatabaseError({ code: 'NOT_FOUND', httpStatus: 404, message: `Parent "${pId}" not found.` });
        }
        if (pRes.rows[0].role !== 'parent') {
          throw new AppDatabaseError({
            code: 'INVALID_ROLE',
            httpStatus: 400,
            message: `User "${pId}" does not have parent role.`,
          });
        }

        for (const sId of uniqueStudents) {
          await this.verifyParentAndStudentRoles(client, pId, sId);
        }

        await client.query('DELETE FROM parent_children WHERE parent_id = $1', [pId]);
        for (const sId of uniqueStudents) {
          await client.query('INSERT INTO parent_children (parent_id, student_id) VALUES ($1, $2)', [pId, sId]);
        }
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  // ---------------------------------------------------------------------------
  // Teacher Assignments
  // ---------------------------------------------------------------------------

  private async validateTeacherAssignmentRefs(
    client: pg.PoolClient,
    a: TeacherAssignmentRecord
  ): Promise<{ teacherId: string; classId: string; divisionId: string | null; subjectId: string }> {
    const teacherId = assertNonEmpty(a?.teacherId, 'Teacher id');
    const classId = assertNonEmpty(a?.classId, 'Class id');
    const subjectId = assertNonEmpty(a?.subjectId, 'Subject id');
    const divisionId = a?.divisionId && String(a.divisionId).trim() !== '' && a.divisionId !== 'all'
      ? String(a.divisionId).trim()
      : null;

    const tRes = await client.query('SELECT id, role FROM users WHERE id = $1', [teacherId]);
    if (tRes.rows.length === 0 || tRes.rows[0].role !== 'teacher') {
      throw new AppDatabaseError({
        code: 'INVALID_TEACHER',
        httpStatus: 400,
        message: `User "${teacherId}" is not a valid teacher.`,
      });
    }

    const cRes = await client.query('SELECT id FROM classes WHERE id = $1', [classId]);
    if (cRes.rows.length === 0) {
      throw new AppDatabaseError({ code: 'NOT_FOUND', httpStatus: 400, message: `Class "${classId}" not found.` });
    }

    const sRes = await client.query('SELECT id FROM subjects WHERE id = $1', [subjectId]);
    if (sRes.rows.length === 0) {
      throw new AppDatabaseError({ code: 'NOT_FOUND', httpStatus: 400, message: `Subject "${subjectId}" not found.` });
    }

    if (divisionId !== null) {
      const dRes = await client.query('SELECT id, class_id FROM divisions WHERE id = $1', [divisionId]);
      if (dRes.rows.length === 0 || dRes.rows[0].class_id !== classId) {
        throw new AppDatabaseError({
          code: 'INVALID_DIVISION_CLASS_MISMATCH',
          httpStatus: 400,
          message: `Division "${divisionId}" does not belong to class "${classId}".`,
        });
      }
    }

    return { teacherId, classId, divisionId, subjectId };
  }

  public async getTeacherAssignments(teacherId: string, tx?: DbContext): Promise<TeacherAssignmentRecord[]> {
    const cleanId = assertNonEmpty(teacherId, 'Teacher id');
    try {
      const res = await this.query(
        tx,
        'SELECT teacher_id, class_id, division_id, subject_id FROM teacher_assignments WHERE teacher_id = $1 ORDER BY class_id ASC, subject_id ASC',
        [cleanId]
      );
      return res.rows.map((r: any) => ({
        teacherId: String(r.teacher_id),
        classId: String(r.class_id),
        divisionId: r.division_id ?? null,
        subjectId: String(r.subject_id),
      }));
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async listTeachersByClassOrSubject(
    filters: { classId: string; divisionId?: string | null; subjectId?: string },
    tx?: DbContext
  ): Promise<PublicUserRecord[]> {
    const classId = assertNonEmpty(filters?.classId, 'Class id');
    const params: any[] = [classId];
    const clauses: string[] = ['ta.class_id = $1', "u.role = 'teacher'"];

    if (filters.divisionId) {
      params.push(filters.divisionId.trim());
      clauses.push(`(ta.division_id IS NULL OR ta.division_id = $${params.length})`);
    }
    if (filters.subjectId) {
      params.push(filters.subjectId.trim());
      clauses.push(`ta.subject_id = $${params.length}`);
    }

    try {
      const res = await this.query(
        tx,
        `SELECT DISTINCT ${PUBLIC_USER_COLUMNS.split(',').map((c) => `u.${c.trim()}`).join(', ')}
         FROM users u
         INNER JOIN teacher_assignments ta ON ta.teacher_id = u.id
         WHERE ${clauses.join(' AND ')}
         ORDER BY u.name ASC, u.id ASC`,
        params
      );
      return res.rows.map(mapPublicUserRow);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async addTeacherAssignment(
    assignment: TeacherAssignmentRecord,
    tx?: DbContext
  ): Promise<TeacherAssignmentRecord> {
    try {
      return await this.runInTx(tx, async (client) => {
        const clean = await this.validateTeacherAssignmentRefs(client, assignment);
        const res = await client.query(
          `INSERT INTO teacher_assignments (teacher_id, class_id, division_id, subject_id)
           VALUES ($1, $2, $3, $4)
           RETURNING teacher_id, class_id, division_id, subject_id`,
          [clean.teacherId, clean.classId, clean.divisionId, clean.subjectId]
        );
        return {
          teacherId: String(res.rows[0].teacher_id),
          classId: String(res.rows[0].class_id),
          divisionId: res.rows[0].division_id ?? null,
          subjectId: String(res.rows[0].subject_id),
        };
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async removeTeacherAssignment(assignment: TeacherAssignmentRecord, tx?: DbContext): Promise<boolean> {
    const teacherId = assertNonEmpty(assignment?.teacherId, 'Teacher id');
    const classId = assertNonEmpty(assignment?.classId, 'Class id');
    const subjectId = assertNonEmpty(assignment?.subjectId, 'Subject id');
    const divKey = assignment?.divisionId ? String(assignment.divisionId).trim() : '';

    try {
      const res = await this.query(
        tx,
        `DELETE FROM teacher_assignments
         WHERE teacher_id = $1 AND class_id = $2 AND subject_id = $3 AND COALESCE(division_id, '') = $4`,
        [teacherId, classId, subjectId, divKey]
      );
      return (res.rowCount ?? 0) > 0;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async replaceTeacherAssignments(
    teacherId: string,
    assignments: TeacherAssignmentRecord[],
    tx?: DbContext
  ): Promise<void> {
    const cleanTeacherId = assertNonEmpty(teacherId, 'Teacher id');
    try {
      await this.runInTx(tx, async (client) => {
        const tRes = await client.query('SELECT id, role FROM users WHERE id = $1 FOR UPDATE', [cleanTeacherId]);
        if (tRes.rows.length === 0 || tRes.rows[0].role !== 'teacher') {
          throw new AppDatabaseError({
            code: 'INVALID_TEACHER',
            httpStatus: 400,
            message: `User "${cleanTeacherId}" is not a valid teacher.`,
          });
        }

        const validated: TeacherAssignmentRecord[] = [];
        for (const item of assignments || []) {
          validated.push(
            await this.validateTeacherAssignmentRefs(client, { ...item, teacherId: cleanTeacherId })
          );
        }

        await client.query('DELETE FROM teacher_assignments WHERE teacher_id = $1', [cleanTeacherId]);
        for (const v of validated) {
          await client.query(
            'INSERT INTO teacher_assignments (teacher_id, class_id, division_id, subject_id) VALUES ($1, $2, $3, $4)',
            [v.teacherId, v.classId, v.divisionId, v.subjectId]
          );
        }
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  // ---------------------------------------------------------------------------
  // Bonus Points & Login Audits
  // ---------------------------------------------------------------------------

  public async adjustStudentBonusPoints(studentId: string, delta: number, tx?: DbContext): Promise<number> {
    const cleanId = assertNonEmpty(studentId, 'Student id');
    const numericDelta = Number(delta);
    if (!Number.isFinite(numericDelta)) {
      throw new AppDatabaseError({ code: 'VALIDATION_ERROR', httpStatus: 400, message: 'Invalid bonus delta.' });
    }
    try {
      const res = await this.query(
        tx,
        `UPDATE users
         SET bonus_points = GREATEST(0, bonus_points + $1), updated_at = NOW()
         WHERE id = $2 AND role = 'student'
         RETURNING bonus_points`,
        [numericDelta, cleanId]
      );
      if (res.rows.length === 0) {
        throw new AppDatabaseError({ code: 'NOT_FOUND', httpStatus: 404, message: `Student "${cleanId}" not found.` });
      }
      return Number(res.rows[0].bonus_points);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async recordLoginAudit(
    audit: Omit<LoginAuditRecord, 'occurredAt'> & { occurredAt?: string },
    tx?: DbContext
  ): Promise<void> {
    const id = assertNonEmpty(audit?.id, 'Audit id');
    const role = assertNonEmpty(audit?.role, 'Audit role');
    const identifier = assertNonEmpty(audit?.identifier, 'Audit identifier');
    if (audit?.status !== 'Success' && audit?.status !== 'Failed') {
      throw new AppDatabaseError({ code: 'VALIDATION_ERROR', httpStatus: 400, message: 'Invalid audit status.' });
    }

    try {
      await this.query(
        tx,
        `INSERT INTO login_audits
           (id, occurred_at, user_id, user_name, role, identifier, ip_address, user_agent, status, failure_reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          id,
          audit.occurredAt || new Date().toISOString(),
          audit.userId ?? null,
          audit.userName ?? null,
          role,
          identifier,
          audit.ipAddress ?? null,
          audit.userAgent ?? null,
          audit.status,
          audit.failureReason ?? null,
        ]
      );
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async listLoginAudits(
    filters: { userId?: string; status?: 'Success' | 'Failed' } = {},
    pagination?: PaginationParams,
    tx?: DbContext
  ): Promise<PaginatedResult<LoginAuditRecord>> {
    const { page, limit, offset } = normalizePagination(pagination);
    const clauses: string[] = [];
    const params: any[] = [];

    if (filters.userId) {
      params.push(filters.userId.trim());
      clauses.push(`user_id = $${params.length}`);
    }
    if (filters.status) {
      params.push(filters.status);
      clauses.push(`status = $${params.length}`);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM login_audits ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);

      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT id, occurred_at, user_id, user_name, role, identifier, ip_address, user_agent, status, failure_reason
         FROM login_audits ${where}
         ORDER BY occurred_at DESC, id ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map(mapLoginAuditRow),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
}
