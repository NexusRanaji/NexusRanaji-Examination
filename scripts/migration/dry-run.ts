import { PoolLike } from '../../server/postgres/pool.ts';
import { verifyMappingCompleteness } from './build-mapping.ts';
import { transformSourceToPostgres } from './transform-data.ts';
import { DryRunReport, IMPORT_DEPENDENCY_ORDER, TargetTableName } from './types.ts';
import { readAndVerifySourceFile, validateSourceData } from './validate-source.ts';

export interface DryRunOptions {
  sourcePath: string;
  expectedSha256?: string;
  readOnlyPool?: PoolLike;
}

/**
 * Performs a zero-write migration dry-run:
 * reads & verifies source JSON, validates all relationships, transforms in memory,
 * and optionally inspects target schema & ID collisions read-only.
 */
export async function runDryRun(options: DryRunOptions): Promise<DryRunReport> {
  const mappingCheck = verifyMappingCompleteness();
  if (!mappingCheck.ok) {
    throw new Error(`Unmapped collections detected: ${mappingCheck.unmappedCollections.join(', ')}`);
  }

  const { raw, sha256 } = readAndVerifySourceFile(options.sourcePath, options.expectedSha256);
  const validation = validateSourceData(raw, sha256);
  const transformed = transformSourceToPostgres(raw);

  const plannedCounts = {} as Record<TargetTableName, number>;
  for (const table of IMPORT_DEPENDENCY_ORDER) {
    plannedCounts[table] = transformed[table].length;
  }

  const targetSchemaMissingTables: string[] = [];
  const targetConflicts: Array<{ table: string; id: string }> = [];

  if (options.readOnlyPool) {
    const tblRes = await options.readOnlyPool.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`
    );
    const existingTables = new Set(tblRes.rows.map((r: any) => String(r.table_name)));
    for (const table of IMPORT_DEPENDENCY_ORDER) {
      if (!existingTables.has(table)) {
        targetSchemaMissingTables.push(table);
      }
    }

    if (targetSchemaMissingTables.length === 0) {
      const idTables: Array<{ table: TargetTableName; pk: string }> = [
        { table: 'academic_years', pk: 'id' },
        { table: 'classes', pk: 'id' },
        { table: 'divisions', pk: 'id' },
        { table: 'subjects', pk: 'id' },
        { table: 'users', pk: 'id' },
        { table: 'question_bank', pk: 'id' },
        { table: 'exams', pk: 'id' },
        { table: 'submissions', pk: 'id' },
      ];
      for (const { table, pk } of idTables) {
        const ids = transformed[table].map((r) => String(r[pk])).filter(Boolean);
        if (ids.length === 0) continue;
        const res = await options.readOnlyPool.query(
          `SELECT ${pk} AS pk FROM ${table} WHERE ${pk} = ANY($1::text[])`,
          [ids]
        );
        for (const r of res.rows) {
          targetConflicts.push({ table, id: String(r.pk) });
        }
      }
    }
  }

  const ok =
    validation.ok &&
    targetSchemaMissingTables.length === 0 &&
    targetConflicts.length === 0;

  return {
    ok,
    sourcePath: options.sourcePath,
    sourceSha256: sha256,
    validation,
    plannedCounts,
    targetSchemaMissingTables,
    targetConflicts,
  };
}
