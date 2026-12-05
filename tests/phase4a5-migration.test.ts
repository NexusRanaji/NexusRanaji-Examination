import path from 'node:path';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { PoolLike } from '../server/postgres/index.ts';
import { verifyMappingCompleteness, SOURCE_TO_TABLE_MAPPING } from '../scripts/migration/build-mapping.ts';
import { readAndVerifySourceFile, validateSourceData } from '../scripts/migration/validate-source.ts';
import { transformSourceToPostgres } from '../scripts/migration/transform-data.ts';
import { runDryRun } from '../scripts/migration/dry-run.ts';
import { runTransactionalImport } from '../scripts/migration/import.ts';
import { verifyMigrationParity } from '../scripts/migration/verify-parity.ts';
import { rollbackMigrationRun } from '../scripts/migration/rollback.ts';
import { IMPORT_DEPENDENCY_ORDER, TargetTableName } from '../scripts/migration/types.ts';

const FIXTURE_PATH = path.resolve('staging/migration-fixtures/synthetic-school-db.json');

function createMigrationMockPool(preExisting?: Partial<Record<TargetTableName, any[]>>) {
  const committed: Record<string, any[]> = {
    migration_runs: [],
    migration_run_records: [],
  };
  for (const t of IMPORT_DEPENDENCY_ORDER) {
    committed[t] = preExisting?.[t] ? structuredClone(preExisting[t]) : [];
  }

  let seqTeacherAssign = 0;
  let seqSubAudit = 0;
  let writeCount = 0;
  let injectFailOnTable: string | null = null;

  const runSql = (state: Record<string, any[]>, rawSql: string, params: any[] = []): { rows: any[]; rowCount: number } => {
    const sql = rawSql.replace(/\s+/g, ' ').trim();

    if (sql.startsWith('CREATE TABLE IF NOT EXISTS')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith('SELECT table_name FROM information_schema.tables')) {
      return {
        rows: IMPORT_DEPENDENCY_ORDER.map((table_name) => ({ table_name })),
        rowCount: IMPORT_DEPENDENCY_ORDER.length,
      };
    }
    if (sql.includes('= ANY($1::text[])') && sql.startsWith('SELECT id AS pk FROM')) {
      const m = sql.match(/FROM (\w+) WHERE/);
      const table = m![1];
      const ids: string[] = params[0] || [];
      const rows = (state[table] || []).filter((r) => ids.includes(r.id)).map((r) => ({ pk: r.id }));
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('SELECT run_id, source_checksum, status FROM migration_runs WHERE run_id = $1')) {
      const r = state.migration_runs.find((x) => x.run_id === params[0]);
      return { rows: r ? [r] : [], rowCount: r ? 1 : 0 };
    }
    if (sql.startsWith('SELECT run_id, status FROM migration_runs WHERE run_id = $1')) {
      const r = state.migration_runs.find((x) => x.run_id === params[0]);
      return { rows: r ? [r] : [], rowCount: r ? 1 : 0 };
    }
    if (sql.startsWith('INSERT INTO migration_runs (')) {
      writeCount++;
      state.migration_runs.push({
        run_id: params[0],
        source_checksum: params[1],
        schema_version: params[2],
        tool_version: params[3],
        status: 'in_progress',
        imported_counts: {},
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE migration_runs SET status = 'completed'")) {
      const r = state.migration_runs.find((x) => x.run_id === params[1]);
      if (r) {
        r.status = 'completed';
        r.imported_counts = JSON.parse(params[0]);
      }
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE migration_runs SET status = 'rolled_back'")) {
      const r = state.migration_runs.find((x) => x.run_id === params[0]);
      if (r) r.status = 'rolled_back';
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO migration_run_records')) {
      state.migration_run_records.push({
        run_id: params[0],
        table_name: params[1],
        record_pk: params[2],
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('SELECT table_name, COUNT(*)::int AS cnt FROM migration_run_records')) {
      const counts = new Map<string, number>();
      for (const r of state.migration_run_records.filter((x) => x.run_id === params[0])) {
        counts.set(r.table_name, (counts.get(r.table_name) ?? 0) + 1);
      }
      const rows = Array.from(counts.entries()).map(([table_name, cnt]) => ({ table_name, cnt }));
      return { rows, rowCount: rows.length };
    }
    if (sql === 'SELECT table_name, record_pk FROM migration_run_records WHERE run_id = $1') {
      const rows = state.migration_run_records.filter((x) => x.run_id === params[0]);
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('SELECT setval(')) {
      return { rows: [{ setval: 1 }], rowCount: 1 };
    }

    // Generic parity SELECT COUNT & SELECT *
    const countMatch = sql.match(/^SELECT COUNT\(\*\)::int AS total FROM (\w+)$/);
    if (countMatch) {
      const tbl = countMatch[1];
      return { rows: [{ total: (state[tbl] || []).length }], rowCount: 1 };
    }
    const selectAllMatch = sql.match(/^SELECT \* FROM (\w+)$/);
    if (selectAllMatch) {
      const tbl = selectAllMatch[1];
      return { rows: structuredClone(state[tbl] || []), rowCount: (state[tbl] || []).length };
    }

    // Generic INSERT INTO <table>
    const insMatch = sql.match(/^INSERT INTO (\w+) \(([^)]+)\)/);
    if (insMatch) {
      writeCount++;
      const table = insMatch[1];
      if (injectFailOnTable === table) {
        injectFailOnTable = null;
        throw new Error(`SIMULATED_IMPORT_ERROR_ON_${table}`);
      }
      const cols = insMatch[2].split(',').map((c) => c.trim());
      const row: Record<string, any> = {};
      cols.forEach((col, i) => {
        const val = params[i];
        const isJsonbCol =
          ['options', 'correct_answer', 'saved_answers', 'processed_event_ids', 'answers', 'manual_grades',
           'feedback', 'question_evaluations', 'cheating_details', 'snapshot_payload', 'metadata',
           'test_badges', 'overall_badges', 'standing_tiers'].includes(col);
        row[col] = isJsonbCol && typeof val === 'string' ? JSON.parse(val) : val;
      });
      if (table === 'teacher_assignments') {
        row.id = ++seqTeacherAssign;
      }
      if (table === 'submission_audits') {
        row.audit_id = ++seqSubAudit;
      }
      if (row.id && state[table].some((x) => x.id === row.id)) {
        throw Object.assign(new Error(`duplicate key on ${table}`), { code: '23505' });
      }
      state[table].push(row);
      return { rows: [row], rowCount: 1 };
    }

    // Rollback DELETEs
    const delMatch = sql.match(/^DELETE FROM (\w+) WHERE (.+)$/);
    if (delMatch) {
      writeCount++;
      const table = delMatch[1];
      const before = state[table].length;
      if (table === 'class_subjects') {
        state[table] = state[table].filter((r) => !(r.class_id === params[0] && r.subject_id === params[1]));
      } else if (table === 'parent_children') {
        state[table] = state[table].filter((r) => !(r.parent_id === params[0] && r.student_id === params[1]));
      } else if (table === 'exam_questions') {
        state[table] = state[table].filter((r) => !(r.exam_id === params[0] && r.id === params[1]));
      } else if (table === 'notification_reads') {
        state[table] = state[table].filter((r) => !(r.notification_id === params[0] && r.user_id === params[1]));
      } else if (table === 'teacher_assignments') {
        state[table] = state[table].filter((r) => r.id !== params[0]);
      } else if (table === 'submission_audits') {
        state[table] = state[table].filter((r) => r.audit_id !== params[0]);
      } else if (table === 'uploaded_files') {
        state[table] = state[table].filter((r) => r.filename !== params[0]);
      } else {
        state[table] = state[table].filter((r) => r.id !== params[0]);
      }
      return { rows: [], rowCount: before - state[table].length };
    }

    throw new Error(`Unhandled SQL in migration mock: ${sql}`);
  };

  const pool: PoolLike = {
    async query(sql: string, params?: any[]) {
      return runSql(committed, sql, params) as any;
    },
    async connect() {
      let working: Record<string, any[]> | null = null;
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

  return {
    pool,
    state: committed,
    getWriteCount: () => writeCount,
    failNextOnTable: (tbl: string) => {
      injectFailOnTable = tbl;
    },
  };
}

describe('Phase 4A-5: JSON-to-PostgreSQL Migration Tooling (isolated)', () => {
  test('mapping covers all 20 persisted collections, 25 target tables, and 3 runtime exclusions', () => {
    const check = verifyMappingCompleteness();
    assert.equal(check.ok, true);
    assert.deepEqual(check.unmappedCollections, []);
    assert.equal(check.excludedRuntimeKeys.length, 3);

    const mappedTables = new Set(SOURCE_TO_TABLE_MAPPING.flatMap((m) => m.targetTables));
    assert.equal(mappedTables.size, 25);
  });

  test('validates synthetic source, detects contradictions/missing refs, and preserves historical audit orphans', () => {
    const { raw, sha256 } = readAndVerifySourceFile(FIXTURE_PATH);
    const report = validateSourceData(raw, sha256);
    assert.equal(report.ok, true);
    assert.equal(report.errorCount, 0);
    assert.ok(report.findings.some((f) => f.code === 'HISTORICAL_EXAM_ORPHAN' && f.severity === 'INFO'));

    // Contradictory parent-child link -> ERROR
    const bad = structuredClone(raw);
    bad.users.find((u: any) => u.id === 'par-1').linkedStudentIds = [];
    bad.users.find((u: any) => u.id === 'stu-1').parentId = 'par-1';
    // Force parent to declare a different child so both sides conflict
    bad.users.push({
      id: 'stu-other',
      name: 'Other',
      username: 'other',
      role: 'student',
      passwordHash: 'h',
      bonusPoints: 0,
    });
    bad.users.find((u: any) => u.id === 'par-1').linkedStudentIds = ['stu-other'];

    const badReport = validateSourceData(bad, sha256);
    assert.equal(badReport.ok, false);
    assert.ok(badReport.findings.some((f) => f.code === 'PARENT_CHILD_CONTRADICTION'));
  });

  test('dry-run performs zero writes, preserves zero values, and detects target conflicts read-only', async () => {
    const { pool, getWriteCount } = createMigrationMockPool();
    const dry = await runDryRun({ sourcePath: FIXTURE_PATH, readOnlyPool: pool });

    assert.equal(dry.ok, true);
    assert.equal(getWriteCount(), 0);
    assert.equal(dry.plannedCounts.users, 4);
    assert.equal(dry.plannedCounts.parent_children, 1);
    assert.equal(dry.plannedCounts.teacher_assignments, 1);
    assert.equal(dry.plannedCounts.exam_questions, 1);
    assert.equal(dry.plannedCounts.notification_reads, 1);
    assert.equal(dry.plannedCounts.ticket_replies, 1);

    // Zero values preserved in transformation
    const { raw } = readAndVerifySourceFile(FIXTURE_PATH);
    const transformed = transformSourceToPostgres(raw);
    assert.equal(transformed.question_bank[0].points, 0);
    assert.equal(transformed.exams[0].passing_score, 0);
    assert.equal(transformed.teacher_assignments[0].division_id, null);

    // Read-only target conflict detection
    const conflictMock = createMigrationMockPool({ users: [{ id: 'stu-1' }] });
    const dryConflict = await runDryRun({ sourcePath: FIXTURE_PATH, readOnlyPool: conflictMock.pool });
    assert.equal(dryConflict.ok, false);
    assert.equal(dryConflict.targetConflicts.length, 1);
    assert.equal(conflictMock.getWriteCount(), 0);
  });

  test('refuses protected databases/original source, imports transactionally, verifies parity, and rolls back safely', async () => {
    const { pool, state, failNextOnTable } = createMigrationMockPool({
      // Pre-existing record that MUST be preserved by rollback
      classes: [{ id: 'cls-preexisting', name: 'Preexisting', level: 1, archived: false }],
    });

    // Safety refusals
    await assert.rejects(
      () =>
        runTransactionalImport(pool, {
          sourcePath: 'data/nexus_school_db.json',
          targetDatabase: 'disposable_test_db',
          runId: 'run-refuse-src',
          confirmImport: true,
        }),
      /original school database/i
    );
    await assert.rejects(
      () =>
        runTransactionalImport(pool, {
          sourcePath: FIXTURE_PATH,
          targetDatabase: 'nexus_ranaji_dev',
          runId: 'run-refuse-db',
          confirmImport: true,
        }),
      /protected/i
    );

    // Mid-import failure rolls back completely
    failNextOnTable('exams');
    await assert.rejects(
      () =>
        runTransactionalImport(pool, {
          sourcePath: FIXTURE_PATH,
          targetDatabase: 'disposable_test_db',
          runId: 'run-fail',
          confirmImport: true,
        }),
      /SIMULATED_IMPORT_ERROR_ON_exams/
    );
    assert.equal(state.users.length, 0);
    assert.equal(state.classes.length, 1); // pre-existing untouched

    // Successful transactional import
    const imp = await runTransactionalImport(pool, {
      sourcePath: FIXTURE_PATH,
      targetDatabase: 'disposable_test_db',
      runId: 'run-1',
      confirmImport: true,
    });
    assert.equal(imp.ok, true);
    assert.equal(imp.insertedCounts.users, 4);

    // Duplicate runId refused
    await assert.rejects(
      () =>
        runTransactionalImport(pool, {
          sourcePath: FIXTURE_PATH,
          targetDatabase: 'disposable_test_db',
          runId: 'run-1',
          confirmImport: true,
        }),
      /already completed/i
    );

    // Parity check (comparing against pre-existing + imported; remove pre-existing for exact parity check)
    state.classes = state.classes.filter((c) => c.id !== 'cls-preexisting');
    const { raw } = readAndVerifySourceFile(FIXTURE_PATH);
    const transformed = transformSourceToPostgres(raw);
    const parity = await verifyMigrationParity(pool, transformed);
    assert.equal(parity.ok, true, `Parity mismatches: ${parity.mismatches.join('; ')}`);

    // Restore pre-existing row and test dry-run + actual rollback
    state.classes.push({ id: 'cls-preexisting', name: 'Preexisting', level: 1, archived: false });

    const rbDry = await rollbackMigrationRun(pool, {
      runId: 'run-1',
      targetDatabase: 'disposable_test_db',
      dryRun: true,
    });
    assert.equal(rbDry.dryRun, true);
    assert.equal(rbDry.deletedCounts.users, 4);
    assert.equal(state.users.length, 4);

    const rb = await rollbackMigrationRun(pool, {
      runId: 'run-1',
      targetDatabase: 'disposable_test_db',
      confirmRollback: true,
    });
    assert.equal(rb.ok, true);
    assert.equal(state.users.length, 0);
    assert.equal(state.classes.length, 1);
    assert.equal(state.classes[0].id, 'cls-preexisting');

    // Double rollback refused
    await assert.rejects(
      () =>
        rollbackMigrationRun(pool, {
          runId: 'run-1',
          targetDatabase: 'disposable_test_db',
          confirmRollback: true,
        }),
      /already been rolled back/i
    );
  });
});
