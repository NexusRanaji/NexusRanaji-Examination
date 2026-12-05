import pg from 'pg';
import { AppDatabaseError, mapPostgresError } from './errors.ts';
import { PoolLike } from './pool.ts';
import {
  AttemptScopeActor,
  AuditRepo,
  DbContext,
  DeletedCredentialAuditInput,
  LoginAuditRecord,
  PaginatedResult,
  PaginationParams,
  UserRole,
} from './repositories.ts';

function normalizePagination(pagination?: PaginationParams): { page: number; limit: number; offset: number } {
  const page = Math.max(1, Math.floor(Number(pagination?.page ?? 1) || 1));
  const limit = Math.min(200, Math.max(1, Math.floor(Number(pagination?.limit ?? 50) || 50)));
  return { page, limit, offset: (page - 1) * limit };
}

function toIso(val: unknown): string {
  return val instanceof Date ? val.toISOString() : String(val);
}

function sanitizeAuditPayload(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  const clone: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
  delete clone.password;
  delete clone.passwordHash;
  delete clone.password_hash;
  delete clone.token;
  delete clone.jwt;
  return clone;
}

export class PostgresAuditRepository implements AuditRepo {
  constructor(private readonly pool: PoolLike) {}

  private query<R extends pg.QueryResultRow = any>(
    tx: DbContext | undefined,
    sql: string,
    params?: any[]
  ): Promise<pg.QueryResult<R>> {
    return tx ? tx.query<R>(sql, params) : this.pool.query<R>(sql, params);
  }

  private assertAuditReadAccess(actor?: AttemptScopeActor, scopedStudentId?: string): void {
    if (!actor) return;
    if (actor.role === 'superadmin') return;
    if (actor.role === 'student' && scopedStudentId && actor.id === scopedStudentId) return;
    throw new AppDatabaseError({
      code: 'FORBIDDEN_ACCESS',
      httpStatus: 403,
      message: 'Not authorized to access institutional audit records.',
    });
  }

  public async listLoginAudits(
    filters: { userId?: string; status?: 'Success' | 'Failed' } = {},
    pagination?: PaginationParams,
    actor?: AttemptScopeActor,
    tx?: DbContext
  ): Promise<PaginatedResult<LoginAuditRecord>> {
    this.assertAuditReadAccess(actor);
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
        items: listRes.rows.map((r: any) => ({
          id: String(r.id),
          occurredAt: toIso(r.occurred_at),
          userId: r.user_id ?? null,
          userName: r.user_name ?? null,
          role: String(r.role),
          identifier: String(r.identifier),
          ipAddress: r.ip_address ?? null,
          userAgent: r.user_agent ?? null,
          status: r.status as 'Success' | 'Failed',
          failureReason: r.failure_reason ?? null,
        })),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async listCheatingAudits(
    filters: { examId?: string; studentId?: string; includeSuperseded?: boolean } = {},
    pagination?: PaginationParams,
    actor?: AttemptScopeActor,
    tx?: DbContext
  ): Promise<PaginatedResult<Record<string, unknown>>> {
    this.assertAuditReadAccess(actor, filters.studentId);
    const { page, limit, offset } = normalizePagination(pagination);
    const clauses: string[] = [];
    const params: any[] = [];

    if (!filters.includeSuperseded) {
      clauses.push('superseded = FALSE');
    }
    if (filters.examId) {
      params.push(filters.examId.trim());
      clauses.push(`exam_id = $${params.length}`);
    }
    if (filters.studentId) {
      params.push(filters.studentId.trim());
      clauses.push(`student_id = $${params.length}`);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM cheating_audits ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);

      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT id, occurred_at, student_id, student_name, student_roll_no, exam_id, exam_title,
                violation_count, action_taken, details, superseded, superseded_at, superseded_reason, exam_deleted
         FROM cheating_audits ${where}
         ORDER BY occurred_at DESC, id ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map((r: any) => ({
          id: String(r.id),
          occurredAt: toIso(r.occurred_at),
          studentId: r.student_id ?? null,
          studentName: r.student_name ?? null,
          studentRollNo: r.student_roll_no ?? null,
          examId: r.exam_id ?? null,
          examTitle: r.exam_title ?? null,
          violationCount: Number(r.violation_count ?? 0),
          actionTaken: String(r.action_taken),
          details: r.details ?? null,
          superseded: Boolean(r.superseded),
          supersededAt: r.superseded_at ? toIso(r.superseded_at) : null,
          supersededReason: r.superseded_reason ?? null,
          examDeleted: Boolean(r.exam_deleted),
        })),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async listSubmissionAudits(
    filters: { examId?: string; studentId?: string } = {},
    pagination?: PaginationParams,
    actor?: AttemptScopeActor,
    tx?: DbContext
  ): Promise<PaginatedResult<Record<string, unknown>>> {
    this.assertAuditReadAccess(actor);
    const { page, limit, offset } = normalizePagination(pagination);
    const clauses: string[] = [];
    const params: any[] = [];

    if (filters.examId) {
      params.push(filters.examId.trim());
      clauses.push(`exam_id = $${params.length}`);
    }
    if (filters.studentId) {
      params.push(filters.studentId.trim());
      clauses.push(`student_id = $${params.length}`);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM submission_audits ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);

      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT audit_id, submission_id, exam_id, student_id, snapshot_payload, archived_reason, archived_at, archived_by
         FROM submission_audits ${where}
         ORDER BY archived_at DESC, audit_id ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map((r: any) => ({
          auditId: Number(r.audit_id),
          submissionId: String(r.submission_id),
          examId: r.exam_id ?? null,
          studentId: r.student_id ?? null,
          snapshotPayload: sanitizeAuditPayload(r.snapshot_payload),
          archivedReason: String(r.archived_reason),
          archivedAt: toIso(r.archived_at),
          archivedBy: r.archived_by ?? null,
        })),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async listDeletedCredentialAudits(
    filters: { deletedBy?: string; role?: UserRole } = {},
    pagination?: PaginationParams,
    actor?: AttemptScopeActor,
    tx?: DbContext
  ): Promise<PaginatedResult<DeletedCredentialAuditInput & { deletedAt: string }>> {
    this.assertAuditReadAccess(actor);
    const { page, limit, offset } = normalizePagination(pagination);
    const clauses: string[] = [];
    const params: any[] = [];

    if (filters.deletedBy) {
      params.push(filters.deletedBy.trim());
      clauses.push(`deleted_by = $${params.length}`);
    }
    if (filters.role) {
      params.push(filters.role);
      clauses.push(`role = $${params.length}`);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    try {
      const countRes = await this.query(
        tx,
        `SELECT COUNT(*)::int AS total FROM deleted_credential_audits ${where}`,
        params
      );
      const total = Number(countRes.rows[0]?.total ?? 0);

      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT id, deleted_at, deleted_user_id, deleted_user_name, role, identifier, deleted_by, reason
         FROM deleted_credential_audits ${where}
         ORDER BY deleted_at DESC, id ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map((r: any) => ({
          id: String(r.id),
          deletedAt: toIso(r.deleted_at),
          deletedUserName: String(r.deleted_user_name),
          role: r.role as UserRole,
          identifier: String(r.identifier),
          deletedBy: String(r.deleted_by),
          reason: r.reason ?? null,
        })),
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
