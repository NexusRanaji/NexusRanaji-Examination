import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  PostgresNotificationRepository,
  PostgresStudyMaterialRepository,
  PostgresSupportTicketRepository,
  PostgresAuditRepository,
  PoolLike,
  AppDatabaseError,
} from '../server/postgres/index.ts';

interface MockDbState {
  users: Array<{ id: string; role: string }>;
  classes: Array<{ id: string; archived: boolean }>;
  divisions: Array<{ id: string; class_id: string; archived: boolean }>;
  subjects: Array<{ id: string }>;
  teacherAssignments: Array<{ teacher_id: string; class_id: string; subject_id: string }>;
  parentChildren: Array<{ parent_id: string; student_id: string }>;
  notifications: Array<any>;
  notificationReads: Array<{ notification_id: string; user_id: string }>;
  studyMaterials: Array<any>;
  supportTickets: Array<any>;
  ticketReplies: Array<any>;
  loginAudits: Array<any>;
  cheatingAudits: Array<any>;
  submissionAudits: Array<any>;
  deletedCredentialAudits: Array<any>;
}

function createStatefulMockPool(initial?: Partial<MockDbState>) {
  const committed: MockDbState = {
    users: initial?.users ?? [
      { id: 'stu-1', role: 'student' },
      { id: 'stu-2', role: 'student' },
      { id: 'par-1', role: 'parent' },
      { id: 'par-2', role: 'parent' },
      { id: 'tch-1', role: 'teacher' },
      { id: 'tch-2', role: 'teacher' },
      { id: 'adm-1', role: 'superadmin' },
    ],
    classes: initial?.classes ?? [{ id: 'cls-10', archived: false }],
    divisions: initial?.divisions ?? [{ id: 'div-10a', class_id: 'cls-10', archived: false }],
    subjects: initial?.subjects ?? [{ id: 'sub-math' }],
    teacherAssignments: initial?.teacherAssignments ?? [
      { teacher_id: 'tch-1', class_id: 'cls-10', subject_id: 'sub-math' },
    ],
    parentChildren: initial?.parentChildren ?? [{ parent_id: 'par-1', student_id: 'stu-1' }],
    notifications: initial?.notifications ?? [],
    notificationReads: initial?.notificationReads ?? [],
    studyMaterials: initial?.studyMaterials ?? [],
    supportTickets: initial?.supportTickets ?? [],
    ticketReplies: initial?.ticketReplies ?? [],
    loginAudits: initial?.loginAudits ?? [
      {
        id: 'la-1',
        occurred_at: '2026-06-01T10:00:00.000Z',
        user_id: 'stu-1',
        user_name: 'Student 1',
        role: 'student',
        identifier: 'stu1',
        ip_address: '127.0.0.1',
        user_agent: 'UA',
        status: 'Success',
        failure_reason: null,
      },
    ],
    cheatingAudits: initial?.cheatingAudits ?? [
      {
        id: 'cht-1',
        occurred_at: '2026-06-01T10:05:00.000Z',
        student_id: 'stu-1',
        student_name: 'Student 1',
        student_roll_no: '101',
        exam_id: 'exam-1',
        exam_title: 'Math',
        violation_count: 1,
        action_taken: 'Warning 1',
        details: 'Tab switch',
        superseded: false,
        superseded_at: null,
        superseded_reason: null,
        exam_deleted: false,
      },
    ],
    submissionAudits: initial?.submissionAudits ?? [
      {
        audit_id: 1,
        submission_id: 'sub-1',
        exam_id: 'exam-1',
        student_id: 'stu-1',
        snapshot_payload: { id: 'sub-1', score: 10, passwordHash: 'SHOULD_BE_STRIPPED' },
        archived_reason: 'rescheduled',
        archived_at: '2026-06-01T10:10:00.000Z',
        archived_by: 'adm-1',
      },
    ],
    deletedCredentialAudits: initial?.deletedCredentialAudits ?? [
      {
        id: 'del-1',
        deleted_at: '2026-06-01T10:15:00.000Z',
        deleted_user_id: 'old-1',
        deleted_user_name: 'Old User',
        role: 'student',
        identifier: 'old1',
        deleted_by: 'adm-1',
        reason: 'Graduated',
      },
    ],
  };

  const executedSql: Array<{ sql: string; params?: any[] }> = [];

  const filterVisibleNotifs = (state: MockDbState, userId: string, role: string, childIds: string[], unreadOnly: boolean) => {
    const childSet = new Set(childIds);
    return state.notifications
      .filter((n) => {
        if (n.target_user_id) {
          if (n.target_role === 'parent') {
            return role === 'parent' && (n.target_user_id === userId || childSet.has(n.target_user_id));
          }
          if (role === 'parent' && n.target_role === 'student' && childSet.has(n.target_user_id)) return true;
          if (n.target_role !== 'all' && n.target_role !== role) return false;
          return n.target_user_id === userId;
        }
        return n.target_role === 'all' || n.target_role === role || (role === 'parent' && n.target_role === 'student');
      })
      .map((n) => ({
        ...n,
        is_read: n.legacy_read_all || state.notificationReads.some((nr) => nr.notification_id === n.id && nr.user_id === userId),
      }))
      .filter((n) => !unreadOnly || !n.is_read);
  };

  const runSql = (state: MockDbState, rawSql: string, params: any[] = []): { rows: any[]; rowCount: number } => {
    const sql = rawSql.replace(/\s+/g, ' ').trim();
    executedSql.push({ sql, params });

    // Notifications
    if (sql.includes('FROM notifications n LEFT JOIN notification_reads nr')) {
      const [userId, role, childIds] = params;
      const unreadOnly = sql.includes('AND NOT');
      const visible = filterVisibleNotifs(state, userId, role, childIds, unreadOnly);
      if (sql.startsWith('SELECT COUNT(*)::int AS total')) {
        return { rows: [{ total: visible.length }], rowCount: 1 };
      }
      const limit = Number(params[3]);
      const offset = Number(params[4]);
      const paged = visible
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id))
        .slice(offset, offset + limit);
      return { rows: paged, rowCount: paged.length };
    }
    if (sql.startsWith('SELECT') && sql.includes('FROM notifications n WHERE n.id = $1')) {
      const row = state.notifications.find((n) => n.id === params[0]);
      return { rows: row ? [structuredClone(row)] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith('INSERT INTO notifications (')) {
      const [id, title, message, category, target_role, target_user_id, link_tab, link_id, metadataJson, event_key, legacy_read_all, created_at] = params;
      if (
        event_key &&
        state.notifications.some(
          (n) =>
            n.event_key === event_key &&
            n.target_role === target_role &&
            (n.target_user_id ?? '') === (target_user_id ?? '')
        )
      ) {
        return { rows: [], rowCount: 0 };
      }
      state.notifications.push({
        id,
        title,
        message,
        category,
        target_role,
        target_user_id,
        link_tab,
        link_id,
        metadata: JSON.parse(metadataJson),
        event_key,
        legacy_read_all: Boolean(legacy_read_all),
        created_at,
      });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO notification_reads (notification_id, user_id)')) {
      if (!state.notificationReads.some((nr) => nr.notification_id === params[0] && nr.user_id === params[1])) {
        state.notificationReads.push({ notification_id: params[0], user_id: params[1] });
      }
      return { rows: [], rowCount: 1 };
    }

    // Academic refs & assignments
    if (sql === 'SELECT id, archived FROM classes WHERE id = $1') {
      const r = state.classes.find((c) => c.id === params[0]);
      return { rows: r ? [r] : [], rowCount: r ? 1 : 0 };
    }
    if (sql === 'SELECT id FROM subjects WHERE id = $1') {
      const r = state.subjects.find((s) => s.id === params[0]);
      return { rows: r ? [r] : [], rowCount: r ? 1 : 0 };
    }
    if (sql === 'SELECT id, class_id, archived FROM divisions WHERE id = $1') {
      const r = state.divisions.find((d) => d.id === params[0]);
      return { rows: r ? [r] : [], rowCount: r ? 1 : 0 };
    }
    if (sql.startsWith('SELECT 1 FROM teacher_assignments WHERE teacher_id = $1 AND class_id = $2')) {
      const ok = state.teacherAssignments.some(
        (ta) => ta.teacher_id === params[0] && ta.class_id === params[1] && (!params[2] || ta.subject_id === params[2])
      );
      return { rows: ok ? [{ '?column?': 1 }] : [], rowCount: ok ? 1 : 0 };
    }
    if (sql === 'SELECT 1 FROM parent_children WHERE parent_id = $1 AND student_id = $2 LIMIT 1') {
      const ok = state.parentChildren.some((pc) => pc.parent_id === params[0] && pc.student_id === params[1]);
      return { rows: ok ? [{ '?column?': 1 }] : [], rowCount: ok ? 1 : 0 };
    }
    if (sql === 'SELECT id, role FROM users WHERE id = $1') {
      const u = state.users.find((x) => x.id === params[0]);
      return { rows: u ? [u] : [], rowCount: u ? 1 : 0 };
    }

    // Study materials
    if (sql.startsWith('SELECT COUNT(*)::int AS total FROM study_materials')) {
      return { rows: [{ total: state.studyMaterials.length }], rowCount: 1 };
    }
    if (sql.includes('FROM study_materials') && sql.includes('ORDER BY created_at DESC, id ASC LIMIT')) {
      const limit = Number(params[params.length - 2]);
      const offset = Number(params[params.length - 1]);
      const rows = [...state.studyMaterials].slice(offset, offset + limit).map((r) => structuredClone(r));
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('SELECT') && sql.includes('FROM study_materials WHERE id = $1')) {
      const r = state.studyMaterials.find((m) => m.id === params[0]);
      return { rows: r ? [structuredClone(r)] : [], rowCount: r ? 1 : 0 };
    }
    if (sql.startsWith('INSERT INTO study_materials (')) {
      const row = {
        id: params[0],
        title: params[1],
        description: params[2],
        subject_id: params[3],
        class_id: params[4],
        division_id: params[5],
        teacher_id: params[6],
        type: params[7],
        url: params[8],
        file_name: params[9],
        file_size: params[10],
        created_at: params[11],
      };
      state.studyMaterials.push(row);
      return { rows: [structuredClone(row)], rowCount: 1 };
    }
    if (sql === 'DELETE FROM study_materials WHERE id = $1') {
      const before = state.studyMaterials.length;
      state.studyMaterials = state.studyMaterials.filter((m) => m.id !== params[0]);
      return { rows: [], rowCount: before - state.studyMaterials.length };
    }

    // Support tickets & replies
    if (sql.startsWith('SELECT id FROM support_tickets WHERE parent_id = $1')) {
      const dup = state.supportTickets.find(
        (t) =>
          t.parent_id === params[0] &&
          t.student_id === params[1] &&
          t.subject.trim().toLowerCase() === params[2].toLowerCase() &&
          t.message.trim().toLowerCase() === params[3].toLowerCase() &&
          t.status === 'Open'
      );
      return { rows: dup ? [{ id: dup.id }] : [], rowCount: dup ? 1 : 0 };
    }
    if (sql.startsWith('SELECT COUNT(*)::int AS total FROM support_tickets')) {
      return { rows: [{ total: state.supportTickets.length }], rowCount: 1 };
    }
    if (sql.includes('FROM support_tickets') && sql.includes('ORDER BY created_at DESC, id ASC LIMIT')) {
      const limit = Number(params[params.length - 2]);
      const offset = Number(params[params.length - 1]);
      return { rows: state.supportTickets.slice(offset, offset + limit).map((r) => structuredClone(r)), rowCount: state.supportTickets.length };
    }
    if (sql.startsWith('SELECT') && sql.includes('FROM support_tickets WHERE id = $1')) {
      const r = state.supportTickets.find((t) => t.id === params[0]);
      return { rows: r ? [structuredClone(r)] : [], rowCount: r ? 1 : 0 };
    }
    if (sql.startsWith('INSERT INTO support_tickets (')) {
      const row = {
        id: params[0],
        parent_id: params[1],
        student_id: params[2],
        recipient_id: params[3],
        subject: params[4],
        category: params[5],
        message: params[6],
        status: 'Open',
        priority: params[7],
        created_at: params[8],
        updated_at: params[9],
      };
      state.supportTickets.push(row);
      return { rows: [structuredClone(row)], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO ticket_replies')) {
      state.ticketReplies.push({
        id: params[0],
        ticket_id: params[1],
        sender_id: params[2],
        sender_name: params[3],
        sender_role: params[4],
        message: params[5],
        created_at: params[6],
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE support_tickets SET status = $1, updated_at = NOW() WHERE id = $2')) {
      const t = state.supportTickets.find((x) => x.id === params[1]);
      if (!t) return { rows: [], rowCount: 0 };
      t.status = params[0];
      t.updated_at = new Date().toISOString();
      return { rows: [structuredClone(t)], rowCount: 1 };
    }
    if (sql.startsWith('SELECT') && sql.includes('FROM ticket_replies WHERE ticket_id = $1')) {
      const rows = state.ticketReplies
        .filter((r) => r.ticket_id === params[0])
        .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
      return { rows, rowCount: rows.length };
    }

    // Audits
    if (sql.startsWith('SELECT COUNT(*)::int AS total FROM login_audits')) {
      return { rows: [{ total: state.loginAudits.length }], rowCount: 1 };
    }
    if (sql.includes('FROM login_audits') && sql.includes('ORDER BY occurred_at DESC')) {
      return { rows: state.loginAudits, rowCount: state.loginAudits.length };
    }
    if (sql.startsWith('SELECT COUNT(*)::int AS total FROM cheating_audits')) {
      return { rows: [{ total: state.cheatingAudits.length }], rowCount: 1 };
    }
    if (sql.includes('FROM cheating_audits') && sql.includes('ORDER BY occurred_at DESC')) {
      return { rows: state.cheatingAudits, rowCount: state.cheatingAudits.length };
    }
    if (sql.startsWith('SELECT COUNT(*)::int AS total FROM submission_audits')) {
      return { rows: [{ total: state.submissionAudits.length }], rowCount: 1 };
    }
    if (sql.includes('FROM submission_audits') && sql.includes('ORDER BY archived_at DESC')) {
      return { rows: state.submissionAudits, rowCount: state.submissionAudits.length };
    }
    if (sql.startsWith('SELECT COUNT(*)::int AS total FROM deleted_credential_audits')) {
      return { rows: [{ total: state.deletedCredentialAudits.length }], rowCount: 1 };
    }
    if (sql.includes('FROM deleted_credential_audits') && sql.includes('ORDER BY deleted_at DESC')) {
      return { rows: state.deletedCredentialAudits, rowCount: state.deletedCredentialAudits.length };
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

describe('Phase 4A-4B-6: Remaining Repositories (isolated)', () => {
  test('Notifications: enforces recipient isolation, linked-parent visibility, deduplication, and read/read-all state', async () => {
    const { pool, executedSql } = createStatefulMockPool();
    const repo = new PostgresNotificationRepository(pool);

    const created = await repo.createIfNotExists({
      id: 'n-1',
      title: 'Exam Published',
      message: 'Math exam is live',
      category: 'exam',
      targetRole: 'student',
      targetUserId: 'stu-1',
      linkTab: 'exams',
      eventKey: 'exam_published:exam-1',
      metadata: { examId: 'exam-1' },
      legacyReadAll: false,
      createdAt: '2026-06-01T09:00:00.000Z',
    });
    assert.equal(created, true);

    // Deduplication on same eventKey + targetRole + targetUserId
    const dup = await repo.createIfNotExists({
      id: 'n-1-dup',
      title: 'Exam Published',
      message: 'Math exam is live',
      category: 'exam',
      targetRole: 'student',
      targetUserId: 'stu-1',
      linkTab: 'exams',
      eventKey: 'exam_published:exam-1',
      metadata: {},
      legacyReadAll: false,
      createdAt: '2026-06-01T09:01:00.000Z',
    });
    assert.equal(dup, false);

    // Linked parent can see stu-1 notification; stu-2 cannot
    const parList = await repo.listVisibleForUser({ userId: 'par-1', role: 'parent', linkedChildIds: ['stu-1'] });
    assert.equal(parList.total, 1);
    assert.equal(parList.items[0].read, false);

    const stu2List = await repo.listVisibleForUser({ userId: 'stu-2', role: 'student', linkedChildIds: [] });
    assert.equal(stu2List.total, 0);

    // Unauthorized markRead rejected
    await assert.rejects(
      () => repo.markReadForUser('n-1', 'stu-2', undefined, { role: 'student', linkedChildIds: [] }),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 403
    );

    await repo.markReadForUser('n-1', 'par-1', undefined, { role: 'parent', linkedChildIds: ['stu-1'] });
    const parUnread = await repo.listVisibleForUser({
      userId: 'par-1',
      role: 'parent',
      linkedChildIds: ['stu-1'],
      unreadOnly: true,
    });
    assert.equal(parUnread.total, 0);

    await repo.markAllReadForUser('stu-1', ['n-1']);
    const stu1List = await repo.listVisibleForUser({ userId: 'stu-1', role: 'student', linkedChildIds: [] });
    assert.equal(stu1List.items[0].read, true);
    assert.ok(executedSql.some((q) => q.sql.includes('INSERT INTO notifications') && q.sql.includes('$1')));
  });

  test('Study Materials: enforces teacher ownership, class/subject scope, and rejects inline binary data URIs', async () => {
    const { pool } = createStatefulMockPool();
    const repo = new PostgresStudyMaterialRepository(pool);

    // Inline data URI rejected
    await assert.rejects(
      () =>
        repo.createStudyMaterial({
          id: 'mat-bad',
          title: 'Bad',
          subjectId: 'sub-math',
          classId: 'cls-10',
          type: 'file',
          url: 'data:application/pdf;base64,AAAA',
          createdAt: '2026-06-01T00:00:00.000Z',
        }),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 400
    );

    const mat = await repo.createStudyMaterial(
      {
        id: 'mat-1',
        title: 'Algebra Notes',
        subjectId: 'sub-math',
        classId: 'cls-10',
        divisionId: 'div-10a',
        teacherId: 'tch-1',
        type: 'file',
        url: '/uploads/algebra.pdf',
        fileName: 'algebra.pdf',
        fileSize: '1.2 MB',
        createdAt: '2026-06-01T00:00:00.000Z',
      },
      undefined,
      { id: 'tch-1', role: 'teacher' }
    );
    assert.equal(mat.url, '/uploads/algebra.pdf');

    // Another teacher cannot delete tch-1's material
    await assert.rejects(
      () => repo.deleteStudyMaterial('mat-1', undefined, { id: 'tch-2', role: 'teacher' }),
      (err: unknown) => err instanceof AppDatabaseError && err.code === 'FORBIDDEN_OWNERSHIP'
    );

    const listed = await repo.listStudyMaterials({ classId: 'cls-10' });
    assert.equal(listed.total, 1);

    assert.equal(await repo.deleteStudyMaterial('mat-1', undefined, { id: 'tch-1', role: 'teacher' }), true);
  });

  test('Support Tickets: enforces linked-child scope, duplicate open check, chronological replies, and status transitions', async () => {
    const { pool } = createStatefulMockPool();
    const repo = new PostgresSupportTicketRepository(pool);

    // Unlinked parent cannot open ticket for stu-1
    await assert.rejects(
      () =>
        repo.createSupportTicket(
          {
            id: 'tkt-unlinked',
            parentId: 'par-2',
            studentId: 'stu-1',
            recipientId: 'tch-1',
            subject: 'Help',
            category: 'Query',
            message: 'Question',
            status: 'Open',
            priority: 'medium',
            createdAt: '2026-06-01T00:00:00.000Z',
            updatedAt: '2026-06-01T00:00:00.000Z',
          },
          undefined,
          { id: 'par-2', role: 'parent' }
        ),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 403
    );

    const ticket = await repo.createSupportTicket(
      {
        id: 'tkt-1',
        parentId: 'par-1',
        studentId: 'stu-1',
        recipientId: 'tch-1',
        subject: 'Homework Doubt',
        category: 'Subject Academic Query',
        message: 'Need clarification on Q3',
        status: 'Open',
        priority: 'medium',
        createdAt: '2026-06-01T09:00:00.000Z',
        updatedAt: '2026-06-01T09:00:00.000Z',
      },
      undefined,
      { id: 'par-1', role: 'parent' }
    );
    assert.equal(ticket.status, 'Open');

    // Duplicate open ticket -> 409
    await assert.rejects(
      () => repo.createSupportTicket({ ...ticket, id: 'tkt-dup' }, undefined, { id: 'par-1', role: 'parent' }),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 409
    );

    // Teacher reply advances Open -> In Progress
    await repo.addTicketReply(
      'tkt-1',
      {
        id: 'rep-1',
        senderId: 'tch-1',
        senderName: 'Teacher 1',
        senderRole: 'teacher',
        message: 'Here is the explanation',
        createdAt: '2026-06-01T09:05:00.000Z',
      },
      undefined,
      { id: 'tch-1', role: 'teacher' }
    );
    const afterReply = await repo.findById('tkt-1', undefined, { id: 'par-1', role: 'parent' });
    assert.equal(afterReply?.status, 'In Progress');

    const replies = await repo.listTicketReplies('tkt-1', undefined, { id: 'par-1', role: 'parent' });
    assert.equal(replies.length, 1);

    // Parent cannot update ticket status directly
    await assert.rejects(
      () => repo.updateTicketStatus('tkt-1', 'Resolved', undefined, { id: 'par-1', role: 'parent' }),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 403
    );

    const resolved = await repo.updateTicketStatus('tkt-1', 'Resolved', undefined, { id: 'tch-1', role: 'teacher' });
    assert.equal(resolved?.status, 'Resolved');
  });

  test('Audits: enforces superadmin/scoped access and strips sensitive fields from snapshot payloads', async () => {
    const { pool } = createStatefulMockPool();
    const repo = new PostgresAuditRepository(pool);

    // Non-superadmin cannot read login audits or deleted credential audits
    await assert.rejects(
      () => repo.listLoginAudits({}, { page: 1, limit: 10 }, { id: 'tch-1', role: 'teacher' }),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 403
    );
    await assert.rejects(
      () => repo.listDeletedCredentialAudits({}, { page: 1, limit: 10 }, { id: 'stu-1', role: 'student' }),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 403
    );

    const logins = await repo.listLoginAudits({}, { page: 1, limit: 10 }, { id: 'adm-1', role: 'superadmin' });
    assert.equal(logins.total, 1);

    const cheating = await repo.listCheatingAudits({ studentId: 'stu-1' }, { page: 1, limit: 10 }, { id: 'stu-1', role: 'student' });
    assert.equal(cheating.total, 1);

    const subAudits = await repo.listSubmissionAudits({}, { page: 1, limit: 10 }, { id: 'adm-1', role: 'superadmin' });
    assert.equal(subAudits.total, 1);
    assert.equal('passwordHash' in (subAudits.items[0].snapshotPayload as any), false);

    const delAudits = await repo.listDeletedCredentialAudits({}, { page: 1, limit: 10 }, { id: 'adm-1', role: 'superadmin' });
    assert.equal(delAudits.total, 1);
  });
});
