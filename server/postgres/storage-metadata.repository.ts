import pg from 'pg';
import { AppDatabaseError, mapPostgresError } from './errors.ts';
import { PoolLike } from './pool.ts';
import {
  AttemptScopeActor,
  DbContext,
  PaginatedResult,
  PaginationParams,
  StorageMetadataRepo,
  UploadedFileMetadataRecord,
} from './repositories.ts';
import { withTransaction } from './transaction.ts';

const FILE_META_COLUMNS = `filename, uploaded_by, uploader_role, is_private, created_at`;

function validateSafeFilename(filename: unknown): string {
  const s = typeof filename === 'string' ? filename.trim() : '';
  if (!s || s.includes('/') || s.includes('\\') || s.includes('..') || s.includes('\0')) {
    throw new AppDatabaseError({
      code: 'VALIDATION_ERROR',
      httpStatus: 400,
      message: 'Invalid storage filename.',
    });
  }
  return s;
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
  const limit = Math.min(200, Math.max(1, Math.floor(Number(pagination?.limit ?? 50) || 50)));
  return { page, limit, offset: (page - 1) * limit };
}

function mapFileMetaRow(row: any): UploadedFileMetadataRecord {
  return {
    filename: String(row.filename),
    uploadedBy: row.uploaded_by ?? null,
    uploaderRole: String(row.uploader_role),
    isPrivate: Boolean(row.is_private),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

function isPrivateFile(meta: Pick<UploadedFileMetadataRecord, 'filename' | 'isPrivate'>): boolean {
  return meta.isPrivate || meta.filename.startsWith('private_') || meta.filename.startsWith('private-');
}

export class PostgresStorageMetadataRepository implements StorageMetadataRepo {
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

  public async findByFilename(
    filename: string,
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<UploadedFileMetadataRecord | null> {
    const cleanName = validateSafeFilename(filename);
    try {
      const res = await this.query(
        tx,
        `SELECT ${FILE_META_COLUMNS} FROM uploaded_files WHERE filename = $1`,
        [cleanName]
      );
      if (res.rows.length === 0) return null;
      const meta = mapFileMetaRow(res.rows[0]);
      if (isPrivateFile(meta) && actor && actor.role !== 'superadmin' && meta.uploadedBy !== actor.id) {
        throw new AppDatabaseError({
          code: 'FORBIDDEN_ACCESS',
          httpStatus: 403,
          message: 'Access denied: you are not authorized to access this private file metadata.',
        });
      }
      return meta;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async listFileMetadata(
    filters: { uploadedBy?: string; isPrivate?: boolean } = {},
    pagination?: PaginationParams,
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<PaginatedResult<UploadedFileMetadataRecord>> {
    const { page, limit, offset } = normalizePagination(pagination);
    const clauses: string[] = [];
    const params: any[] = [];

    if (actor && actor.role !== 'superadmin') {
      params.push(actor.id);
      clauses.push(`(is_private = FALSE OR uploaded_by = $${params.length})`);
    }
    if (filters.uploadedBy) {
      params.push(filters.uploadedBy.trim());
      clauses.push(`uploaded_by = $${params.length}`);
    }
    if (typeof filters.isPrivate === 'boolean') {
      params.push(filters.isPrivate);
      clauses.push(`is_private = $${params.length}`);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM uploaded_files ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);

      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT ${FILE_META_COLUMNS}
         FROM uploaded_files ${where}
         ORDER BY created_at DESC, filename ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map(mapFileMetaRow),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async upsertFileMetadata(
    meta: UploadedFileMetadataRecord,
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<UploadedFileMetadataRecord> {
    const filename = validateSafeFilename(meta?.filename);
    const uploaderRole = assertNonEmpty(meta?.uploaderRole, 'Uploader role');

    if (actor && actor.role !== 'superadmin') {
      if (meta.uploadedBy && meta.uploadedBy !== actor.id) {
        throw new AppDatabaseError({
          code: 'FORBIDDEN_OWNERSHIP',
          httpStatus: 403,
          message: 'Cannot claim another user ownership for uploaded file metadata.',
        });
      }
    }
    const effectiveOwner = actor && actor.role !== 'superadmin' ? actor.id : (meta.uploadedBy ?? null);

    try {
      return await this.runInTx(tx, async (client) => {
        const existingRes = await client.query(
          `SELECT ${FILE_META_COLUMNS} FROM uploaded_files WHERE filename = $1 FOR UPDATE`,
          [filename]
        );
        if (existingRes.rows.length > 0 && actor && actor.role !== 'superadmin') {
          const existing = mapFileMetaRow(existingRes.rows[0]);
          if (existing.uploadedBy !== actor.id) {
            throw new AppDatabaseError({
              code: 'FORBIDDEN_OWNERSHIP',
              httpStatus: 403,
              message: 'Cannot overwrite another user file metadata.',
            });
          }
        }

        const res = await client.query(
          `INSERT INTO uploaded_files (filename, uploaded_by, uploader_role, is_private, created_at)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (filename) DO UPDATE
           SET uploaded_by = EXCLUDED.uploaded_by,
               uploader_role = EXCLUDED.uploader_role,
               is_private = EXCLUDED.is_private
           RETURNING ${FILE_META_COLUMNS}`,
          [
            filename,
            effectiveOwner,
            uploaderRole,
            Boolean(meta.isPrivate),
            meta.createdAt || new Date().toISOString(),
          ]
        );
        return mapFileMetaRow(res.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  /**
   * Deletes metadata row only; physical file lifecycle is handled separately.
   */
  public async deleteFileMetadata(
    filename: string,
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<boolean> {
    const cleanName = validateSafeFilename(filename);
    if (actor && actor.role !== 'superadmin' && actor.role !== 'teacher') {
      throw new AppDatabaseError({
        code: 'FORBIDDEN_ACCESS',
        httpStatus: 403,
        message: 'Only teachers or superadmin may delete storage metadata.',
      });
    }

    try {
      return await this.runInTx(tx, async (client) => {
        if (actor && actor.role !== 'superadmin') {
          const curRes = await client.query(
            `SELECT ${FILE_META_COLUMNS} FROM uploaded_files WHERE filename = $1 FOR UPDATE`,
            [cleanName]
          );
          if (curRes.rows.length === 0) return false;
          const cur = mapFileMetaRow(curRes.rows[0]);
          if (cur.uploadedBy !== actor.id) {
            throw new AppDatabaseError({
              code: 'FORBIDDEN_OWNERSHIP',
              httpStatus: 403,
              message: 'Unauthorized: you can only delete metadata for files you uploaded.',
            });
          }
        }

        const delRes = await client.query('DELETE FROM uploaded_files WHERE filename = $1', [cleanName]);
        return (delRes.rowCount ?? 0) > 0;
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
}
