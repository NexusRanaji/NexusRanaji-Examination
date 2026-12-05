import pg from 'pg';
import { AppDatabaseError, mapPostgresError } from './errors.ts';
import { PoolLike } from './pool.ts';
import {
  AttemptScopeActor,
  DbContext,
  PaginatedResult,
  PaginationParams,
  QuestionScopeActor,
  StudyMaterialRecord,
} from './repositories.ts';
import { withTransaction } from './transaction.ts';

const MATERIAL_COLUMNS = `
  id, title, description, subject_id, class_id, division_id,
  teacher_id, type, url, file_name, file_size, created_at
`;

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
  const limit = Math.min(200, Math.max(1, Math.floor(Number(pagination?.limit ?? 50) || 50)));
  return { page, limit, offset: (page - 1) * limit };
}

function mapMaterialRow(row: any): StudyMaterialRecord {
  return {
    id: String(row.id),
    title: String(row.title),
    description: row.description ?? null,
    subjectId: String(row.subject_id),
    classId: String(row.class_id),
    divisionId: row.division_id ?? null,
    teacherId: row.teacher_id ?? null,
    type: row.type as 'file' | 'link',
    url: String(row.url),
    fileName: row.file_name ?? null,
    fileSize: row.file_size ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export class PostgresStudyMaterialRepository {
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

  private async verifyTeacherClassAccess(
    client: pg.PoolClient,
    teacherId: string,
    classId: string,
    subjectId?: string
  ): Promise<void> {
    const params: any[] = [teacherId, classId];
    let subjClause = '';
    if (subjectId) {
      params.push(subjectId);
      subjClause = 'AND subject_id = $3';
    }
    const res = await client.query(
      `SELECT 1 FROM teacher_assignments WHERE teacher_id = $1 AND class_id = $2 ${subjClause} LIMIT 1`,
      params
    );
    if (res.rows.length === 0) {
      throw new AppDatabaseError({
        code: 'FORBIDDEN_SCOPE',
        httpStatus: 403,
        message: `Teacher "${teacherId}" is not assigned to class "${classId}".`,
      });
    }
  }

  public async findById(materialId: string, tx?: DbContext): Promise<StudyMaterialRecord | null> {
    const cleanId = assertNonEmpty(materialId, 'Material id');
    try {
      const res = await this.query(tx, `SELECT ${MATERIAL_COLUMNS} FROM study_materials WHERE id = $1`, [cleanId]);
      return res.rows[0] ? mapMaterialRow(res.rows[0]) : null;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async listStudyMaterials(
    filters: { classId?: string; subjectId?: string; divisionId?: string; teacherId?: string } = {},
    tx?: DbContext,
    actor?: AttemptScopeActor,
    pagination?: PaginationParams
  ): Promise<PaginatedResult<StudyMaterialRecord>> {
    const { page, limit, offset } = normalizePagination(pagination);
    const clauses: string[] = [];
    const params: any[] = [];

    if (actor?.role === 'teacher') {
      params.push(actor.id);
      clauses.push(
        `EXISTS (SELECT 1 FROM teacher_assignments ta WHERE ta.teacher_id = $${params.length} AND ta.class_id = study_materials.class_id)`
      );
    }

    if (filters.classId) {
      params.push(filters.classId.trim());
      clauses.push(`class_id = $${params.length}`);
    }
    if (filters.subjectId) {
      params.push(filters.subjectId.trim());
      clauses.push(`subject_id = $${params.length}`);
    }
    if (filters.divisionId) {
      const div = filters.divisionId.trim();
      if (div.toLowerCase() === 'all') {
        clauses.push('division_id IS NULL');
      } else {
        params.push(div);
        clauses.push(`(division_id IS NULL OR division_id = $${params.length})`);
      }
    }
    if (filters.teacherId) {
      params.push(filters.teacherId.trim());
      clauses.push(`teacher_id = $${params.length}`);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM study_materials ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);

      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT ${MATERIAL_COLUMNS}
         FROM study_materials ${where}
         ORDER BY created_at DESC, id ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map(mapMaterialRow),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async createStudyMaterial(
    material: StudyMaterialRecord,
    tx?: DbContext,
    actor?: QuestionScopeActor
  ): Promise<StudyMaterialRecord> {
    const id = assertNonEmpty(material.id, 'Material id');
    const title = assertNonEmpty(material.title, 'Material title');
    const subjectId = assertNonEmpty(material.subjectId, 'Subject id');
    const classId = assertNonEmpty(material.classId, 'Class id');
    const url = assertNonEmpty(material.url, 'Material URL');
    if (material.type !== 'file' && material.type !== 'link') {
      throw new AppDatabaseError({
        code: 'VALIDATION_ERROR',
        httpStatus: 400,
        message: 'Study material type must be "file" or "link".',
      });
    }
    if (url.startsWith('data:')) {
      throw new AppDatabaseError({
        code: 'VALIDATION_ERROR',
        httpStatus: 400,
        message: 'Inline binary data URIs are not permitted; store file references only.',
      });
    }

    if (actor?.role === 'teacher' && material.teacherId && material.teacherId !== actor.id) {
      throw new AppDatabaseError({
        code: 'FORBIDDEN_OWNERSHIP',
        httpStatus: 403,
        message: 'Cannot create study material under another teacher identifier.',
      });
    }

    const divisionId =
      material.divisionId && material.divisionId.trim() !== '' && material.divisionId.trim().toLowerCase() !== 'all'
        ? material.divisionId.trim()
        : null;
    const effectiveTeacherId = actor?.role === 'teacher' ? actor.id : (material.teacherId ?? null);

    try {
      return await this.runInTx(tx, async (client) => {
        const clsRes = await client.query('SELECT id, archived FROM classes WHERE id = $1', [classId]);
        if (clsRes.rows.length === 0 || clsRes.rows[0].archived) {
          throw new AppDatabaseError({ code: 'INVALID_REFERENCE', httpStatus: 400, message: `Invalid class "${classId}".` });
        }
        const subjRes = await client.query('SELECT id FROM subjects WHERE id = $1', [subjectId]);
        if (subjRes.rows.length === 0) {
          throw new AppDatabaseError({ code: 'INVALID_REFERENCE', httpStatus: 400, message: `Invalid subject "${subjectId}".` });
        }
        if (divisionId) {
          const divRes = await client.query('SELECT id, class_id, archived FROM divisions WHERE id = $1', [divisionId]);
          if (divRes.rows.length === 0 || divRes.rows[0].archived || divRes.rows[0].class_id !== classId) {
            throw new AppDatabaseError({
              code: 'INVALID_REFERENCE',
              httpStatus: 400,
              message: `Invalid division "${divisionId}" for class "${classId}".`,
            });
          }
        }
        if (actor?.role === 'teacher') {
          await this.verifyTeacherClassAccess(client, actor.id, classId, subjectId);
        }

        const res = await client.query(
          `INSERT INTO study_materials (
             id, title, description, subject_id, class_id, division_id,
             teacher_id, type, url, file_name, file_size, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           RETURNING ${MATERIAL_COLUMNS}`,
          [
            id,
            title,
            material.description ?? null,
            subjectId,
            classId,
            divisionId,
            effectiveTeacherId,
            material.type,
            url,
            material.fileName ?? null,
            material.fileSize ?? null,
            material.createdAt || new Date().toISOString(),
          ]
        );
        return mapMaterialRow(res.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async deleteStudyMaterial(
    materialId: string,
    tx?: DbContext,
    actor?: QuestionScopeActor
  ): Promise<boolean> {
    const cleanId = assertNonEmpty(materialId, 'Material id');
    try {
      return await this.runInTx(tx, async (client) => {
        if (actor?.role === 'teacher') {
          const curRes = await client.query(
            `SELECT ${MATERIAL_COLUMNS} FROM study_materials WHERE id = $1 FOR UPDATE`,
            [cleanId]
          );
          if (curRes.rows.length === 0) return false;
          const cur = mapMaterialRow(curRes.rows[0]);
          if (cur.teacherId !== actor.id) {
            throw new AppDatabaseError({
              code: 'FORBIDDEN_OWNERSHIP',
              httpStatus: 403,
              message: 'You can only delete your own study materials.',
            });
          }
          await this.verifyTeacherClassAccess(client, actor.id, cur.classId);
        }

        const delRes = await client.query('DELETE FROM study_materials WHERE id = $1', [cleanId]);
        return (delRes.rowCount ?? 0) > 0;
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
}
