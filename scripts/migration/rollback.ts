import { PoolLike } from '../../server/postgres/pool.ts';
import { withTransaction } from '../../server/postgres/transaction.ts';
import {
  IMPORT_DEPENDENCY_ORDER,
  PROTECTED_DATABASE_NAMES,
  RollbackReport,
  TargetTableName,
} from './types.ts';

export interface RollbackOptions {
  runId: string;
  targetDatabase: string;
  dryRun?: boolean;
  confirmRollback?: boolean;
}

export async function rollbackMigrationRun(
  pool: PoolLike,
  options: RollbackOptions
): Promise<RollbackReport> {
  if (!options.runId || !options.runId.trim()) {
    throw new Error('Explicit runId is required for rollback.');
  }
  const lowerDb = (options.targetDatabase || '').trim().toLowerCase();
  if (!lowerDb || PROTECTED_DATABASE_NAMES.includes(lowerDb as any) || lowerDb.includes('prod')) {
    throw new Error(`Refusing rollback on protected or unspecified database "${options.targetDatabase}".`);
  }
  if (!options.dryRun && !options.confirmRollback) {
    throw new Error('Explicit confirmRollback=true flag is required for non-dry-run rollback.');
  }

  const deletedCounts: Partial<Record<TargetTableName, number>> = {};

  if (options.dryRun) {
    const runRes = await pool.query('SELECT run_id, status FROM migration_runs WHERE run_id = $1', [options.runId]);
    if (runRes.rows.length === 0) {
      throw new Error(`Migration run "${options.runId}" not found.`);
    }
    const recRes = await pool.query(
      'SELECT table_name, COUNT(*)::int AS cnt FROM migration_run_records WHERE run_id = $1 GROUP BY table_name',
      [options.runId]
    );
    for (const r of recRes.rows) {
      deletedCounts[r.table_name as TargetTableName] = Number(r.cnt);
    }
    return { ok: true, runId: options.runId, dryRun: true, deletedCounts };
  }

  await withTransaction(pool, async (client) => {
    const runRes = await client.query(
      'SELECT run_id, status FROM migration_runs WHERE run_id = $1 FOR UPDATE',
      [options.runId]
    );
    if (runRes.rows.length === 0) {
      throw new Error(`Migration run "${options.runId}" not found.`);
    }
    if (runRes.rows[0].status === 'rolled_back') {
      throw new Error(`Migration run "${options.runId}" has already been rolled back.`);
    }

    const recRes = await client.query(
      'SELECT table_name, record_pk FROM migration_run_records WHERE run_id = $1',
      [options.runId]
    );
    const byTable = new Map<string, string[]>();
    for (const row of recRes.rows) {
      const list = byTable.get(String(row.table_name)) ?? [];
      list.push(String(row.record_pk));
      byTable.set(String(row.table_name), list);
    }

    const reverseOrder = [...IMPORT_DEPENDENCY_ORDER].reverse();
    for (const table of reverseOrder) {
      const pks = byTable.get(table) ?? [];
      if (pks.length === 0) continue;

      let count = 0;
      for (const pk of pks) {
        if (table === 'class_subjects') {
          const [cId, sId] = pk.split('::');
          const res = await client.query('DELETE FROM class_subjects WHERE class_id = $1 AND subject_id = $2', [cId, sId]);
          count += res.rowCount ?? 0;
        } else if (table === 'parent_children') {
          const [pId, sId] = pk.split('::');
          const res = await client.query('DELETE FROM parent_children WHERE parent_id = $1 AND student_id = $2', [pId, sId]);
          count += res.rowCount ?? 0;
        } else if (table === 'exam_questions') {
          const [eId, qId] = pk.split('::');
          const res = await client.query('DELETE FROM exam_questions WHERE exam_id = $1 AND id = $2', [eId, qId]);
          count += res.rowCount ?? 0;
        } else if (table === 'notification_reads') {
          const [nId, uId] = pk.split('::');
          const res = await client.query('DELETE FROM notification_reads WHERE notification_id = $1 AND user_id = $2', [nId, uId]);
          count += res.rowCount ?? 0;
        } else if (table === 'teacher_assignments') {
          const res = await client.query('DELETE FROM teacher_assignments WHERE id = $1', [Number(pk)]);
          count += res.rowCount ?? 0;
        } else if (table === 'submission_audits') {
          const res = await client.query('DELETE FROM submission_audits WHERE audit_id = $1', [Number(pk)]);
          count += res.rowCount ?? 0;
        } else if (table === 'uploaded_files') {
          const res = await client.query('DELETE FROM uploaded_files WHERE filename = $1', [pk]);
          count += res.rowCount ?? 0;
        } else {
          const res = await client.query(`DELETE FROM ${table} WHERE id = $1`, [pk]);
          count += res.rowCount ?? 0;
        }
      }
      deletedCounts[table] = count;
    }

    await client.query(`UPDATE migration_runs SET status = 'rolled_back' WHERE run_id = $1`, [options.runId]);
  });

  return { ok: true, runId: options.runId, dryRun: false, deletedCounts };
}
