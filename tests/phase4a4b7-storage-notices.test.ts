import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  PostgresStorageMetadataRepository,
  PostgresSchoolNoticeRepository,
  PoolLike,
  AppDatabaseError,
} from '../server/postgres/index.ts';

interface MockDbState {
  uploadedFiles: Array<any>;
  schoolNotices: Array<any>;
}

function createStatefulMockPool(initial?: Partial<MockDbState>) {
  const committed: MockDbState = {
    uploadedFiles: initial?.uploadedFiles ? structuredClone(initial.uploadedFiles) : [],
    schoolNotices: initial?.schoolNotices ? structuredClone(initial.schoolNotices) : [],
  };
  const executedSql: Array<{ sql: string; params?: any[] }> = [];

  const runSql = (state: MockDbState, rawSql: string, params: any[] = []): { rows: any[]; rowCount: number } => {
    const sql = rawSql.replace(/\s+/g, ' ').trim();
    executedSql.push({ sql, params });

    // Storage metadata
    if (sql.startsWith('SELECT') && sql.includes('FROM uploaded_files WHERE filename = $1')) {
      const row = state.uploadedFiles.find((f) => f.filename === params[0]);
      return { rows: row ? [structuredClone(row)] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith('SELECT COUNT(*)::int AS total FROM uploaded_files')) {
      const filtered = filterFiles(state.uploadedFiles, sql, params);
      return { rows: [{ total: filtered.length }], rowCount: 1 };
    }
    if (sql.includes('FROM uploaded_files') && sql.includes('ORDER BY created_at DESC, filename ASC LIMIT')) {
      const limit = Number(params[params.length - 2]);
      const offset = Number(params[params.length - 1]);
      const filterParams = params.slice(0, params.length - 2);
      const filtered = filterFiles(state.uploadedFiles, sql, filterParams).sort(
        (a, b) => b.created_at.localeCompare(a.created_at) || a.filename.localeCompare(b.filename)
      );
      const paged = filtered.slice(offset, offset + limit).map((r) => structuredClone(r));
      return { rows: paged, rowCount: paged.length };
    }
    if (sql.startsWith('INSERT INTO uploaded_files (')) {
      const [filename, uploaded_by, uploader_role, is_private, created_at] = params;
      const existing = state.uploadedFiles.find((f) => f.filename === filename);
      if (existing) {
        existing.uploaded_by = uploaded_by;
        existing.uploader_role = uploader_role;
        existing.is_private = Boolean(is_private);
        return { rows: [structuredClone(existing)], rowCount: 1 };
      }
      const row = { filename, uploaded_by, uploader_role, is_private: Boolean(is_private), created_at };
      state.uploadedFiles.push(row);
      return { rows: [structuredClone(row)], rowCount: 1 };
    }
    if (sql === 'DELETE FROM uploaded_files WHERE filename = $1') {
      const before = state.uploadedFiles.length;
      state.uploadedFiles = state.uploadedFiles.filter((f) => f.filename !== params[0]);
      return { rows: [], rowCount: before - state.uploadedFiles.length };
    }

    // School notices
    if (sql.startsWith('SELECT') && sql.includes('FROM school_notices WHERE id = $1')) {
      const row = state.schoolNotices.find((n) => n.id === params[0]);
      return { rows: row ? [structuredClone(row)] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith('SELECT COUNT(*)::int AS total FROM school_notices')) {
      const filtered = filterNotices(state.schoolNotices, sql, params);
      return { rows: [{ total: filtered.length }], rowCount: 1 };
    }
    if (sql.includes('FROM school_notices') && sql.includes('ORDER BY created_at DESC, id ASC LIMIT')) {
      const limit = Number(params[params.length - 2]);
      const offset = Number(params[params.length - 1]);
      const filterParams = params.slice(0, params.length - 2);
      const filtered = filterNotices(state.schoolNotices, sql, filterParams).sort(
        (a, b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id)
      );
      const paged = filtered.slice(offset, offset + limit).map((r) => structuredClone(r));
      return { rows: paged, rowCount: paged.length };
    }
    if (sql.startsWith('INSERT INTO school_notices (')) {
      const [id, title, content, category, target_audience, author_id, author_name, author_role, created_at] = params;
      if (state.schoolNotices.some((n) => n.id === id)) {
        throw Object.assign(new Error('duplicate key'), { code: '23505' });
      }
      const row = { id, title, content, category, target_audience, author_id, author_name, author_role, created_at };
      state.schoolNotices.push(row);
      return { rows: [structuredClone(row)], rowCount: 1 };
    }
    if (sql === 'DELETE FROM school_notices WHERE id = $1') {
      const before = state.schoolNotices.length;
      state.schoolNotices = state.schoolNotices.filter((n) => n.id !== params[0]);
      return { rows: [], rowCount: before - state.schoolNotices.length };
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

function filterFiles(files: any[], sql: string, params: any[]) {
  let idx = 0;
  const nonAdminOwner = sql.includes('(is_private = FALSE OR uploaded_by = $') ? params[idx++] : undefined;
  const uploadedBy = sql.includes('AND uploaded_by = $') || sql.startsWith('SELECT') && sql.includes('WHERE uploaded_by = $') ? params[idx++] : undefined;
  const isPrivate = sql.includes('is_private = $') ? params[idx++] : undefined;

  return files.filter(
    (f) =>
      (nonAdminOwner === undefined || !f.is_private || f.uploaded_by === nonAdminOwner) &&
      (uploadedBy === undefined || f.uploaded_by === uploadedBy) &&
      (isPrivate === undefined || f.is_private === isPrivate)
  );
}

function filterNotices(notices: any[], sql: string, params: any[]) {
  let idx = 0;
  const teacherAuthor = sql.includes('author_id = $') ? params[idx++] : undefined;
  const isStudent = sql.includes("LIKE '%student%'") && !sql.includes('author_id');
  const isParent = sql.includes("LIKE '%parent%'") && !sql.includes('author_id');
  const audFilter = sql.includes('OR LOWER(target_audience) LIKE $') ? String(params[idx++]).replace(/%/g, '') : undefined;

  return notices.filter((n) => {
    const low = String(n.target_audience).toLowerCase();
    if (teacherAuthor !== undefined) {
      const vis = low === 'all' || n.author_id === teacherAuthor || low.includes('faculty') || low.includes('teacher') || low.includes('staff');
      if (!vis) return false;
    } else if (isStudent) {
      if (low !== 'all' && !low.includes('student')) return false;
    } else if (isParent) {
      if (low !== 'all' && !low.includes('parent')) return false;
    }
    if (audFilter !== undefined) {
      if (low !== 'all' && !low.includes(audFilter)) return false;
    }
    return true;
  });
}

describe('Phase 4A-4B-7: StorageMetadata & SchoolNotices Repositories (isolated)', () => {
  test('StorageMetadata: enforces ownership, private file access, path safety, and metadata-only deletion', async () => {
    const { pool, executedSql } = createStatefulMockPool();
    const repo = new PostgresStorageMetadataRepository(pool);

    // Path traversal rejected
    await assert.rejects(
      () => repo.upsertFileMetadata({ filename: '../secret.png', uploaderRole: 'teacher', isPrivate: true, createdAt: '2026-06-01T00:00:00.000Z' }),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 400
    );

    const priv = await repo.upsertFileMetadata(
      {
        filename: 'private-diagram-abc123.png',
        uploadedBy: 'tch-1',
        uploaderRole: 'teacher',
        isPrivate: true,
        createdAt: '2026-06-01T00:00:00.000Z',
      },
      undefined,
      { id: 'tch-1', role: 'teacher' }
    );
    assert.equal(priv.isPrivate, true);

    // Unrelated teacher cannot read private file metadata or overwrite it
    await assert.rejects(
      () => repo.findByFilename('private-diagram-abc123.png', undefined, { id: 'tch-2', role: 'teacher' }),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 403
    );
    await assert.rejects(
      () =>
        repo.upsertFileMetadata(
          { filename: 'private-diagram-abc123.png', uploaderRole: 'teacher', isPrivate: false, createdAt: '2026-06-01T00:00:00.000Z' },
          undefined,
          { id: 'tch-2', role: 'teacher' }
        ),
      (err: unknown) => err instanceof AppDatabaseError && err.code === 'FORBIDDEN_OWNERSHIP'
    );

    // Superadmin can read and list private metadata
    const adminRead = await repo.findByFilename('private-diagram-abc123.png', undefined, { id: 'adm-1', role: 'superadmin' });
    assert.equal(adminRead?.uploadedBy, 'tch-1');

    const tch2List = await repo.listFileMetadata({}, { page: 1, limit: 10 }, undefined, { id: 'tch-2', role: 'teacher' });
    assert.equal(tch2List.total, 0);

    // Unrelated teacher cannot delete; owner can delete metadata row
    await assert.rejects(
      () => repo.deleteFileMetadata('private-diagram-abc123.png', undefined, { id: 'tch-2', role: 'teacher' }),
      (err: unknown) => err instanceof AppDatabaseError && err.code === 'FORBIDDEN_OWNERSHIP'
    );
    assert.equal(await repo.deleteFileMetadata('private-diagram-abc123.png', undefined, { id: 'tch-1', role: 'teacher' }), true);
    assert.equal(await repo.findByFilename('private-diagram-abc123.png'), null);
    assert.ok(executedSql.some((q) => q.sql.includes('INSERT INTO uploaded_files') && q.sql.includes('$1')));
  });

  test('SchoolNotices: enforces role-based visibility, author ownership, and pagination', async () => {
    const { pool } = createStatefulMockPool();
    const repo = new PostgresSchoolNoticeRepository(pool);

    // Student cannot create notices
    await assert.rejects(
      () =>
        repo.createNotice(
          {
            id: 'ntc-stu',
            title: 'Test',
            content: 'Body',
            category: 'General',
            targetAudience: 'All',
            authorName: 'Stu',
            authorRole: 'student',
            createdAt: '2026-06-01T00:00:00.000Z',
          },
          undefined,
          { id: 'stu-1', role: 'student' }
        ),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 403
    );

    await repo.createNotice(
      {
        id: 'ntc-1',
        title: 'Faculty Meeting',
        content: 'Agenda',
        category: 'Staff',
        targetAudience: 'Faculty',
        authorId: 'tch-1',
        authorName: 'Teacher 1',
        authorRole: 'teacher',
        createdAt: '2026-06-01T09:00:00.000Z',
      },
      undefined,
      { id: 'tch-1', role: 'teacher' }
    );
    await repo.createNotice(
      {
        id: 'ntc-2',
        title: 'Parent-Teacher Meet',
        content: 'Saturday',
        category: 'Event',
        targetAudience: 'Parents',
        authorId: 'adm-1',
        authorName: 'Admin',
        authorRole: 'superadmin',
        createdAt: '2026-06-01T10:00:00.000Z',
      },
      undefined,
      { id: 'adm-1', role: 'superadmin' }
    );

    // Student cannot see Faculty or Parents notices
    const stuList = await repo.listNotices(undefined, undefined, { id: 'stu-1', role: 'student' });
    assert.equal(stuList.total, 0);

    // Parent sees Parents notice, not Faculty notice
    const parList = await repo.listNotices(undefined, undefined, { id: 'par-1', role: 'parent' });
    assert.equal(parList.total, 1);
    assert.equal(parList.items[0].id, 'ntc-2');

    await assert.rejects(
      () => repo.findById('ntc-1', undefined, { id: 'stu-1', role: 'student' }),
      (err: unknown) => err instanceof AppDatabaseError && err.httpStatus === 403
    );

    // Teacher 2 cannot delete Teacher 1's notice
    await assert.rejects(
      () => repo.deleteNotice('ntc-1', undefined, { id: 'tch-2', role: 'teacher' }),
      (err: unknown) => err instanceof AppDatabaseError && err.code === 'FORBIDDEN_OWNERSHIP'
    );
    assert.equal(await repo.deleteNotice('ntc-1', undefined, { id: 'tch-1', role: 'teacher' }), true);
  });
});
