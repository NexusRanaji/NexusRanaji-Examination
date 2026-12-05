import path from 'node:path';
import pg from 'pg';
import { PoolLike } from '../../server/postgres/pool.ts';
import { withTransaction } from '../../server/postgres/transaction.ts';
import { transformSourceToPostgres } from './transform-data.ts';
import {
  EXPECTED_SCHEMA_VERSION,
  IMPORT_DEPENDENCY_ORDER,
  ImportReport,
  PROTECTED_DATABASE_NAMES,
  TOOL_VERSION,
  TransformedDataset,
  TargetTableName,
} from './types.ts';
import { readAndVerifySourceFile, validateSourceData } from './validate-source.ts';

export interface ImportOptions {
  sourcePath: string;
  targetDatabase: string;
  runId: string;
  confirmImport: boolean;
  expectedSha256?: string;
  allowOriginalSource?: boolean;
}

export function assertSafeMigrationOptions(options: ImportOptions): void {
  if (!options.sourcePath || !options.sourcePath.trim()) {
    throw new Error('Explicit sourcePath is required.');
  }
  const normalizedSource = path.normalize(options.sourcePath).replace(/\\/g, '/').toLowerCase();
  if (!options.allowOriginalSource && normalizedSource.endsWith('data/nexus_school_db.json')) {
    throw new Error('Refusing to use original school database data/nexus_school_db.json as migration source.');
  }
  if (!options.targetDatabase || !options.targetDatabase.trim()) {
    throw new Error('Explicit targetDatabase name is required.');
  }
  const lowerDb = options.targetDatabase.trim().toLowerCase();
  if (PROTECTED_DATABASE_NAMES.includes(lowerDb as any) || lowerDb.includes('prod')) {
    throw new Error(`Refusing protected or production-like target database "${options.targetDatabase}".`);
  }
  if (!options.confirmImport) {
    throw new Error('Explicit confirmImport=true flag is required before writing to PostgreSQL.');
  }
  if (!options.runId || !options.runId.trim()) {
    throw new Error('Explicit migration runId is required.');
  }
}

