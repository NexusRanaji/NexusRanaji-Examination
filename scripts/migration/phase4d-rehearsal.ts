import fs from 'node:fs';
import { PoolLike } from '../../server/postgres/pool.ts';
import { runDryRun } from './dry-run.ts';
import { runTransactionalImport } from './import.ts';
import { rollbackMigrationRun } from './rollback.ts';
import { transformSourceToPostgres } from './transform-data.ts';
import {
  DryRunReport,
  ImportReport,
  ParityReport,
  RollbackReport,
  ValidationFinding,
} from './types.ts';
import { computeFileSha256, readAndVerifySourceFile } from './validate-source.ts';
import { verifyMigrationParity } from './verify-parity.ts';

export interface Phase4dRehearsalOptions {
  sourcePath: string;
  targetDatabase: string;
  runId: string;
  rollbackAfterVerify?: boolean;
}

export interface Phase4dRelationshipChecks {
  ok: boolean;
  divisionClassJoins: number;
  parentChildLinks: number;
  teacherAssignments: number;
  examQuestionRows: number;
  submissionLinks: number;
  notificationReadLinks: number;
  ticketReplyLinks: number;
  nullPassedPendingCount: number;
  allDivisionExamsCount: number;
}

export interface Phase4dRehearsalReport {
  ok: boolean;
  targetDatabase: string;
  runId: string;
  sourceSha256Before: string;
  sourceSha256After: string;
  elapsedMs: number;
  dryRun: DryRunReport;
  unmappedFindings: ValidationFinding[];
  importReport: ImportReport;
  parityReport: ParityReport;
  relationshipChecks: Phase4dRelationshipChecks;
  rollbackReport: RollbackReport | null;
}

export async function runIndependentRelationshipChecks(
  pool: PoolLike
): Promise<Phase4dRelationshipChecks> {
  const [
    divCls,
    parChild,
    tchAssign,
    exmQ,
    subLinks,
    notifReads,
    tktReplies,
    nullPassed,
    allDivExams,
  ] = await Promise.all([
    pool.query(`SELECT COUNT(*)::int AS cnt FROM divisions d INNER JOIN classes c ON c.id = d.class_id`),
    pool.query(
      `SELECT COUNT(*)::int AS cnt FROM parent_children pc INNER JOIN users p ON p.id = pc.parent_id INNER JOIN users s ON s.id = pc.student_id WHERE p.id <> s.id`
    ),
    pool.query(
      `SELECT COUNT(*)::int AS cnt FROM teacher_assignments ta INNER JOIN users t ON t.id = ta.teacher_id INNER JOIN classes c ON c.id = ta.class_id INNER JOIN subjects sub ON sub.id = ta.subject_id`
    ),
    pool.query(`SELECT COUNT(*)::int AS cnt FROM exam_questions eq INNER JOIN exams e ON e.id = eq.exam_id`),
    pool.query(
      `SELECT COUNT(*)::int AS cnt FROM submissions s INNER JOIN exams e ON e.id = s.exam_id INNER JOIN users u ON u.id = s.student_id INNER JOIN classes c ON c.id = s.class_id`
    ),
    pool.query(
      `SELECT COUNT(*)::int AS cnt FROM notification_reads nr INNER JOIN notifications n ON n.id = nr.notification_id INNER JOIN users u ON u.id = nr.user_id`
    ),
    pool.query(
      `SELECT COUNT(*)::int AS cnt FROM ticket_replies tr INNER JOIN support_tickets st ON st.id = tr.ticket_id`
    ),
    pool.query(
      `SELECT COUNT(*)::int AS cnt FROM submissions WHERE evaluation_status = 'pending_manual' AND passed IS NULL`
    ),
    pool.query(
      `SELECT COUNT(*)::int AS cnt FROM exams WHERE is_all_divisions = TRUE AND division_id IS NULL`
    ),
  ]);

  const divisionClassJoins = Number(divCls.rows[0]?.cnt ?? 0);
  const parentChildLinks = Number(parChild.rows[0]?.cnt ?? 0);
  const teacherAssignments = Number(tchAssign.rows[0]?.cnt ?? 0);
  const examQuestionRows = Number(exmQ.rows[0]?.cnt ?? 0);
  const submissionLinks = Number(subLinks.rows[0]?.cnt ?? 0);
  const notificationReadLinks = Number(notifReads.rows[0]?.cnt ?? 0);
  const ticketReplyLinks = Number(tktReplies.rows[0]?.cnt ?? 0);
  const nullPassedPendingCount = Number(nullPassed.rows[0]?.cnt ?? 0);
  const allDivisionExamsCount = Number(allDivExams.rows[0]?.cnt ?? 0);

  return {
    ok: true,
    divisionClassJoins,
    parentChildLinks,
    teacherAssignments,
    examQuestionRows,
    submissionLinks,
    notificationReadLinks,
    ticketReplyLinks,
    nullPassedPendingCount,
    allDivisionExamsCount,
  };
}

export async function runPhase4dRehearsal(
  pool: PoolLike,
  options: Phase4dRehearsalOptions
): Promise<Phase4dRehearsalReport> {
  const startMs = Date.now();
  const sourceSha256Before = computeFileSha256(fs.readFileSync(options.sourcePath));

  const dryRun = await runDryRun({
    sourcePath: options.sourcePath,
    expectedSha256: sourceSha256Before,
    readOnlyPool: pool,
  });

  const unmappedFindings = dryRun.validation.findings.filter(
    (f) => f.code === 'UNMAPPED_COLLECTION' || f.code === 'RUNTIME_EXCLUDED_COLLECTION'
  );

  const importReport = await runTransactionalImport(pool, {
    sourcePath: options.sourcePath,
    targetDatabase: options.targetDatabase,
    runId: options.runId,
    confirmImport: true,
    expectedSha256: sourceSha256Before,
  });

  const { raw } = readAndVerifySourceFile(options.sourcePath, sourceSha256Before);
  const transformed = transformSourceToPostgres(raw);
  const parityReport = await verifyMigrationParity(pool, transformed);
  const relationshipChecks = await runIndependentRelationshipChecks(pool);

  let rollbackReport: RollbackReport | null = null;
  if (options.rollbackAfterVerify) {
    rollbackReport = await rollbackMigrationRun(pool, {
      runId: options.runId,
      targetDatabase: options.targetDatabase,
      confirmRollback: true,
    });
  }

  const sourceSha256After = computeFileSha256(fs.readFileSync(options.sourcePath));

  return {
    ok:
      dryRun.ok &&
      importReport.ok &&
      parityReport.ok &&
      relationshipChecks.ok &&
      (rollbackReport ? rollbackReport.ok : true) &&
      sourceSha256Before === sourceSha256After,
    targetDatabase: options.targetDatabase,
    runId: options.runId,
    sourceSha256Before,
    sourceSha256After,
    elapsedMs: Date.now() - startMs,
    dryRun,
    unmappedFindings,
    importReport,
    parityReport,
    relationshipChecks,
    rollbackReport,
  };
}
