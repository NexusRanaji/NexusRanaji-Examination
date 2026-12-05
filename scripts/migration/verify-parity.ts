import crypto from 'node:crypto';
import { PoolLike } from '../../server/postgres/pool.ts';
import { IMPORT_DEPENDENCY_ORDER, ParityReport, ParityTableResult, TransformedDataset } from './types.ts';

function canonicalize(val: unknown): unknown {
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(val)) {
    const parsed = new Date(val);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  if (Array.isArray(val)) return val.map(canonicalize);
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(val as Record<string, unknown>).sort()) {
      const v = (val as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = canonicalize(v);
    }
    return out;
  }
  return val;
}

const NUMERIC_COLUMNS = new Set([
  'points',
  'tolerance',
  'score',
  'total_marks',
  'passing_score',
  'percentage',
  'bonus_points',
  'bonus_points_awarded',
]);

function hashRows(rows: Array<Record<string, any>>, table: string): string {
  const sanitized = rows.map((r) => {
    const clone = { ...r };
    delete clone.password_hash;
    delete clone.updated_at;
    if (table === 'teacher_assignments') delete clone.id;
    if (table === 'submission_audits') delete clone.audit_id;
    if (table === 'parent_children') delete clone.created_at;
    if (table === 'notification_reads') delete clone.read_at;
    for (const col of NUMERIC_COLUMNS) {
      if (typeof clone[col] === 'string' && /^-?\d+(\.\d+)?$/.test(clone[col])) {
        clone[col] = Number(clone[col]);
      }
    }
    return canonicalize(clone);
  });
  sanitized.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return crypto.createHash('sha256').update(JSON.stringify(sanitized)).digest('hex');
}

export async function verifyMigrationParity(
  pool: PoolLike,
  dataset: TransformedDataset
): Promise<ParityReport> {
  const tables: ParityTableResult[] = [];
  const mismatches: string[] = [];

  for (const table of IMPORT_DEPENDENCY_ORDER) {
    const sourceRows = dataset[table];
    const countRes = await pool.query(`SELECT COUNT(*)::int AS total FROM ${table}`);
    const targetCount = Number(countRes.rows[0]?.total ?? 0);
    const countMatch = sourceRows.length === targetCount;

    const targetRes = await pool.query(`SELECT * FROM ${table}`);
    const sourceHash = hashRows(sourceRows, table);
    const targetHash = hashRows(targetRes.rows, table);
    const valueMatch = sourceHash === targetHash;

    if (!countMatch) {
      mismatches.push(`Count mismatch on ${table}: source=${sourceRows.length}, target=${targetCount}`);
    }
    if (!valueMatch) {
      mismatches.push(`Value hash mismatch on ${table}`);
    }

    tables.push({
      table,
      sourceCount: sourceRows.length,
      targetCount,
      countMatch,
      sourceHash,
      targetHash,
      valueMatch,
    });
  }

  return {
    ok: mismatches.length === 0,
    tables,
    mismatches,
  };
}