async function ensureMigrationTrackingTables(client: pg.PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS migration_runs (
      run_id          TEXT PRIMARY KEY,
      source_checksum TEXT NOT NULL,
      schema_version  TEXT NOT NULL,
      tool_version    TEXT NOT NULL,
      status          TEXT NOT NULL CHECK (status IN ('in_progress', 'completed', 'failed', 'rolled_back')),
      imported_counts JSONB NOT NULL DEFAULT '{}'::jsonb,
      error_summary   TEXT,
      started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      completed_at    TIMESTAMPTZ
    );
  `);
  await client.query(`
    CREATE TABLE IF NOT EXISTS migration_run_records (
      run_id      TEXT NOT NULL REFERENCES migration_runs(run_id) ON DELETE CASCADE,
      table_name  TEXT NOT NULL,
      record_pk   TEXT NOT NULL,
      PRIMARY KEY (run_id, table_name, record_pk)
    );
  `);
}

async function insertRowAndTrack(
  client: pg.PoolClient,
  runId: string,
  table: TargetTableName,
  sql: string,
  params: any[],
  pkValue: string
): Promise<void> {
  await client.query(sql, params);
  await client.query(
    `INSERT INTO migration_run_records (run_id, table_name, record_pk) VALUES ($1, $2, $3)`,
    [runId, table, pkValue]
  );
}

export async function runTransactionalImport(
  pool: PoolLike,
  options: ImportOptions
): Promise<ImportReport> {
  assertSafeMigrationOptions(options);

  const { raw, sha256 } = readAndVerifySourceFile(options.sourcePath, options.expectedSha256);
  const validation = validateSourceData(raw, sha256);
  if (!validation.ok) {
    throw new Error(`Source validation failed with ${validation.errorCount} fatal errors.`);
  }

  const dataset: TransformedDataset = transformSourceToPostgres(raw);
  const insertedCounts = {} as Record<TargetTableName, number>;
  for (const t of IMPORT_DEPENDENCY_ORDER) insertedCounts[t] = 0;

  await withTransaction(pool, async (client) => {
    await ensureMigrationTrackingTables(client);

    const existingRun = await client.query(
      'SELECT run_id, source_checksum, status FROM migration_runs WHERE run_id = $1 FOR UPDATE',
      [options.runId]
    );
    if (existingRun.rows.length > 0) {
      const r = existingRun.rows[0];
      if (r.status === 'completed') {
        throw new Error(`Migration run "${options.runId}" already completed; refusing duplicate import.`);
      }
      if (r.source_checksum !== sha256) {
        throw new Error(`Migration run "${options.runId}" checksum mismatch; rollback before retrying.`);
      }
    } else {
      await client.query(
        `INSERT INTO migration_runs (run_id, source_checksum, schema_version, tool_version, status)
         VALUES ($1, $2, $3, $4, 'in_progress')`,
        [options.runId, sha256, EXPECTED_SCHEMA_VERSION, TOOL_VERSION]
      );
    }

    for (const r of dataset.academic_years) {
      await insertRowAndTrack(
        client,
        options.runId,
        'academic_years',
        'INSERT INTO academic_years (id, name, is_current) VALUES ($1, $2, $3)',
        [r.id, r.name, r.is_current],
        r.id
      );
      insertedCounts.academic_years++;
    }

    for (const r of dataset.classes) {
      await insertRowAndTrack(
        client,
        options.runId,
        'classes',
        'INSERT INTO classes (id, name, level, archived) VALUES ($1, $2, $3, $4)',
        [r.id, r.name, r.level, r.archived],
        r.id
      );
      insertedCounts.classes++;
    }

    for (const r of dataset.divisions) {
      await insertRowAndTrack(
        client,
        options.runId,
        'divisions',
        'INSERT INTO divisions (id, class_id, name, room_number, archived) VALUES ($1, $2, $3, $4, $5)',
        [r.id, r.class_id, r.name, r.room_number, r.archived],
        r.id
      );
      insertedCounts.divisions++;
    }

    for (const r of dataset.subjects) {
      await insertRowAndTrack(
        client,
        options.runId,
        'subjects',
        'INSERT INTO subjects (id, name, code, icon) VALUES ($1, $2, $3, $4)',
        [r.id, r.name, r.code, r.icon],
        r.id
      );
      insertedCounts.subjects++;
    }

    for (const r of dataset.class_subjects) {
      await insertRowAndTrack(
        client,
        options.runId,
        'class_subjects',
        'INSERT INTO class_subjects (class_id, subject_id) VALUES ($1, $2)',
        [r.class_id, r.subject_id],
        `${r.class_id}::${r.subject_id}`
      );
      insertedCounts.class_subjects++;
    }

    for (const r of dataset.users) {
      await insertRowAndTrack(
        client,
        options.runId,
        'users',
        `INSERT INTO users (
           id, name, username, email, phone, role, password_hash, must_change_password,
           roll_no, employee_id, class_id, division_id, bonus_points, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
        [
          r.id, r.name, r.username, r.email, r.phone, r.role, r.password_hash, r.must_change_password,
          r.roll_no, r.employee_id, r.class_id, r.division_id, r.bonus_points, r.created_at, r.updated_at,
        ],
        r.id
      );
      insertedCounts.users++;
    }

    for (const r of dataset.parent_children) {
      await insertRowAndTrack(
        client,
        options.runId,
        'parent_children',
        'INSERT INTO parent_children (parent_id, student_id) VALUES ($1, $2)',
        [r.parent_id, r.student_id],
        `${r.parent_id}::${r.student_id}`
      );
      insertedCounts.parent_children++;
    }

    for (const r of dataset.teacher_assignments) {
      const res = await client.query(
        'INSERT INTO teacher_assignments (teacher_id, class_id, division_id, subject_id) VALUES ($1, $2, $3, $4) RETURNING id',
        [r.teacher_id, r.class_id, r.division_id, r.subject_id]
      );
      const rowPk = String(res.rows[0]?.id ?? `${r.teacher_id}::${r.class_id}::${r.subject_id}`);
      await client.query(
        'INSERT INTO migration_run_records (run_id, table_name, record_pk) VALUES ($1, $2, $3)',
        [options.runId, 'teacher_assignments', rowPk]
      );
      insertedCounts.teacher_assignments++;
    }

    for (const r of dataset.question_bank) {
      await insertRowAndTrack(
        client,
        options.runId,
        'question_bank',
        `INSERT INTO question_bank (
           id, text, type, options, correct_answer, tolerance, explanation,
           points, subject_id, class_id, chapter_name, difficulty, teacher_id, image_url, created_at, updated_at
         ) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
        [
          r.id, r.text, r.type, JSON.stringify(r.options),
          r.correct_answer === null ? null : JSON.stringify(r.correct_answer),
          r.tolerance, r.explanation, r.points, r.subject_id, r.class_id, r.chapter_name,
          r.difficulty, r.teacher_id, r.image_url, r.created_at, r.updated_at,
        ],
        r.id
      );
      insertedCounts.question_bank++;
    }

    for (const r of dataset.exams) {
      await insertRowAndTrack(
        client,
        options.runId,
        'exams',
        `INSERT INTO exams (
           id, title, description, subject_id, class_id, division_id, is_all_divisions,
           teacher_id, status, start_time, end_time, duration_minutes, passing_score, total_marks, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
        [
          r.id, r.title, r.description, r.subject_id, r.class_id, r.division_id, r.is_all_divisions,
          r.teacher_id, r.status, r.start_time, r.end_time, r.duration_minutes, r.passing_score,
          r.total_marks, r.created_at, r.updated_at,
        ],
        r.id
      );
      insertedCounts.exams++;
    }

    for (const r of dataset.exam_questions) {
      await insertRowAndTrack(
        client,
        options.runId,
        'exam_questions',
        `INSERT INTO exam_questions (
           id, exam_id, position, text, type, options, correct_answer, tolerance, explanation, points, image_url
         ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11)`,
        [
          r.id, r.exam_id, r.position, r.text, r.type, JSON.stringify(r.options),
          r.correct_answer === null ? null : JSON.stringify(r.correct_answer),
          r.tolerance, r.explanation, r.points, r.image_url,
        ],
        `${r.exam_id}::${r.id}`
      );
      insertedCounts.exam_questions++;
    }

    for (const r of dataset.exam_attempts) {
      await insertRowAndTrack(
        client,
        options.runId,
        'exam_attempts',
        `INSERT INTO exam_attempts (
           id, exam_id, student_id, started_at, completed_at, saved_answers,
           server_violation_count, processed_event_ids, status, rescheduled
         ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb, $9, $10)`,
        [
          r.id, r.exam_id, r.student_id, r.started_at, r.completed_at,
          JSON.stringify(r.saved_answers), r.server_violation_count,
          JSON.stringify(r.processed_event_ids), r.status, r.rescheduled,
        ],
        r.id
      );
      insertedCounts.exam_attempts++;
    }

    for (const r of dataset.submissions) {
      await insertRowAndTrack(
        client,
        options.runId,
        'submissions',
        `INSERT INTO submissions (
           id, exam_id, student_id, class_id, division_id, answers, manual_grades, feedback,
           question_evaluations, score, total_marks, percentage, passed, evaluation_status, status,
           bonus_points_awarded, bonus_points_reversed, cheating_flagged, cheating_details,
           rescheduled, rescheduled_at, rescheduled_by, deleted, idempotency_key, submitted_at, evaluated_by, evaluated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb,
           $9::jsonb, $10, $11, $12, $13, $14, $15,
           $16, $17, $18, $19::jsonb,
           $20, $21, $22, $23, $24, $25, $26, $27
         )`,
        [
          r.id, r.exam_id, r.student_id, r.class_id, r.division_id,
          JSON.stringify(r.answers), JSON.stringify(r.manual_grades), JSON.stringify(r.feedback),
          JSON.stringify(r.question_evaluations), r.score, r.total_marks, r.percentage, r.passed,
          r.evaluation_status, r.status, r.bonus_points_awarded, r.bonus_points_reversed,
          r.cheating_flagged, JSON.stringify(r.cheating_details),
          r.rescheduled, r.rescheduled_at, r.rescheduled_by, r.deleted, r.idempotency_key,
          r.submitted_at, r.evaluated_by, r.evaluated_at,
        ],
        r.id
      );
      insertedCounts.submissions++;
    }

    for (const r of dataset.submission_audits) {
      const res = await client.query(
        `INSERT INTO submission_audits (submission_id, exam_id, student_id, snapshot_payload, archived_reason, archived_at, archived_by)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7) RETURNING audit_id`,
        [r.submission_id, r.exam_id, r.student_id, JSON.stringify(r.snapshot_payload), r.archived_reason, r.archived_at, r.archived_by]
      );
      const pk = String(res.rows[0]?.audit_id ?? r.submission_id);
      await client.query(
        'INSERT INTO migration_run_records (run_id, table_name, record_pk) VALUES ($1, $2, $3)',
        [options.runId, 'submission_audits', pk]
      );
      insertedCounts.submission_audits++;
    }

    for (const r of dataset.login_audits) {
      await insertRowAndTrack(
        client,
        options.runId,
        'login_audits',
        `INSERT INTO login_audits (id, occurred_at, user_id, user_name, role, identifier, ip_address, user_agent, status, failure_reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [r.id, r.occurred_at, r.user_id, r.user_name, r.role, r.identifier, r.ip_address, r.user_agent, r.status, r.failure_reason],
        r.id
      );
      insertedCounts.login_audits++;
    }

    for (const r of dataset.cheating_audits) {
      await insertRowAndTrack(
        client,
        options.runId,
        'cheating_audits',
        `INSERT INTO cheating_audits (
           id, occurred_at, student_id, student_name, student_roll_no, exam_id, exam_title,
           violation_count, action_taken, details, superseded, superseded_at, superseded_reason, exam_deleted
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          r.id, r.occurred_at, r.student_id, r.student_name, r.student_roll_no, r.exam_id, r.exam_title,
          r.violation_count, r.action_taken, r.details, r.superseded, r.superseded_at, r.superseded_reason, r.exam_deleted,
        ],
        r.id
      );
      insertedCounts.cheating_audits++;
    }

    for (const r of dataset.deleted_credential_audits) {
      await insertRowAndTrack(
        client,
        options.runId,
        'deleted_credential_audits',
        `INSERT INTO deleted_credential_audits (id, deleted_at, deleted_user_id, deleted_user_name, role, identifier, deleted_by, reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [r.id, r.deleted_at, r.deleted_user_id, r.deleted_user_name, r.role, r.identifier, r.deleted_by, r.reason],
        r.id
      );
      insertedCounts.deleted_credential_audits++;
    }

    for (const r of dataset.notifications) {
      await insertRowAndTrack(
        client,
        options.runId,
        'notifications',
        `INSERT INTO notifications (
           id, title, message, category, target_role, target_user_id, link_tab, link_id, metadata, event_key, legacy_read_all, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12)`,
        [
          r.id, r.title, r.message, r.category, r.target_role, r.target_user_id, r.link_tab,
          r.link_id, JSON.stringify(r.metadata), r.event_key, r.legacy_read_all, r.created_at,
        ],
        r.id
      );
      insertedCounts.notifications++;
    }

    for (const r of dataset.notification_reads) {
      await insertRowAndTrack(
        client,
        options.runId,
        'notification_reads',
        'INSERT INTO notification_reads (notification_id, user_id) VALUES ($1, $2)',
        [r.notification_id, r.user_id],
        `${r.notification_id}::${r.user_id}`
      );
      insertedCounts.notification_reads++;
    }

    for (const r of dataset.study_materials) {
      await insertRowAndTrack(
        client,
        options.runId,
        'study_materials',
        `INSERT INTO study_materials (id, title, description, subject_id, class_id, division_id, teacher_id, type, url, file_name, file_size, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [r.id, r.title, r.description, r.subject_id, r.class_id, r.division_id, r.teacher_id, r.type, r.url, r.file_name, r.file_size, r.created_at],
        r.id
      );
      insertedCounts.study_materials++;
    }

    for (const r of dataset.support_tickets) {
      await insertRowAndTrack(
        client,
        options.runId,
        'support_tickets',
        `INSERT INTO support_tickets (id, parent_id, student_id, recipient_id, subject, category, message, status, priority, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [r.id, r.parent_id, r.student_id, r.recipient_id, r.subject, r.category, r.message, r.status, r.priority, r.created_at, r.updated_at],
        r.id
      );
      insertedCounts.support_tickets++;
    }

    for (const r of dataset.ticket_replies) {
      await insertRowAndTrack(
        client,
        options.runId,
        'ticket_replies',
        'INSERT INTO ticket_replies (id, ticket_id, sender_id, sender_name, sender_role, message, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [r.id, r.ticket_id, r.sender_id, r.sender_name, r.sender_role, r.message, r.created_at],
        r.id
      );
      insertedCounts.ticket_replies++;
    }

    for (const r of dataset.school_notices) {
      await insertRowAndTrack(
        client,
        options.runId,
        'school_notices',
        `INSERT INTO school_notices (id, title, content, category, target_audience, author_id, author_name, author_role, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [r.id, r.title, r.content, r.category, r.target_audience, r.author_id, r.author_name, r.author_role, r.created_at],
        r.id
      );
      insertedCounts.school_notices++;
    }

    for (const r of dataset.uploaded_files) {
      await insertRowAndTrack(
        client,
        options.runId,
        'uploaded_files',
        'INSERT INTO uploaded_files (filename, uploaded_by, uploader_role, is_private, created_at) VALUES ($1, $2, $3, $4, $5)',
        [r.filename, r.uploaded_by, r.uploader_role, r.is_private, r.created_at],
        r.filename
      );
      insertedCounts.uploaded_files++;
    }

    for (const r of dataset.academic_config) {
      await insertRowAndTrack(
        client,
        options.runId,
        'academic_config',
        `INSERT INTO academic_config (id, test_badges, overall_badges, standing_tiers)
         VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb)`,
        [r.id, JSON.stringify(r.test_badges), JSON.stringify(r.overall_badges), JSON.stringify(r.standing_tiers)],
        r.id
      );
      insertedCounts.academic_config++;
    }

    // Synchronize serial sequences
    await client.query(`SELECT setval('teacher_assignments_id_seq', COALESCE((SELECT MAX(id) FROM teacher_assignments), 1), true)`);
    await client.query(`SELECT setval('submission_audits_audit_id_seq', COALESCE((SELECT MAX(audit_id) FROM submission_audits), 1), true)`);

    await client.query(
      `UPDATE migration_runs
       SET status = 'completed', imported_counts = $1::jsonb, completed_at = NOW()
       WHERE run_id = $2`,
      [JSON.stringify(insertedCounts), options.runId]
    );
  });

  return {
    ok: true,
    runId: options.runId,
    sourceSha256: sha256,
    schemaVersion: EXPECTED_SCHEMA_VERSION,
    toolVersion: TOOL_VERSION,
    status: 'completed',
    insertedCounts,
  };
}
