import pg from 'pg';
import { AppDatabaseError, mapPostgresError } from './errors.ts';
import { PoolLike } from './pool.ts';
import { withTransaction } from './transaction.ts';
import {
  AcademicStructureRepo,
  AcademicYearRecord,
  ClassRecord,
  DbContext,
  DivisionRecord,
  SubjectRecord,
} from './repositories.ts';

function mapAcademicYearRow(row: any): AcademicYearRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    isCurrent: Boolean(row.is_current),
  };
}

function mapClassRow(row: any): ClassRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    level: Number(row.level),
    archived: Boolean(row.archived),
  };
}

function mapDivisionRow(row: any): DivisionRecord {
  return {
    id: String(row.id),
    classId: String(row.class_id),
    name: String(row.name),
    roomNumber: row.room_number !== undefined ? row.room_number : null,
    archived: Boolean(row.archived),
  };
}

function mapSubjectRow(row: any): SubjectRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    code: row.code !== undefined ? row.code : null,
    icon: row.icon !== undefined ? row.icon : null,
  };
}

function assertNonEmptyString(val: unknown, fieldName: string): string {
  const s = typeof val === 'string' ? val.trim() : '';
  if (!s) {
    throw new AppDatabaseError({
      code: 'VALIDATION_ERROR',
      httpStatus: 400,
      message: `${fieldName} is required and cannot be empty.`,
    });
  }
  return s;
}

