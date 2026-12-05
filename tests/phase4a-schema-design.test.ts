import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

describe('Phase 4A-1 PostgreSQL Schema & Collection Mapping Static Validation', () => {
  const sqlPath = path.resolve('migrations/postgres/001_initial_schema.sql');
  const docPath = path.resolve('docs/PHASE-4A-DATABASE-DESIGN.md');
  const serverPath = path.resolve('server.ts');

  const sql = fs.readFileSync(sqlPath, 'utf8');
  const doc = fs.readFileSync(docPath, 'utf8');
  const serverSrc = fs.readFileSync(serverPath, 'utf8');

  test('1. DDL defines all 25 normalized tables inside a transaction with balanced parentheses', () => {
    assert.ok(sql.includes('BEGIN;'));
    assert.ok(sql.includes('COMMIT;'));

    const expectedTables = [
      'academic_years',
      'classes',
      'divisions',
      'subjects',
      'class_subjects',
      'users',
      'parent_children',
      'teacher_assignments',
      'question_bank',
      'exams',
      'exam_questions',
      'exam_attempts',
      'submissions',
      'submission_audits',
      'cheating_audits',
      'notifications',
      'notification_reads',
      'school_notices',
      'study_materials',
      'support_tickets',
      'ticket_replies',
      'uploaded_files',
      'login_audits',
      'deleted_credential_audits',
      'academic_config',
    ];

    for (const tbl of expectedTables) {
      assert.match(sql, new RegExp(`CREATE TABLE ${tbl}\\s*\\(`), `Missing CREATE TABLE ${tbl}`);
    }

    const createCount = (sql.match(/CREATE TABLE /g) || []).length;
    assert.equal(createCount, expectedTables.length);

    // Verify balanced parentheses across DDL
    let depth = 0;
    for (const ch of sql) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      assert.ok(depth >= 0, 'Unbalanced closing parenthesis in DDL');
    }
    assert.equal(depth, 0, 'Unbalanced opening parenthesis in DDL');
  });

  test('2. Critical integrity constraints, FKs, and partial unique indexes are present', () => {
    const requiredIndexesAndConstraints = [
      'uq_academic_years_single_current',
      'uq_users_username_lower',
      'uq_users_email_lower',
      'uq_exam_attempts_active',
      'uq_submissions_active_exam_student',
      'uq_submissions_idempotency',
      'uq_notifications_event_recipient',
      'PRIMARY KEY (parent_id, student_id)',
      'PRIMARY KEY (notification_id, user_id)',
      'PRIMARY KEY (exam_id, id)',
      'REFERENCES classes(id)',
      'REFERENCES exams(id)',
      'REFERENCES users(id)',
    ];
    for (const token of requiredIndexesAndConstraints) {
      assert.ok(sql.includes(token), `Missing expected constraint/index: ${token}`);
    }

    // Ensure no credentials or connection strings appear in DDL
    assert.equal(/postgresql:\/\/|Admin@|Teacher@|JWT_SECRET/i.test(sql), false);
  });

  test('3. All 20 persisted keys in server.ts getSystemStatePayload() are documented in PHASE-4A-DATABASE-DESIGN.md', () => {
    const match = serverSrc.match(/function getSystemStatePayload\(\)\s*\{\s*return\s*\{([\s\S]*?)\};\s*\}/);
    assert.ok(match, 'Could not locate getSystemStatePayload() in server.ts');
    const keys = match[1]
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/,$/, ''))
      .filter((l) => l && !l.startsWith('//'));

    assert.equal(keys.length, 20, `Expected 20 persisted keys in getSystemStatePayload(), found ${keys.length}`);
    for (const key of keys) {
      assert.ok(doc.includes(`\`${key}\``), `Persisted collection \`${key}\` missing from docs/PHASE-4A-DATABASE-DESIGN.md`);
    }
  });
});
