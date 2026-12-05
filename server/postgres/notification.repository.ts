import pg from 'pg';
import { AppDatabaseError, mapPostgresError } from './errors.ts';
import { PoolLike } from './pool.ts';
import {
  DbContext,
  NotificationRecord,
  NotificationRepo,
  PaginatedResult,
  PaginationParams,
  UserRole,
} from './repositories.ts';
import { withTransaction } from './transaction.ts';

const NOTIFICATION_COLUMNS = `
  n.id, n.title, n.message, n.category, n.target_role, n.target_user_id,
  n.link_tab, n.link_id, n.metadata, n.event_key, n.legacy_read_all, n.created_at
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

function mapNotificationRow(row: any): NotificationRecord {
  return {
    id: String(row.id),
    title: String(row.title),
    message: String(row.message),
    category: String(row.category ?? 'announcement'),
    targetRole: String(row.target_role ?? 'all'),
    targetUserId: row.target_user_id ?? null,
    linkTab: String(row.link_tab ?? 'exams'),
    linkId: row.link_id ?? null,
    metadata: row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata) ? row.metadata : {},
    eventKey: row.event_key ?? null,
    legacyReadAll: Boolean(row.legacy_read_all),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export function isNotificationVisibleToActor(
  actor: { userId: string; role: UserRole; linkedChildIds: string[] },
  n: Pick<NotificationRecord, 'targetRole' | 'targetUserId'>
): boolean {
  const targetUid = typeof n.targetUserId === 'string' ? n.targetUserId.trim() : '';
  const childSet = new Set(actor.linkedChildIds ?? []);
  if (targetUid) {
    if (n.targetRole === 'parent') {
      return actor.role === 'parent' && (targetUid === actor.userId || childSet.has(targetUid));
    }
    if (actor.role === 'parent' && n.targetRole === 'student' && childSet.has(targetUid)) {
      return true;
    }
    if (n.targetRole && n.targetRole !== 'all' && n.targetRole !== actor.role) {
      return false;
    }
    return targetUid === actor.userId;
  }
  if (!n.targetRole || n.targetRole === 'all') return true;
  if (n.targetRole === actor.role) return true;
  if (actor.role === 'parent' && n.targetRole === 'student') return true;
  return false;
}

export class PostgresNotificationRepository implements NotificationRepo {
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

  public async listVisibleForUser(
    params: { userId: string; role: UserRole; linkedChildIds: string[]; unreadOnly?: boolean },
    pagination?: PaginationParams,
    tx?: DbContext
  ): Promise<PaginatedResult<NotificationRecord & { read: boolean }>> {
    const userId = assertNonEmpty(params.userId, 'User id');
    const role = params.role;
    const childIds = Array.isArray(params.linkedChildIds) ? params.linkedChildIds : [];
    const { page, limit, offset } = normalizePagination(pagination);

    const visibilityWhere = `
      (
        (n.target_user_id IS NOT NULL AND (
          ($2 = 'parent' AND n.target_role = 'parent' AND (n.target_user_id = $1 OR n.target_user_id = ANY($3::text[])))
          OR ($2 = 'parent' AND n.target_role = 'student' AND n.target_user_id = ANY($3::text[]))
          OR ((n.target_role = 'all' OR n.target_role = $2) AND n.target_user_id = $1)
        ))
        OR
        (n.target_user_id IS NULL AND (
          n.target_role = 'all' OR n.target_role = $2 OR ($2 = 'parent' AND n.target_role = 'student')
        ))
      )
    `;
    const readExpr = `(n.legacy_read_all OR nr.user_id IS NOT NULL)`;
    const unreadClause = params.unreadOnly ? `AND NOT ${readExpr}` : '';

    try {
      const countRes = await this.query(
        tx,
        `SELECT COUNT(*)::int AS total
         FROM notifications n
         LEFT JOIN notification_reads nr ON nr.notification_id = n.id AND nr.user_id = $1
         WHERE ${visibilityWhere} ${unreadClause}`,
        [userId, role, childIds]
      );
      const total = Number(countRes.rows[0]?.total ?? 0);

      const listRes = await this.query(
        tx,
        `SELECT ${NOTIFICATION_COLUMNS}, ${readExpr} AS is_read
         FROM notifications n
         LEFT JOIN notification_reads nr ON nr.notification_id = n.id AND nr.user_id = $1
         WHERE ${visibilityWhere} ${unreadClause}
         ORDER BY n.created_at DESC, n.id ASC
         LIMIT $4 OFFSET $5`,
        [userId, role, childIds, limit, offset]
      );

      return {
        items: listRes.rows.map((r: any) => ({
          ...mapNotificationRow(r),
          read: Boolean(r.is_read),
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

  public async findById(
    notificationId: string,
    tx?: DbContext,
    visibility?: { userId: string; role: UserRole; linkedChildIds: string[] }
  ): Promise<NotificationRecord | null> {
    const cleanId = assertNonEmpty(notificationId, 'Notification id');
    try {
      const res = await this.query(
        tx,
        `SELECT ${NOTIFICATION_COLUMNS} FROM notifications n WHERE n.id = $1`,
        [cleanId]
      );
      if (res.rows.length === 0) return null;
      const notif = mapNotificationRow(res.rows[0]);
      if (visibility && !isNotificationVisibleToActor(visibility, notif)) {
        throw new AppDatabaseError({
          code: 'FORBIDDEN_ACCESS',
          httpStatus: 403,
          message: 'Access denied: notification is not visible to this user.',
        });
      }
      return notif;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async createIfNotExists(notification: NotificationRecord, tx?: DbContext): Promise<boolean> {
    const id = assertNonEmpty(notification.id, 'Notification id');
    const title = assertNonEmpty(notification.title, 'Notification title');
    const message = assertNonEmpty(notification.message, 'Notification message');
    const targetRole = assertNonEmpty(notification.targetRole || 'all', 'Target role');
    const eventKey = notification.eventKey ? String(notification.eventKey).trim() : null;

    try {
      const res = await this.query(
        tx,
        `INSERT INTO notifications (
           id, title, message, category, target_role, target_user_id,
           link_tab, link_id, metadata, event_key, legacy_read_all, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12)
         ON CONFLICT (event_key, target_role, COALESCE(target_user_id, ''))
         WHERE event_key IS NOT NULL
         DO NOTHING
         RETURNING id`,
        [
          id,
          title,
          message,
          notification.category || 'announcement',
          targetRole,
          notification.targetUserId ?? null,
          notification.linkTab || 'exams',
          notification.linkId ?? null,
          JSON.stringify(notification.metadata ?? {}),
          eventKey,
          Boolean(notification.legacyReadAll),
          notification.createdAt || new Date().toISOString(),
        ]
      );
      return res.rows.length > 0;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async markReadForUser(
    notificationId: string,
    userId: string,
    tx?: DbContext,
    visibility?: { role: UserRole; linkedChildIds: string[] }
  ): Promise<void> {
    const cleanNotifId = assertNonEmpty(notificationId, 'Notification id');
    const cleanUserId = assertNonEmpty(userId, 'User id');

    try {
      await this.runInTx(tx, async (client) => {
        const res = await client.query(
          `SELECT ${NOTIFICATION_COLUMNS} FROM notifications n WHERE n.id = $1`,
          [cleanNotifId]
        );
        if (res.rows.length === 0) {
          throw new AppDatabaseError({
            code: 'NOT_FOUND',
            httpStatus: 404,
            message: `Notification "${cleanNotifId}" not found.`,
          });
        }
        const notif = mapNotificationRow(res.rows[0]);
        if (
          visibility &&
          !isNotificationVisibleToActor(
            { userId: cleanUserId, role: visibility.role, linkedChildIds: visibility.linkedChildIds },
            notif
          )
        ) {
          throw new AppDatabaseError({
            code: 'FORBIDDEN_ACCESS',
            httpStatus: 403,
            message: 'Access denied: cannot mark another user notification as read.',
          });
        }

        await client.query(
          `INSERT INTO notification_reads (notification_id, user_id)
           VALUES ($1, $2)
           ON CONFLICT (notification_id, user_id) DO NOTHING`,
          [cleanNotifId, cleanUserId]
        );
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async markAllReadForUser(userId: string, visibleIds: string[], tx?: DbContext): Promise<void> {
    const cleanUserId = assertNonEmpty(userId, 'User id');
    const uniqueIds = [...new Set((visibleIds || []).map((id) => String(id).trim()).filter(Boolean))];
    if (uniqueIds.length === 0) return;

    try {
      await this.runInTx(tx, async (client) => {
        for (const nId of uniqueIds) {
          await client.query(
            `INSERT INTO notification_reads (notification_id, user_id)
             VALUES ($1, $2)
             ON CONFLICT (notification_id, user_id) DO NOTHING`,
            [nId, cleanUserId]
          );
        }
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
}
