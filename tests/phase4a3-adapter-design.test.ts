import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

describe('Phase 4A-3 Repository & Adapter Design Verification', () => {
  const adapterDoc = fs.readFileSync(path.resolve('docs/PHASE-4A-3-REPOSITORY-ADAPTER-DESIGN.md'), 'utf8');
  const mappingDoc = fs.readFileSync(path.resolve('docs/PHASE-4A-3-MIGRATION-MAPPING.md'), 'utf8');
  const sql = fs.readFileSync(path.resolve('migrations/postgres/001_initial_schema.sql'), 'utf8');
  const serverSrc = fs.readFileSync(path.resolve('server.ts'), 'utf8');

  test('1. All 20 persisted collections from getSystemStatePayload() and all 25 PostgreSQL tables are mapped', () => {
    const match = serverSrc.match(/function getSystemStatePayload\(\)\s*\{\s*return\s*\{([\s\S]*?)\};\s*\}/);
    assert.ok(match, 'getSystemStatePayload() must exist in server.ts');
    const keys = match[1]
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/,$/, ''))
      .filter((l) => l && !l.startsWith('//'));
    assert.equal(keys.length, 20);
    for (const k of keys) {
      assert.ok(mappingDoc.includes(`\`${k}\``), `Missing collection \`${k}\` in migration mapping`);
    }

    const tables = [...sql.matchAll(/CREATE TABLE (\w+)\s*\(/g)].map((m) => m[1]);
    assert.equal(tables.length, 25);
    for (const tbl of tables) {
      assert.ok(mappingDoc.includes(`\`${tbl}\``), `Missing table \`${tbl}\` in migration mapping`);
    }
  });

  test('2. Expanded relational tables and runtime-only exclusions are explicitly documented', () => {
    const expandedTables = [
      'parent_children',
      'teacher_assignments',
      'exam_questions',
      'notification_reads',
      'ticket_replies',
    ];
    for (const tbl of expandedTables) {
      assert.ok(mappingDoc.includes(`\`${tbl}\``), `Missing expanded table ${tbl}`);
      assert.ok(sql.includes(`CREATE TABLE ${tbl}`), `Missing DDL for expanded table ${tbl}`);
    }

    const runtimeOnly = ['loginRateLimits', 'aiThreads', 'GeminiServicePool'];
    for (const item of runtimeOnly) {
      assert.ok(adapterDoc.includes(item), `Runtime-only structure ${item} must be documented as excluded`);
      assert.ok(mappingDoc.includes(item), `Runtime-only structure ${item} must be listed in migration exclusions`);
    }
  });

  test('3. Nullable division_id semantics, JSONB fields, and transaction/idempotency/bonus rules are covered', () => {
    // Nullable division_id in exams and teacher_assignments
    assert.ok(sql.includes('division_id       TEXT REFERENCES divisions(id)'));
    assert.ok(sql.includes('is_all_divisions  BOOLEAN NOT NULL DEFAULT FALSE'));
    assert.ok(sql.includes('uq_teacher_assignments_scope'));
    assert.ok(adapterDoc.includes('is_all_divisions = TRUE, division_id = NULL'));

    // Submission idempotency & exact-once bonus reversal
    assert.ok(sql.includes('uq_submissions_active_exam_student'));
    assert.ok(sql.includes('uq_submissions_idempotency'));
    assert.ok(sql.includes('bonus_points_reversed BOOLEAN NOT NULL DEFAULT FALSE'));
    assert.ok(adapterDoc.includes('reverseSubmissionBonusPointsOnce'));

    // Notification read state & rollback/failure handling
    assert.ok(sql.includes('CREATE TABLE notification_reads'));
    assert.ok(sql.includes('legacy_read_all  BOOLEAN NOT NULL DEFAULT FALSE'));
    assert.ok(adapterDoc.includes('withTransaction'));
    assert.ok(adapterDoc.includes('ROLLBACK'));
    assert.ok(mappingDoc.includes('SHA-256'));
  });

  test('4. Adapter design documents do not contain real credentials or secrets', () => {
    const combined = adapterDoc + '\n' + mappingDoc;
    assert.equal(/postgresql:\/\/[^\s]+:[^\s]+@/.test(combined), false);
    assert.equal(/Admin@Nexus2026|Teacher@Nexus2026|UatAdm!/.test(combined), false);
  });
});