export class PostgresAcademicStructureRepository implements AcademicStructureRepo {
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
    fn: (client: pg.PoolClient) => Promise<T>,
    retryable = false
  ): Promise<T> {
    if (tx) {
      return fn(tx);
    }
    return withTransaction(this.pool, fn, {
      isolationLevel: retryable ? 'SERIALIZABLE' : 'READ COMMITTED',
      retryOnSerializationFailure: retryable,
      maxRetries: retryable ? 2 : 0,
    });
  }

  // ---------------------------------------------------------------------------
  // Academic Years
  // ---------------------------------------------------------------------------

  public async listAcademicYears(tx?: DbContext): Promise<AcademicYearRecord[]> {
    try {
      const res = await this.query(tx,
        'SELECT id, name, is_current FROM academic_years ORDER BY is_current DESC, name DESC, id ASC'
      );
      return res.rows.map(mapAcademicYearRow);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async getAcademicYearById(id: string, tx?: DbContext): Promise<AcademicYearRecord | null> {
    const cleanId = assertNonEmptyString(id, 'Academic year id');
    try {
      const res = await this.query(tx,
        'SELECT id, name, is_current FROM academic_years WHERE id = $1',
        [cleanId]
      );
      return res.rows[0] ? mapAcademicYearRow(res.rows[0]) : null;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async createAcademicYear(input: AcademicYearRecord, tx?: DbContext): Promise<AcademicYearRecord> {
    const id = assertNonEmptyString(input?.id, 'Academic year id');
    const name = assertNonEmptyString(input?.name, 'Academic year name');
    const isCurrent = Boolean(input?.isCurrent);

    try {
      return await this.runInTx(
        tx,
        async (client) => {
          if (isCurrent) {
            await client.query('UPDATE academic_years SET is_current = FALSE WHERE is_current = TRUE');
          }
          const res = await client.query(
            'INSERT INTO academic_years (id, name, is_current) VALUES ($1, $2, $3) RETURNING id, name, is_current',
            [id, name, isCurrent]
          );
          return mapAcademicYearRow(res.rows[0]);
        },
        isCurrent
      );
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async updateAcademicYear(
    id: string,
    patch: Partial<Omit<AcademicYearRecord, 'id'>>,
    tx?: DbContext
  ): Promise<AcademicYearRecord | null> {
    const cleanId = assertNonEmptyString(id, 'Academic year id');
    if (patch.name !== undefined) {
      assertNonEmptyString(patch.name, 'Academic year name');
    }

    try {
      return await this.runInTx(
        tx,
        async (client) => {
          const existingRes = await client.query(
            'SELECT id, name, is_current FROM academic_years WHERE id = $1 FOR UPDATE',
            [cleanId]
          );
          if (existingRes.rows.length === 0) return null;
          const existing = mapAcademicYearRow(existingRes.rows[0]);

          const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
          const nextCurrent = patch.isCurrent !== undefined ? Boolean(patch.isCurrent) : existing.isCurrent;

          if (nextCurrent && !existing.isCurrent) {
            await client.query('UPDATE academic_years SET is_current = FALSE WHERE is_current = TRUE AND id <> $1', [
              cleanId,
            ]);
          }

          const updated = await client.query(
            'UPDATE academic_years SET name = $1, is_current = $2 WHERE id = $3 RETURNING id, name, is_current',
            [nextName, nextCurrent, cleanId]
          );
          return mapAcademicYearRow(updated.rows[0]);
        },
        patch.isCurrent === true
      );
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async setCurrentAcademicYear(id: string, tx?: DbContext): Promise<AcademicYearRecord> {
    const cleanId = assertNonEmptyString(id, 'Academic year id');
    try {
      return await this.runInTx(
        tx,
        async (client) => {
          const target = await client.query(
            'SELECT id, name, is_current FROM academic_years WHERE id = $1 FOR UPDATE',
            [cleanId]
          );
          if (target.rows.length === 0) {
            throw new AppDatabaseError({
              code: 'NOT_FOUND',
              httpStatus: 404,
              message: `Academic year "${cleanId}" not found.`,
            });
          }

          await client.query('UPDATE academic_years SET is_current = FALSE WHERE is_current = TRUE AND id <> $1', [
            cleanId,
          ]);
          const res = await client.query(
            'UPDATE academic_years SET is_current = TRUE WHERE id = $1 RETURNING id, name, is_current',
            [cleanId]
          );
          return mapAcademicYearRow(res.rows[0]);
        },
        true
      );
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  // ---------------------------------------------------------------------------
  // Classes
  // ---------------------------------------------------------------------------

  public async listClasses(includeArchived = false, tx?: DbContext): Promise<ClassRecord[]> {
    try {
      const sql = includeArchived
        ? 'SELECT id, name, level, archived FROM classes ORDER BY level DESC, name ASC, id ASC'
        : 'SELECT id, name, level, archived FROM classes WHERE archived = FALSE ORDER BY level DESC, name ASC, id ASC';
      const res = await this.query(tx,sql);
      return res.rows.map(mapClassRow);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async getClassById(id: string, tx?: DbContext): Promise<ClassRecord | null> {
    const cleanId = assertNonEmptyString(id, 'Class id');
    try {
      const res = await this.query(tx,
        'SELECT id, name, level, archived FROM classes WHERE id = $1',
        [cleanId]
      );
      return res.rows[0] ? mapClassRow(res.rows[0]) : null;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async createClass(
    input: Omit<ClassRecord, 'archived'> & { archived?: boolean },
    tx?: DbContext
  ): Promise<ClassRecord> {
    const id = assertNonEmptyString(input?.id, 'Class id');
    const name = assertNonEmptyString(input?.name, 'Class name');
    const level = Number(input?.level);
    if (!Number.isInteger(level) || level < 1 || level > 12) {
      throw new AppDatabaseError({
        code: 'VALIDATION_ERROR',
        httpStatus: 400,
        message: 'Class level must be an integer between 1 and 12.',
      });
    }
    const archived = Boolean(input?.archived);

    try {
      const res = await this.query(tx,
        'INSERT INTO classes (id, name, level, archived) VALUES ($1, $2, $3, $4) RETURNING id, name, level, archived',
        [id, name, level, archived]
      );
      return mapClassRow(res.rows[0]);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async updateClass(
    id: string,
    patch: Partial<Omit<ClassRecord, 'id'>>,
    tx?: DbContext
  ): Promise<ClassRecord | null> {
    const cleanId = assertNonEmptyString(id, 'Class id');
    if (patch.name !== undefined) assertNonEmptyString(patch.name, 'Class name');
    if (patch.level !== undefined) {
      const lvl = Number(patch.level);
      if (!Number.isInteger(lvl) || lvl < 1 || lvl > 12) {
        throw new AppDatabaseError({
          code: 'VALIDATION_ERROR',
          httpStatus: 400,
          message: 'Class level must be an integer between 1 and 12.',
        });
      }
    }

    try {
      return await this.runInTx(tx, async (client) => {
        const curRes = await client.query(
          'SELECT id, name, level, archived FROM classes WHERE id = $1 FOR UPDATE',
          [cleanId]
        );
        if (curRes.rows.length === 0) return null;
        const cur = mapClassRow(curRes.rows[0]);

        const nextName = patch.name !== undefined ? patch.name.trim() : cur.name;
        const nextLevel = patch.level !== undefined ? Number(patch.level) : cur.level;
        const nextArchived = patch.archived !== undefined ? Boolean(patch.archived) : cur.archived;

        const upd = await client.query(
          'UPDATE classes SET name = $1, level = $2, archived = $3 WHERE id = $4 RETURNING id, name, level, archived',
          [nextName, nextLevel, nextArchived, cleanId]
        );
        return mapClassRow(upd.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async deleteClass(id: string, tx?: DbContext): Promise<boolean> {
    const cleanId = assertNonEmptyString(id, 'Class id');
    try {
      const res = await this.query(tx,'DELETE FROM classes WHERE id = $1', [cleanId]);
      return (res.rowCount ?? 0) > 0;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  // ---------------------------------------------------------------------------
  // Divisions
  // ---------------------------------------------------------------------------

  public async listDivisions(classId?: string, includeArchived = false, tx?: DbContext): Promise<DivisionRecord[]> {
    try {
      const clauses: string[] = [];
      const params: any[] = [];
      if (classId !== undefined && classId.trim() !== '') {
        params.push(classId.trim());
        clauses.push(`class_id = $${params.length}`);
      }
      if (!includeArchived) {
        clauses.push('archived = FALSE');
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const res = await this.query(tx,
        `SELECT id, class_id, name, room_number, archived FROM divisions ${where} ORDER BY class_id ASC, name ASC, id ASC`,
        params
      );
      return res.rows.map(mapDivisionRow);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async getDivisionById(id: string, tx?: DbContext): Promise<DivisionRecord | null> {
    const cleanId = assertNonEmptyString(id, 'Division id');
    try {
      const res = await this.query(tx,
        'SELECT id, class_id, name, room_number, archived FROM divisions WHERE id = $1',
        [cleanId]
      );
      return res.rows[0] ? mapDivisionRow(res.rows[0]) : null;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async createDivision(
    input: Omit<DivisionRecord, 'archived'> & { archived?: boolean },
    tx?: DbContext
  ): Promise<DivisionRecord> {
    const id = assertNonEmptyString(input?.id, 'Division id');
    const classId = assertNonEmptyString(input?.classId, 'Class id');
    const name = assertNonEmptyString(input?.name, 'Division name');
    const roomNumber = input?.roomNumber !== undefined && input.roomNumber !== null ? String(input.roomNumber).trim() : null;
    const archived = Boolean(input?.archived);

    try {
      const res = await this.query(tx,
        'INSERT INTO divisions (id, class_id, name, room_number, archived) VALUES ($1, $2, $3, $4, $5) RETURNING id, class_id, name, room_number, archived',
        [id, classId, name, roomNumber, archived]
      );
      return mapDivisionRow(res.rows[0]);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async updateDivision(
    id: string,
    patch: Partial<Omit<DivisionRecord, 'id'>>,
    tx?: DbContext
  ): Promise<DivisionRecord | null> {
    const cleanId = assertNonEmptyString(id, 'Division id');
    if (patch.classId !== undefined) assertNonEmptyString(patch.classId, 'Class id');
    if (patch.name !== undefined) assertNonEmptyString(patch.name, 'Division name');

    try {
      return await this.runInTx(tx, async (client) => {
        const curRes = await client.query(
          'SELECT id, class_id, name, room_number, archived FROM divisions WHERE id = $1 FOR UPDATE',
          [cleanId]
        );
        if (curRes.rows.length === 0) return null;
        const cur = mapDivisionRow(curRes.rows[0]);

        const nextClassId = patch.classId !== undefined ? patch.classId.trim() : cur.classId;
        const nextName = patch.name !== undefined ? patch.name.trim() : cur.name;
        const nextRoom =
          patch.roomNumber !== undefined
            ? (patch.roomNumber === null ? null : String(patch.roomNumber).trim())
            : (cur.roomNumber ?? null);
        const nextArchived = patch.archived !== undefined ? Boolean(patch.archived) : cur.archived;

        const upd = await client.query(
          'UPDATE divisions SET class_id = $1, name = $2, room_number = $3, archived = $4 WHERE id = $5 RETURNING id, class_id, name, room_number, archived',
          [nextClassId, nextName, nextRoom, nextArchived, cleanId]
        );
        return mapDivisionRow(upd.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async deleteDivision(id: string, tx?: DbContext): Promise<boolean> {
    const cleanId = assertNonEmptyString(id, 'Division id');
    try {
      const res = await this.query(tx,'DELETE FROM divisions WHERE id = $1', [cleanId]);
      return (res.rowCount ?? 0) > 0;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  // ---------------------------------------------------------------------------
  // Subjects
  // ---------------------------------------------------------------------------

  public async listSubjects(tx?: DbContext): Promise<SubjectRecord[]> {
    try {
      const res = await this.query(tx,'SELECT id, name, code, icon FROM subjects ORDER BY name ASC, id ASC');
      return res.rows.map(mapSubjectRow);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async getSubjectById(id: string, tx?: DbContext): Promise<SubjectRecord | null> {
    const cleanId = assertNonEmptyString(id, 'Subject id');
    try {
      const res = await this.query(tx,'SELECT id, name, code, icon FROM subjects WHERE id = $1', [cleanId]);
      return res.rows[0] ? mapSubjectRow(res.rows[0]) : null;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async createSubject(input: SubjectRecord, tx?: DbContext): Promise<SubjectRecord> {
    const id = assertNonEmptyString(input?.id, 'Subject id');
    const name = assertNonEmptyString(input?.name, 'Subject name');
    const code = input?.code !== undefined && input.code !== null ? String(input.code).trim() : null;
    const icon = input?.icon !== undefined && input.icon !== null ? String(input.icon).trim() : null;

    try {
      const res = await this.query(tx,
        'INSERT INTO subjects (id, name, code, icon) VALUES ($1, $2, $3, $4) RETURNING id, name, code, icon',
        [id, name, code, icon]
      );
      return mapSubjectRow(res.rows[0]);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async updateSubject(
    id: string,
    patch: Partial<Omit<SubjectRecord, 'id'>>,
    tx?: DbContext
  ): Promise<SubjectRecord | null> {
    const cleanId = assertNonEmptyString(id, 'Subject id');
    if (patch.name !== undefined) assertNonEmptyString(patch.name, 'Subject name');

    try {
      return await this.runInTx(tx, async (client) => {
        const curRes = await client.query('SELECT id, name, code, icon FROM subjects WHERE id = $1 FOR UPDATE', [
          cleanId,
        ]);
        if (curRes.rows.length === 0) return null;
        const cur = mapSubjectRow(curRes.rows[0]);

        const nextName = patch.name !== undefined ? patch.name.trim() : cur.name;
        const nextCode =
          patch.code !== undefined ? (patch.code === null ? null : String(patch.code).trim()) : (cur.code ?? null);
        const nextIcon =
          patch.icon !== undefined ? (patch.icon === null ? null : String(patch.icon).trim()) : (cur.icon ?? null);

        const upd = await client.query(
          'UPDATE subjects SET name = $1, code = $2, icon = $3 WHERE id = $4 RETURNING id, name, code, icon',
          [nextName, nextCode, nextIcon, cleanId]
        );
        return mapSubjectRow(upd.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async deleteSubject(id: string, tx?: DbContext): Promise<boolean> {
    const cleanId = assertNonEmptyString(id, 'Subject id');
    try {
      const res = await this.query(tx,'DELETE FROM subjects WHERE id = $1', [cleanId]);
      return (res.rowCount ?? 0) > 0;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  // ---------------------------------------------------------------------------
  // Class-Subject Offerings
  // ---------------------------------------------------------------------------

  public async listClassSubjects(
    classId?: string,
    tx?: DbContext
  ): Promise<Array<{ classId: string; subjectId: string }>> {
    try {
      const hasClass = classId !== undefined && classId.trim() !== '';
      const res = hasClass
        ? await this.query(tx,
            'SELECT class_id, subject_id FROM class_subjects WHERE class_id = $1 ORDER BY class_id ASC, subject_id ASC',
            [classId.trim()]
          )
        : await this.query(tx,
            'SELECT class_id, subject_id FROM class_subjects ORDER BY class_id ASC, subject_id ASC'
          );
      return res.rows.map((r: any) => ({ classId: String(r.class_id), subjectId: String(r.subject_id) }));
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async addClassSubject(
    classId: string,
    subjectId: string,
    tx?: DbContext
  ): Promise<{ classId: string; subjectId: string }> {
    const cleanClassId = assertNonEmptyString(classId, 'Class id');
    const cleanSubjectId = assertNonEmptyString(subjectId, 'Subject id');
    try {
      const res = await this.query(tx,
        'INSERT INTO class_subjects (class_id, subject_id) VALUES ($1, $2) RETURNING class_id, subject_id',
        [cleanClassId, cleanSubjectId]
      );
      return { classId: String(res.rows[0].class_id), subjectId: String(res.rows[0].subject_id) };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async removeClassSubject(classId: string, subjectId: string, tx?: DbContext): Promise<boolean> {
    const cleanClassId = assertNonEmptyString(classId, 'Class id');
    const cleanSubjectId = assertNonEmptyString(subjectId, 'Subject id');
    try {
      const res = await this.query(tx,
        'DELETE FROM class_subjects WHERE class_id = $1 AND subject_id = $2',
        [cleanClassId, cleanSubjectId]
      );
      return (res.rowCount ?? 0) > 0;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async replaceClassSubjects(
    classId: string,
    subjectIds: string[],
    tx?: DbContext
  ): Promise<Array<{ classId: string; subjectId: string }>> {
    const cleanClassId = assertNonEmptyString(classId, 'Class id');
    const uniqueSubjectIds = [...new Set((subjectIds || []).map((s) => assertNonEmptyString(s, 'Subject id')))];

    try {
      return await this.runInTx(tx, async (client) => {
        const clsRes = await client.query('SELECT id FROM classes WHERE id = $1 FOR UPDATE', [cleanClassId]);
        if (clsRes.rows.length === 0) {
          throw new AppDatabaseError({
            code: 'NOT_FOUND',
            httpStatus: 404,
            message: `Class "${cleanClassId}" not found.`,
          });
        }

        await client.query('DELETE FROM class_subjects WHERE class_id = $1', [cleanClassId]);
        for (const subId of uniqueSubjectIds) {
          await client.query('INSERT INTO class_subjects (class_id, subject_id) VALUES ($1, $2)', [
            cleanClassId,
            subId,
          ]);
        }
        return uniqueSubjectIds.sort().map((subjectId) => ({ classId: cleanClassId, subjectId }));
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  // ---------------------------------------------------------------------------
  // Academic Configuration (Singleton)
  // ---------------------------------------------------------------------------

  public async getAcademicConfig(tx?: DbContext): Promise<Record<string, unknown>> {
    try {
      const res = await this.query(tx,
        "SELECT test_badges, overall_badges, standing_tiers FROM academic_config WHERE id = 'default'"
      );
      if (res.rows.length === 0) {
        return { testBadges: [], overallBadges: [], standingTiers: [] };
      }
      const row = res.rows[0];
      return {
        testBadges: Array.isArray(row.test_badges) ? row.test_badges : [],
        overallBadges: Array.isArray(row.overall_badges) ? row.overall_badges : [],
        standingTiers: Array.isArray(row.standing_tiers) ? row.standing_tiers : [],
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async updateAcademicConfig(config: Record<string, unknown>, tx?: DbContext): Promise<void> {
    const testBadges = Array.isArray(config?.testBadges) ? config.testBadges : [];
    const overallBadges = Array.isArray(config?.overallBadges) ? config.overallBadges : [];
    const standingTiers = Array.isArray(config?.standingTiers) ? config.standingTiers : [];

    try {
      await this.query(tx,
        `INSERT INTO academic_config (id, test_badges, overall_badges, standing_tiers, updated_at)
         VALUES ('default', $1::jsonb, $2::jsonb, $3::jsonb, NOW())
         ON CONFLICT (id) DO UPDATE
           SET test_badges = EXCLUDED.test_badges,
               overall_badges = EXCLUDED.overall_badges,
               standing_tiers = EXCLUDED.standing_tiers,
               updated_at = NOW()`,
        [JSON.stringify(testBadges), JSON.stringify(overallBadges), JSON.stringify(standingTiers)]
      );
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
}
