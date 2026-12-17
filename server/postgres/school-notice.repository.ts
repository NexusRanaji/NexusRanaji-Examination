import pg from 'pg';
import { AppDatabaseError, mapPostgresError } from './errors.ts';
import { PoolLike } from './pool.ts';
import {
  AttemptScopeActor,
  DbContext,
  PaginatedResult,
  PaginationParams,
  SchoolNoticeRecord,
} from './repositories.ts';
import { withTransaction } from './transaction.ts';

const NOTICE_COLUMNS = `
  id, title, content, category, target_audience,
  COALESCE(status, 'approved') AS status,
  COALESCE(priority, 'normal') AS priority,
  COALESCE(is_pinned, FALSE) AS is_pinned,
  class_id, division_id, subject_id, expires_at,
  attachment_name, attachment_url, reviewed_by, review_note,
  author_id, author_name, author_role, created_at, updated_at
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

function mapNoticeRow(row: any): SchoolNoticeRecord {
  return {
    id: String(row.id),
    title: String(row.title),
    content: String(row.content),
    category: String(row.category),
    targetAudience: String(row.target_audience ?? 'All'),
    status: (row.status || 'approved') as SchoolNoticeRecord['status'],
    priority: (row.priority || 'normal') as SchoolNoticeRecord['priority'],
    isPinned: Boolean(row.is_pinned),
    classId: row.class_id ?? null,
    divisionId: row.division_id ?? null,
    subjectId: row.subject_id ?? null,
    expiresAt: row.expires_at instanceof Date ? row.expires_at.toISOString() : (row.expires_at ?? null),
    attachmentName: row.attachment_name ?? null,
    attachmentUrl: row.attachment_url ?? null,
    reviewedBy: row.reviewed_by ?? null,
    reviewNote: row.review_note ?? null,
    authorId: row.author_id ?? null,
    authorName: String(row.author_name),
    authorRole: String(row.author_role),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : (row.updated_at ?? null),
  };
}

export function isNoticeVisibleToActor(
  actor: AttemptScopeActor | undefined,
  notice: Pick<SchoolNoticeRecord, 'targetAudience' | 'authorId'>
): boolean {
  if (!actor) return true;
  if (actor.role === 'superadmin') return true;
  const rawAud = String(notice.targetAudience || 'All').trim().toLowerCase();
  if (!rawAud || rawAud === 'all') return true;
  if (actor.role === 'teacher') {
    if (notice.authorId && notice.authorId === actor.id) return true;
    return rawAud.includes('faculty') || rawAud.includes('teacher') || rawAud.includes('staff');
  }
  if (actor.role === 'student') {
    return rawAud.includes('student');
  }
  if (actor.role === 'parent') {
    return rawAud.includes('parent');
  }
  return false;
}

export class PostgresSchoolNoticeRepository {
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

  public async findById(
    noticeId: string,
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<SchoolNoticeRecord | null> {
    const cleanId = assertNonEmpty(noticeId, 'Notice id');
    try {
      const res = await this.query(tx, `SELECT ${NOTICE_COLUMNS} FROM school_notices WHERE id = $1`, [cleanId]);
      if (res.rows.length === 0) return null;
      const notice = mapNoticeRow(res.rows[0]);
      if (!isNoticeVisibleToActor(actor, notice)) {
        throw new AppDatabaseError({
          code: 'FORBIDDEN_ACCESS',
          httpStatus: 403,
          message: 'Access denied: notice is not visible to your role.',
        });
      }
      return notice;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async listNotices(
    audience?: string,
    tx?: DbContext,
    actor?: AttemptScopeActor,
    pagination?: PaginationParams
  ): Promise<PaginatedResult<SchoolNoticeRecord>> {
    const { page, limit, offset } = normalizePagination(pagination);
    const clauses: string[] = [];
    const params: any[] = [];

    if (actor && actor.role !== 'superadmin') {
      if (actor.role === 'teacher') {
        params.push(actor.id);
        clauses.push(
          `(LOWER(target_audience) = 'all' OR author_id = $${params.length} OR LOWER(target_audience) LIKE '%faculty%' OR LOWER(target_audience) LIKE '%teacher%' OR LOWER(target_audience) LIKE '%staff%')`
        );
      } else if (actor.role === 'student') {
        clauses.push(`(LOWER(target_audience) = 'all' OR LOWER(target_audience) LIKE '%student%')`);
      } else if (actor.role === 'parent') {
        clauses.push(`(LOWER(target_audience) = 'all' OR LOWER(target_audience) LIKE '%parent%')`);
      }
    }

    if (audience && audience.trim()) {
      params.push(`%${audience.trim().toLowerCase()}%`);
      clauses.push(`(LOWER(target_audience) = 'all' OR LOWER(target_audience) LIKE $${params.length})`);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM school_notices ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);

      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT ${NOTICE_COLUMNS}
         FROM school_notices ${where}
         ORDER BY created_at DESC, id ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map(mapNoticeRow),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async createNotice(
    notice: SchoolNoticeRecord,
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<SchoolNoticeRecord> {
    if (actor && actor.role !== 'teacher' && actor.role !== 'superadmin') {
      throw new AppDatabaseError({
        code: 'FORBIDDEN_ACCESS',
        httpStatus: 403,
        message: 'Only teachers and superadmin may publish notices.',
      });
    }
    if (actor?.role === 'teacher' && notice.authorId && notice.authorId !== actor.id) {
      throw new AppDatabaseError({
        code: 'FORBIDDEN_OWNERSHIP',
        httpStatus: 403,
        message: 'Cannot publish a notice under another author identifier.',
      });
    }

    const id = assertNonEmpty(notice.id, 'Notice id');
    const title = assertNonEmpty(notice.title, 'Notice title');
    const content = assertNonEmpty(notice.content, 'Notice content');
    const category = assertNonEmpty(notice.category || 'General Announcement', 'Notice category');
    const targetAudience = assertNonEmpty(notice.targetAudience || 'All', 'Target audience');
    const authorName = assertNonEmpty(notice.authorName, 'Author name');
    const authorRole = assertNonEmpty(notice.authorRole, 'Author role');
    const authorId = actor?.role === 'teacher' ? actor.id : (notice.authorId ?? null);

    try {
      const res = await this.query(
        tx,
        `INSERT INTO school_notices (
           id, title, content, category, target_audience,
           status, priority, is_pinned, class_id, division_id, subject_id,
           expires_at, attachment_name, attachment_url, reviewed_by, review_note,
           author_id, author_name, author_role, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
         RETURNING ${NOTICE_COLUMNS}`,
        [
          id,
          title,
          content,
          category,
          targetAudience,
          notice.status || 'approved',
          notice.priority || 'normal',
          Boolean(notice.isPinned),
          notice.classId ?? null,
          notice.divisionId ?? null,
          notice.subjectId ?? null,
          notice.expiresAt ?? null,
          notice.attachmentName ?? null,
          notice.attachmentUrl ?? null,
          notice.reviewedBy ?? null,
          notice.reviewNote ?? null,
          authorId,
          authorName,
          authorRole,
          notice.createdAt || new Date().toISOString(),
          notice.updatedAt ?? null,
        ]
      );
      return mapNoticeRow(res.rows[0]);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async updateNotice(
    noticeId: string,
    patch: Partial<SchoolNoticeRecord>,
    tx?: DbContext
  ): Promise<SchoolNoticeRecord | null> {
    const cleanId = assertNonEmpty(noticeId, 'Notice id');
    const sets: string[] = [];
    const params: any[] = [];
    const add = (col: string, val: any) => {
      params.push(val);
      sets.push(`${col} = $${params.length}`);
    };
    if (patch.title !== undefined) add('title', String(patch.title).trim());
    if (patch.content !== undefined) add('content', String(patch.content).trim());
    if (patch.category !== undefined) add('category', String(patch.category).trim());
    if (patch.targetAudience !== undefined) add('target_audience', String(patch.targetAudience).trim());
    if (patch.status !== undefined) add('status', patch.status);
    if (patch.priority !== undefined) add('priority', patch.priority);
    if (patch.isPinned !== undefined) add('is_pinned', Boolean(patch.isPinned));
    if (patch.classId !== undefined) add('class_id', patch.classId ?? null);
    if (patch.divisionId !== undefined) add('division_id', patch.divisionId ?? null);
    if (patch.subjectId !== undefined) add('subject_id', patch.subjectId ?? null);
    if (patch.expiresAt !== undefined) add('expires_at', patch.expiresAt ?? null);
    if (patch.attachmentName !== undefined) add('attachment_name', patch.attachmentName ?? null);
    if (patch.attachmentUrl !== undefined) add('attachment_url', patch.attachmentUrl ?? null);
    if (patch.reviewedBy !== undefined) add('reviewed_by', patch.reviewedBy ?? null);
    if (patch.reviewNote !== undefined) add('review_note', patch.reviewNote ?? null);
    add('updated_at', patch.updatedAt || new Date().toISOString());
    params.push(cleanId);
    try {
      const res = await this.query(
        tx,
        `UPDATE school_notices SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING ${NOTICE_COLUMNS}`,
        params
      );
      return res.rows.length > 0 ? mapNoticeRow(res.rows[0]) : null;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async deleteNotice(
    noticeId: string,
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<boolean> {
    const cleanId = assertNonEmpty(noticeId, 'Notice id');
    if (actor && actor.role !== 'teacher' && actor.role !== 'superadmin') {
      throw new AppDatabaseError({
        code: 'FORBIDDEN_ACCESS',
        httpStatus: 403,
        message: 'Only teachers and superadmin may delete notices.',
      });
    }

    try {
      return await this.runInTx(tx, async (client) => {
        if (actor?.role === 'teacher') {
          const curRes = await client.query(
            `SELECT ${NOTICE_COLUMNS} FROM school_notices WHERE id = $1 FOR UPDATE`,
            [cleanId]
          );
          if (curRes.rows.length === 0) return false;
          const cur = mapNoticeRow(curRes.rows[0]);
          if (cur.authorId !== actor.id) {
            throw new AppDatabaseError({
              code: 'FORBIDDEN_OWNERSHIP',
              httpStatus: 403,
              message: 'Unauthorized: teachers can only delete notices they authored.',
            });
          }
        }

        const delRes = await client.query('DELETE FROM school_notices WHERE id = $1', [cleanId]);
        return (delRes.rowCount ?? 0) > 0;
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
}
