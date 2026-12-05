import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Pool } from 'pg';
import { MigrationTracker } from '../server/postgres/index.ts';
import { runDryRun } from '../scripts/migration/dry-run.ts';
import { runTransactionalImport } from '../scripts/migration/import.ts';
import { rollbackMigrationRun } from '../scripts/migration/rollback.ts';
import { computeFileSha256, readAndVerifySourceFile, validateSourceData } from '../scripts/migration/validate-source.ts';
import { runPhase4dRehearsal } from '../scripts/migration/phase4d-rehearsal.ts';
import { IMPORT_DEPENDENCY_ORDER } from '../scripts/migration/types.ts';

const PHASE4D_DB_NAME = 'nexus_ranaji_phase4d_test';
const PHASE4D_PG_URL = process.env.PHASE4D_DATABASE_URL || `postgresql://postgres@localhost:5432/${PHASE4D_DB_NAME}`;
const ORIGINAL_DB_PATH = path.resolve(process.cwd(), 'data', 'nexus_school_db.json');
const SYNTHETIC_FIXTURE_PATH = path.resolve(process.cwd(), 'staging', 'migration-fixtures', 'synthetic-school-db.json');

async function resetPhase4dDatabase(pool: Pool): Promise<void> {
  const tracker = new MigrationTracker();
  const sqlPath = path.resolve(process.cwd(), 'migrations', 'postgres', '001_initial_schema.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');
  await tracker.applyPendingMigrations(pool as any, [{ version: '001', name: '001_initial_schema.sql', sql }]);
  const tablesRes = await pool.query(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations'`
  );
  const tableNames = tablesRes.rows.map((r: any) => `"${r.tablename}"`);
  if (tableNames.length > 0) {
    await pool.query(`TRUNCATE TABLE ${tableNames.join(', ')} RESTART IDENTITY CASCADE`);
  }
}

async function countAllDomainRows(pool: Pool): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of IMPORT_DEPENDENCY_ORDER) {
    const res = await pool.query(`SELECT COUNT(*)::int AS cnt FROM ${table}`);
    counts[table] = Number(res.rows[0]?.cnt ?? 0);
  }
  return counts;
}

