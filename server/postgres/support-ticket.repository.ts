import pg from 'pg';
import { AppDatabaseError, mapPostgresError } from './errors.ts';
import { PoolLike } from './pool.ts';
import {
  AttemptScopeActor,
  DbContext,
  PaginatedResult,
  PaginationParams,
  SupportTicketRecord,
} from './repositories.ts';
import { withTransaction } from './transaction.ts';

const TICKET_COLUMNS = `
  id, parent_id, student_id, recipient_id, subject, category,
  message, status, priority, created_at, updated_at
`;

const REPLY_COLUMNS = `
  id, ticket_id, sender_id, sender_name, sender_role, message, created_at
`;

const VALID_TICKET_STATUSES: Array<SupportTicketRecord['status']> = ['Open', 'In Progress', 'Resolved'];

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

function toIso(val: unknown): string {
  return val instanceof Date ? val.toISOString() : String(val);
}

function mapTicketRow(row: any): SupportTicketRecord {
  return {
    id: String(row.id),
    parentId: String(row.parent_id),
    studentId: String(row.student_id),
    recipientId: row.recipient_id ?? null,
    subject: String(row.subject),
    category: String(row.category),
    message: String(row.message),
    status: row.status as SupportTicketRecord['status'],
    priority: String(row.priority ?? 'medium'),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export class PostgresSupportTicketRepository {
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

  private enforceTicketAccess(actor: AttemptScopeActor | undefined, ticket: SupportTicketRecord): void {
    if (!actor) return;
    if (actor.role === 'superadmin') return;
    if (actor.role === 'parent' && ticket.parentId === actor.id) return;
    if (actor.role === 'teacher' && ticket.recipientId === actor.id) return;
    throw new AppDatabaseError({
      code: 'FORBIDDEN_ACCESS',
      httpStatus: 403,
      message: 'Not authorized to access or modify this support ticket.',
    });
  }

  public async findById(
    ticketId: string,
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<SupportTicketRecord | null> {
    const cleanId = assertNonEmpty(ticketId, 'Ticket id');
    try {
      const res = await this.query(tx, `SELECT ${TICKET_COLUMNS} FROM support_tickets WHERE id = $1`, [cleanId]);
      if (res.rows.length === 0) return null;
      const ticket = mapTicketRow(res.rows[0]);
      this.enforceTicketAccess(actor, ticket);
      return ticket;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async listSupportTickets(
    filters: { parentId?: string; recipientId?: string; status?: SupportTicketRecord['status'] } = {},
    tx?: DbContext,
    actor?: AttemptScopeActor,
    pagination?: PaginationParams
  ): Promise<PaginatedResult<SupportTicketRecord>> {
    const { page, limit, offset } = normalizePagination(pagination);
    const clauses: string[] = [];
    const params: any[] = [];

    if (actor) {
      if (actor.role === 'student') {
        throw new AppDatabaseError({
          code: 'FORBIDDEN_ACCESS',
          httpStatus: 403,
          message: 'Students are not authorized to view support tickets.',
        });
      }
      if (actor.role === 'parent') {
        params.push(actor.id);
        clauses.push(`parent_id = $${params.length}`);
      } else if (actor.role === 'teacher') {
        params.push(actor.id);
        clauses.push(`recipient_id = $${params.length}`);
      }
    }

    if (filters.parentId && actor?.role !== 'parent') {
      params.push(filters.parentId.trim());
      clauses.push(`parent_id = $${params.length}`);
    }
    if (filters.recipientId && actor?.role !== 'teacher') {
      params.push(filters.recipientId.trim());
      clauses.push(`recipient_id = $${params.length}`);
    }
    if (filters.status) {
      if (!VALID_TICKET_STATUSES.includes(filters.status)) {
        throw new AppDatabaseError({
          code: 'VALIDATION_ERROR',
          httpStatus: 400,
          message: 'Invalid ticket status.',
        });
      }
      params.push(filters.status);
      clauses.push(`status = $${params.length}`);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM support_tickets ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);

      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT ${TICKET_COLUMNS}
         FROM support_tickets ${where}
         ORDER BY created_at DESC, id ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map(mapTicketRow),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async createSupportTicket(
    ticket: SupportTicketRecord,
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<SupportTicketRecord> {
    const id = assertNonEmpty(ticket.id, 'Ticket id');
    const parentId = actor?.role === 'parent' ? actor.id : assertNonEmpty(ticket.parentId, 'Parent id');
    const studentId = assertNonEmpty(ticket.studentId, 'Student id');
    const recipientId = assertNonEmpty(ticket.recipientId, 'Recipient teacher id');
    const subject = assertNonEmpty(ticket.subject, 'Ticket subject');
    const message = assertNonEmpty(ticket.message, 'Ticket message');

    if (actor?.role === 'parent' && ticket.parentId && ticket.parentId !== actor.id) {
      throw new AppDatabaseError({
        code: 'FORBIDDEN_OWNERSHIP',
        httpStatus: 403,
        message: 'Cannot open a ticket under another parent identifier.',
      });
    }

    try {
      return await this.runInTx(tx, async (client) => {
        const pcRes = await client.query(
          'SELECT 1 FROM parent_children WHERE parent_id = $1 AND student_id = $2 LIMIT 1',
          [parentId, studentId]
        );
        if (pcRes.rows.length === 0) {
          throw new AppDatabaseError({
            code: 'FORBIDDEN_SCOPE',
            httpStatus: 403,
            message: 'Parent may only open tickets for linked children.',
          });
        }

        const recRes = await client.query('SELECT id, role FROM users WHERE id = $1', [recipientId]);
        if (recRes.rows.length === 0 || recRes.rows[0].role !== 'teacher') {
          throw new AppDatabaseError({
            code: 'INVALID_REFERENCE',
            httpStatus: 400,
            message: 'Ticket recipient must be a valid teacher.',
          });
        }

        const dupRes = await client.query(
          `SELECT id FROM support_tickets
           WHERE parent_id = $1 AND student_id = $2
             AND LOWER(TRIM(subject)) = LOWER($3)
             AND LOWER(TRIM(message)) = LOWER($4)
             AND status = 'Open'
           LIMIT 1`,
          [parentId, studentId, subject, message]
        );
        if (dupRes.rows.length > 0) {
          throw new AppDatabaseError({
            code: 'DUPLICATE_OPEN_TICKET',
            httpStatus: 409,
            message: 'An identical open support ticket already exists.',
          });
        }

        const res = await client.query(
          `INSERT INTO support_tickets (
             id, parent_id, student_id, recipient_id, subject, category,
             message, status, priority, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'Open', $8, $9, $10)
           RETURNING ${TICKET_COLUMNS}`,
          [
            id,
            parentId,
            studentId,
            recipientId,
            subject,
            ticket.category || 'Subject Academic Query',
            message,
            ticket.priority || 'medium',
            ticket.createdAt || new Date().toISOString(),
            ticket.updatedAt || ticket.createdAt || new Date().toISOString(),
          ]
        );
        return mapTicketRow(res.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async addTicketReply(
    ticketId: string,
    reply: Record<string, unknown>,
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<void> {
    const cleanTicketId = assertNonEmpty(ticketId, 'Ticket id');
    const replyId = assertNonEmpty(reply?.id, 'Reply id');
    const senderName = assertNonEmpty(reply?.senderName, 'Sender name');
    const senderRole = assertNonEmpty(reply?.senderRole, 'Sender role');
    const message = assertNonEmpty(reply?.message, 'Reply message');

    try {
      await this.runInTx(tx, async (client) => {
        const tRes = await client.query(
          `SELECT ${TICKET_COLUMNS} FROM support_tickets WHERE id = $1 FOR UPDATE`,
          [cleanTicketId]
        );
        if (tRes.rows.length === 0) {
          throw new AppDatabaseError({ code: 'NOT_FOUND', httpStatus: 404, message: `Ticket "${cleanTicketId}" not found.` });
        }
        const ticket = mapTicketRow(tRes.rows[0]);
        this.enforceTicketAccess(actor, ticket);

        await client.query(
          `INSERT INTO ticket_replies (id, ticket_id, sender_id, sender_name, sender_role, message, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            replyId,
            cleanTicketId,
            actor?.id ?? (reply.senderId as string | null) ?? null,
            senderName,
            senderRole,
            message,
            reply.createdAt || new Date().toISOString(),
          ]
        );

        const nextStatus =
          (senderRole === 'teacher' || senderRole === 'superadmin') && ticket.status === 'Open'
            ? 'In Progress'
            : ticket.status;

        await client.query(
          `UPDATE support_tickets SET status = $1, updated_at = NOW() WHERE id = $2`,
          [nextStatus, cleanTicketId]
        );
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async listTicketReplies(
    ticketId: string,
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<Array<Record<string, unknown>>> {
    const cleanTicketId = assertNonEmpty(ticketId, 'Ticket id');
    try {
      const ticket = await this.findById(cleanTicketId, tx, actor);
      if (!ticket) {
        throw new AppDatabaseError({ code: 'NOT_FOUND', httpStatus: 404, message: `Ticket "${cleanTicketId}" not found.` });
      }
      const res = await this.query(
        tx,
        `SELECT ${REPLY_COLUMNS} FROM ticket_replies WHERE ticket_id = $1 ORDER BY created_at ASC, id ASC`,
        [cleanTicketId]
      );
      return res.rows.map((r: any) => ({
        id: String(r.id),
        ticketId: String(r.ticket_id),
        senderId: r.sender_id ?? null,
        senderName: String(r.sender_name),
        senderRole: String(r.sender_role),
        message: String(r.message),
        createdAt: toIso(r.created_at),
      }));
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async updateTicketStatus(
    ticketId: string,
    status: SupportTicketRecord['status'],
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<SupportTicketRecord | null> {
    const cleanId = assertNonEmpty(ticketId, 'Ticket id');
    if (!VALID_TICKET_STATUSES.includes(status)) {
      throw new AppDatabaseError({
        code: 'VALIDATION_ERROR',
        httpStatus: 400,
        message: 'Invalid ticket status. Must be Open, In Progress, or Resolved.',
      });
    }

    try {
      return await this.runInTx(tx, async (client) => {
        const curRes = await client.query(
          `SELECT ${TICKET_COLUMNS} FROM support_tickets WHERE id = $1 FOR UPDATE`,
          [cleanId]
        );
        if (curRes.rows.length === 0) return null;
        const ticket = mapTicketRow(curRes.rows[0]);
        if (actor && actor.role !== 'superadmin') {
          if (actor.role !== 'teacher' || ticket.recipientId !== actor.id) {
            throw new AppDatabaseError({
              code: 'FORBIDDEN_ACCESS',
              httpStatus: 403,
              message: 'Only the assigned teacher or superadmin can update ticket status.',
            });
          }
        }

        const updRes = await client.query(
          `UPDATE support_tickets SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING ${TICKET_COLUMNS}`,
          [status, cleanId]
        );
        return mapTicketRow(updRes.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async deleteSupportTicket(
    ticketId: string,
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<boolean> {
    const cleanId = assertNonEmpty(ticketId, 'Ticket id');
    try {
      return await this.runInTx(tx, async (client) => {
        const curRes = await client.query(
          `SELECT ${TICKET_COLUMNS} FROM support_tickets WHERE id = $1 FOR UPDATE`,
          [cleanId]
        );
        if (curRes.rows.length === 0) return false;
        const ticket = mapTicketRow(curRes.rows[0]);
        if (actor && actor.role !== 'superadmin') {
          if (actor.role !== 'parent' || ticket.parentId !== actor.id) {
            throw new AppDatabaseError({
              code: 'FORBIDDEN_ACCESS',
              httpStatus: 403,
              message: 'Not authorized to delete this support ticket.',
            });
          }
        }
        const delRes = await client.query(`DELETE FROM support_tickets WHERE id = $1`, [cleanId]);
        return (delRes.rowCount ?? 0) > 0;
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
}