describe('Phase 4D: Synthetic JSON-to-PostgreSQL Migration Rehearsal', () => {
  test('1-4, 7-8, 10-14: Dry-run, full synthetic migration, parity, FKs, nulls, TZ, repeatability, rollback, and SHA-256', async () => {
    const originalShaBefore = computeFileSha256(fs.readFileSync(ORIGINAL_DB_PATH));
    const pool = new Pool({ connectionString: PHASE4D_PG_URL, ssl: false });
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-phase4d-'));

    try {
      await resetPhase4dDatabase(pool);

      // Build an extended synthetic fixture preserving timezone offsets, nullables, and unmapped keys
      const baseSynthetic = JSON.parse(fs.readFileSync(SYNTHETIC_FIXTURE_PATH, 'utf8'));
      const extendedSynthetic = structuredClone(baseSynthetic);
      extendedSynthetic.aiThreads = [{ id: 'ai-syn-1', messages: [] }];
      extendedSynthetic.loginRateLimits = { 'student:syn:127.0.0.1': { count: 1 } };
      extendedSynthetic.legacyScratchpad = [{ note: 'unmapped_synthetic_entry' }];
      // Use explicit +05:30 timezone on an exam startTime to verify UTC instant preservation
      if (extendedSynthetic.exams?.length > 0) {
        extendedSynthetic.exams[0].startTime = '2026-06-01T10:00:00+05:30';
        extendedSynthetic.exams[0].divisionId = 'all';
      }
      // Ensure a pending_manual submission with passed: null exists
      if (extendedSynthetic.submissions?.length > 0) {
        extendedSynthetic.submissions[0].evaluationStatus = 'pending_manual';
        extendedSynthetic.submissions[0].passed = null;
      }

      const extendedPath = path.join(tempDir, 'synthetic-extended.json');
      fs.writeFileSync(extendedPath, JSON.stringify(extendedSynthetic, null, 2), 'utf8');
      const syntheticShaBefore = computeFileSha256(fs.readFileSync(extendedPath));

      // 11. Dry-run on empty DB leaves destination completely unchanged
      const dryRunRes = await runDryRun({
        sourcePath: extendedPath,
        expectedSha256: syntheticShaBefore,
        readOnlyPool: pool as any,
      });
      assert.equal(dryRunRes.ok, true);
      const afterDryRunCounts = await countAllDomainRows(pool);
      assert.equal(Object.values(afterDryRunCounts).reduce((a, b) => a + b, 0), 0);

      // 1-4, 7-8, 13. Full rehearsal against empty isolated DB (without rollback yet so we can inspect)
      const rehearsal = await runPhase4dRehearsal(pool as any, {
        sourcePath: extendedPath,
        targetDatabase: PHASE4D_DB_NAME,
        runId: 'phase4d-run-1',
        rollbackAfterVerify: false,
      });
      assert.equal(rehearsal.dryRun.ok, true, JSON.stringify(rehearsal.dryRun.validation.findings));
      assert.equal(rehearsal.importReport.ok, true);
      assert.equal(rehearsal.parityReport.ok, true, JSON.stringify(rehearsal.parityReport.mismatches));
      assert.equal(rehearsal.ok, true);
      assert.equal(rehearsal.sourceSha256Before, syntheticShaBefore);
      assert.equal(rehearsal.sourceSha256After, syntheticShaBefore);

      // 13. Verify unmapped and runtime-excluded keys are explicitly reported
      assert.ok(rehearsal.unmappedFindings.some((f) => f.collection === 'aiThreads' && f.code === 'RUNTIME_EXCLUDED_COLLECTION'));
      assert.ok(rehearsal.unmappedFindings.some((f) => f.collection === 'loginRateLimits' && f.code === 'RUNTIME_EXCLUDED_COLLECTION'));
      assert.ok(rehearsal.unmappedFindings.some((f) => f.collection === 'legacyScratchpad' && f.code === 'UNMAPPED_COLLECTION'));

      // 3 & 4. Independent SQL verification queries
      const postImportCounts = await countAllDomainRows(pool);
      for (const tbl of rehearsal.parityReport.tables) {
        assert.equal(postImportCounts[tbl.table], tbl.sourceCount, `Independent SQL count mismatch on ${tbl.table}`);
      }
      assert.ok(rehearsal.relationshipChecks.divisionClassJoins >= 1);
      assert.ok(rehearsal.relationshipChecks.parentChildLinks >= 1);
      assert.ok(rehearsal.relationshipChecks.teacherAssignments >= 1);
      assert.ok(rehearsal.relationshipChecks.examQuestionRows >= 1);
      assert.ok(rehearsal.relationshipChecks.submissionLinks >= 1);

      // 7. Null and optional field handling verified directly in PostgreSQL
      assert.ok(rehearsal.relationshipChecks.nullPassedPendingCount >= 1);
      assert.ok(rehearsal.relationshipChecks.allDivisionExamsCount >= 1);

      // 8. Date and timezone preservation: 2026-06-01T10:00:00+05:30 === 2026-06-01T04:30:00.000Z
      const tzRes = await pool.query(`SELECT start_time FROM exams WHERE id = $1`, [extendedSynthetic.exams[0].id]);
      assert.equal(new Date(tzRes.rows[0].start_time).toISOString(), '2026-06-01T04:30:00.000Z');

      // 10a. Repeat execution against populated DB fails safely without overwriting or duplicating
      await assert.rejects(
        () =>
          runTransactionalImport(pool as any, {
            sourcePath: extendedPath,
            targetDatabase: PHASE4D_DB_NAME,
            runId: 'phase4d-run-duplicate-attempt',
            confirmImport: true,
          }),
        /duplicate key|already exists/i
      );
      const countsAfterRejectedRepeat = await countAllDomainRows(pool);
      assert.deepEqual(countsAfterRejectedRepeat, postImportCounts);

      // Rollback run-1 -> verify 0 rows remain
      const rb = await rollbackMigrationRun(pool as any, {
        runId: 'phase4d-run-1',
        targetDatabase: PHASE4D_DB_NAME,
        confirmRollback: true,
      });
      assert.equal(rb.ok, true);
      const countsAfterRollback = await countAllDomainRows(pool);
      assert.equal(Object.values(countsAfterRollback).reduce((a, b) => a + b, 0), 0);

      // 10b. Repeatable execution after rollback succeeds cleanly with exact parity
      const rehearsal2 = await runPhase4dRehearsal(pool as any, {
        sourcePath: extendedPath,
        targetDatabase: PHASE4D_DB_NAME,
        runId: 'phase4d-run-2',
        rollbackAfterVerify: true,
      });
      assert.equal(rehearsal2.ok, true);
      assert.equal(rehearsal2.parityReport.ok, true);
      const countsAfterFinalRollback = await countAllDomainRows(pool);
      assert.equal(Object.values(countsAfterFinalRollback).reduce((a, b) => a + b, 0), 0);

      // 14. Original JSON SHA-256 unchanged
      const originalShaAfter = computeFileSha256(fs.readFileSync(ORIGINAL_DB_PATH));
      assert.equal(originalShaAfter, originalShaBefore);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
      await pool.end();
    }
  });

  test('5, 6, 9, 12: Duplicate & invalid records reported explicitly, injected failure rolls back cleanly, source JSON untouched', async () => {
    const originalShaBefore = computeFileSha256(fs.readFileSync(ORIGINAL_DB_PATH));
    const pool = new Pool({ connectionString: PHASE4D_PG_URL, ssl: false });
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-phase4d-err-'));

    try {
      await resetPhase4dDatabase(pool);
      const baseSynthetic = JSON.parse(fs.readFileSync(SYNTHETIC_FIXTURE_PATH, 'utf8'));

      // 5 & 6. Duplicate user + invalid missing-class user + inline data URI study material
      const badFixture = structuredClone(baseSynthetic);
      badFixture.users.push({
        id: badFixture.users[0].id,
        name: 'Duplicate User',
        username: badFixture.users[0].username,
        role: 'student',
        classId: 'cls-missing',
      });
      badFixture.studyMaterials.push({
        id: 'mat-bad-inline',
        title: 'Inline Data URI',
        subjectId: 'sub-math',
        classId: 'cls-10',
        type: 'file',
        url: 'data:application/pdf;base64,JVBERi0xLjQ=',
      });

      const badPath = path.join(tempDir, 'synthetic-bad.json');
      fs.writeFileSync(badPath, JSON.stringify(badFixture, null, 2), 'utf8');
      const badShaBefore = computeFileSha256(fs.readFileSync(badPath));

      const validation = validateSourceData(badFixture, badShaBefore);
      assert.equal(validation.ok, false);
      assert.ok(validation.findings.some((f) => f.severity === 'ERROR' && f.code === 'DUPLICATE_ID' && f.recordId === badFixture.users[0].id));
      assert.ok(validation.findings.some((f) => f.severity === 'ERROR' && f.code === 'INLINE_DATA_URI' && f.recordId === 'mat-bad-inline'));

      await assert.rejects(
        () =>
          runTransactionalImport(pool as any, {
            sourcePath: badPath,
            targetDatabase: PHASE4D_DB_NAME,
            runId: 'phase4d-bad-run',
            confirmImport: true,
          }),
        /validation failed/i
      );
      const countsAfterBad = await countAllDomainRows(pool);
      assert.equal(Object.values(countsAfterBad).reduce((a, b) => a + b, 0), 0);

      // 9 & 12. Injected mid-transaction failure (FK violation on exam_questions/exams or invalid classId bypassed in DB) rolls back cleanly
      const fkFailFixture = structuredClone(baseSynthetic);
      // Force a PostgreSQL FK violation mid-import while bypassing pre-validation by giving a duplicate exam_question PK
      fkFailFixture.exams[0].questions.push({ ...fkFailFixture.exams[0].questions[0] });
      const fkFailPath = path.join(tempDir, 'synthetic-fk-fail.json');
      fs.writeFileSync(fkFailPath, JSON.stringify(fkFailFixture, null, 2), 'utf8');
      const fkFailShaBefore = computeFileSha256(fs.readFileSync(fkFailPath));

      await assert.rejects(() =>
        runTransactionalImport(pool as any, {
          sourcePath: fkFailPath,
          targetDatabase: PHASE4D_DB_NAME,
          runId: 'phase4d-injected-fail',
          confirmImport: true,
        })
      );
      const countsAfterInjectedFail = await countAllDomainRows(pool);
      assert.equal(Object.values(countsAfterInjectedFail).reduce((a, b) => a + b, 0), 0);
      assert.equal(computeFileSha256(fs.readFileSync(fkFailPath)), fkFailShaBefore);
      assert.equal(computeFileSha256(fs.readFileSync(ORIGINAL_DB_PATH)), originalShaBefore);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
      await pool.end();
    }
  });
});
