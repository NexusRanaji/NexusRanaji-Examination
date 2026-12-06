import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, TestServer } from './helpers/harness.ts';
import {
  buildSyntheticDryRunRoster,
  loadRosterFile,
  runCli,
  validatePhase5Roster,
} from '../scripts/phase5-uat-workflow.ts';

describe('Phase 5 — School UAT Readiness & 200+ Account Capacity', () => {
  let server: TestServer;
  let adminToken: string;
  let teacherToken: string;
  let teacherId: string;
  let studentToken: string;
  let parentToken: string;
  let class10Id: string;
  let class10Name: string;
  let div10Name: string;

  before(async () => {
    server = await startTestServer();
    const adminLogin = await server.login('admin', 'Admin@Nexus2026', 'superadmin');
    adminToken = adminLogin.token;

    const teacherLogin = await server.login('teacher.demo', 'Teacher@Nexus2026', 'teacher');
    teacherToken = teacherLogin.token;
    teacherId = teacherLogin.user.id;

    const studentLogin = await server.login('student.demo', 'Student@Nexus2026', 'student');
    studentToken = studentLogin.token;

    const parentLogin = await server.login('parent.demo', 'Parent@Nexus2026', 'parent');
    parentToken = parentLogin.token;

    const clsRes = await server.request('/api/classes', {
      headers: server.authHeaders(adminToken),
    });
    assert.equal(clsRes.status, 200);
    const classesList = Array.isArray(clsRes.body) ? clsRes.body : clsRes.body.classes || [];
    const cls10 = classesList.find((c: any) => /\b10\b/.test(String(c.name))) || classesList[0];
    assert.ok(cls10, 'Expected at least one class in test DB');
    class10Id = cls10.id;
    class10Name = cls10.name;
    div10Name = cls10.divisions?.[0]?.name || 'Division A';
  });

  after(async () => {
    if (server) await server.stop();
  });

  test('Phase 5 CLI refuses --apply without --school-approval and validates 60 and 210 student dry-run rosters', () => {
    const refused = runCli(['--sample-dry-run', '--apply']);
    assert.equal(refused.exitCode, 1);
    assert.match(refused.summary, /REFUSED/);

    const dry60 = runCli(['--sample-dry-run', '--sample-count', '60']);
    assert.equal(dry60.exitCode, 0);
    const parsed60 = JSON.parse(dry60.summary);
    assert.equal(parsed60.counts.students, 60);
    assert.equal(parsed60.counts.parents, 60);
    assert.deepEqual(parsed60.classesCovered, [4, 5, 6, 7, 8, 9, 10]);

    const dry210 = runCli(['--sample-dry-run', '--sample-count', '210']);
    assert.equal(dry210.exitCode, 0);
    const parsed210 = JSON.parse(dry210.summary);
    assert.equal(parsed210.counts.students, 210);
    assert.equal(parsed210.valid, true);
  });

  test('Phase 5 roster loader parses CSV rosters with BulkCredentialUploadModal headers', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p5-csv-'));
    const csvPath = path.join(tmpDir, 'roster.csv');
    try {
      fs.writeFileSync(
        csvPath,
        [
          'Full Name,Role,Username,Roll Number,Class Name,Division Name,Linked Student Username,Linked Student Roll No',
          'Csv Teacher,teacher,csv.tch1,,,,,',
          'Csv Student,student,csv.stu1,CSV-4-01,Class 4,Division A,,',
          'Csv Parent,parent,csv.par1,,,,csv.stu1,CSV-4-01',
        ].join('\n'),
        'utf-8'
      );
      const entries = loadRosterFile(csvPath);
      assert.equal(entries.length, 3);
      const validation = validatePhase5Roster(entries);
      assert.equal(validation.valid, true);
      assert.deepEqual(validation.classesCovered, [4]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('Phase 5 roster validator rejects unlinked parents and duplicate usernames', () => {
    const roster = buildSyntheticDryRunRoster(4);
    roster.push({
      name: 'Orphan Parent',
      role: 'parent',
      username: 'dryrun.par.orphan',
      linkedStudentUsername: 'does.not.exist',
    });
    const res = validatePhase5Roster(roster);
    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => e.includes('not found among students')));
  });

  test('Bulk provisioning supports 210+ students without 60 or 100/200 cap and links parents cleanly', async () => {
    // Ensure teacher.demo is assigned to class10Id so /api/teacher/roster returns these students
    const classesRes = await server.request('/api/classes', {
      headers: server.authHeaders(adminToken),
    });
    const classesList = Array.isArray(classesRes.body) ? classesRes.body : classesRes.body.classes || [];
    const cls10 = classesList.find((c: any) => c.id === class10Id);
    const subjId = cls10?.subjects?.[0]?.id;
    if (subjId) {
      await server.request('/api/admin/teachers/assign', {
        method: 'POST',
        headers: server.authHeaders(adminToken),
        body: JSON.stringify({ teacherId, classId: class10Id, subjectId: subjId }),
      });
    }

    const bulkUsers: any[] = [];
    for (let i = 1; i <= 210; i++) {
      bulkUsers.push({
        name: `Phase5 Scale Student ${i}`,
        role: 'student',
        username: `p5.scale.stu.${i}`,
        rollNo: `P5-SCALE-${i}`,
        className: class10Name,
        divisionName: div10Name,
        password: 'ScalePass#2026',
      });
    }
    bulkUsers.push({
      name: 'Phase5 Linked Parent 1',
      role: 'parent',
      username: 'p5.scale.par.1',
      linkedStudentUsername: 'p5.scale.stu.1',
      password: 'ScalePass#2026',
    });

    const bulkRes = await server.request('/api/admin/credentials/bulk', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({ users: bulkUsers }),
    });
    assert.equal(bulkRes.status, 201);
    assert.equal(bulkRes.body.importedCount, 211);

    const createdParent = bulkRes.body.users.find((u: any) => u.username === 'p5.scale.par.1');
    const createdStu1 = bulkRes.body.users.find((u: any) => u.username === 'p5.scale.stu.1');
    const createdStu2 = bulkRes.body.users.find((u: any) => u.username === 'p5.scale.stu.2');
    assert.ok(createdParent && createdStu1 && createdStu2);
    assert.ok(
      Array.isArray(createdParent.childrenIds) && createdParent.childrenIds.includes(createdStu1.id),
      'Parent should be linked to student 1 during bulk import'
    );

    // Admin directory must return >200 students without truncation
    const dirRes = await server.request('/api/admin/credentials', {
      headers: server.authHeaders(adminToken),
    });
    assert.equal(dirRes.status, 200);
    const scaleStudentsInDir = (dirRes.body.users || []).filter((u: any) =>
      String(u.username).startsWith('p5.scale.stu.')
    );
    assert.equal(scaleStudentsInDir.length, 210);

    // Teacher roster must return >100 students (previously capped at 100)
    const rosterRes = await server.request(`/api/teacher/roster?teacherId=${teacherId}&limit=5000`, {
      headers: server.authHeaders(teacherToken),
    });
    assert.equal(rosterRes.status, 200);
    assert.ok(rosterRes.body.pagination.limit <= 2000, 'Teacher roster limit must remain bounded <= 2000');
    const scaleStudentsInRoster = (rosterRes.body.students || []).filter((u: any) =>
      String(u.username).startsWith('p5.scale.stu.')
    );
    assert.equal(scaleStudentsInRoster.length, 210);

    // Cross-batch parent linking via linkedStudentRollNo
    const crossBatchParentRes = await server.request('/api/admin/credentials/bulk', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        users: [
          {
            name: 'Phase5 Cross-Batch Parent 2',
            role: 'parent',
            username: 'p5.scale.par.2',
            linkedStudentRollNo: 'P5-SCALE-2',
            password: 'ScalePass#2026',
          },
        ],
      }),
    });
    assert.equal(crossBatchParentRes.status, 201);
    const parent2 = crossBatchParentRes.body.users[0];
    assert.ok(
      Array.isArray(parent2.childrenIds) && parent2.childrenIds.includes(createdStu2.id),
      'Cross-batch parent should link to student 2 via rollNo'
    );

    // Linked parent can view linked child's results and is blocked (403) from unlinked child's results
    const newParentLogin = await server.login('p5.scale.par.1', 'ScalePass#2026', 'parent');
    const ownChildRes = await server.request(`/api/parent/child/${createdStu1.id}/results`, {
      headers: server.authHeaders(newParentLogin.token),
    });
    assert.equal(ownChildRes.status, 200);

    const otherChildRes = await server.request(`/api/parent/child/${createdStu2.id}/results`, {
      headers: server.authHeaders(newParentLogin.token),
    });
    assert.equal(otherChildRes.status, 403);
  });

  test('Teacher exams and question-bank HTTP pagination stays bounded <= 200', async () => {
    const examsRes = await server.request('/api/teacher/exams?limit=5000', {
      headers: server.authHeaders(teacherToken),
    });
    assert.equal(examsRes.status, 200);
    if (examsRes.body.pagination?.limit !== undefined) {
      assert.ok(examsRes.body.pagination.limit <= 200, 'Exams HTTP pagination limit must stay <= 200');
    }

    const qbRes = await server.request('/api/teacher/question-bank?limit=5000', {
      headers: server.authHeaders(teacherToken),
    });
    assert.equal(qbRes.status, 200);
    if (qbRes.body.pagination?.limit !== undefined) {
      assert.ok(qbRes.body.pagination.limit <= 200, 'Question bank HTTP pagination limit must stay <= 200');
    }
  });

  test('RBAC blocks student and parent from bulk provisioning and teacher roster', async () => {
    const stuBulk = await server.request('/api/admin/credentials/bulk', {
      method: 'POST',
      headers: server.authHeaders(studentToken),
      body: JSON.stringify({ users: [{ name: 'Unauthorized', role: 'student' }] }),
    });
    assert.equal(stuBulk.status, 403);

    const parRoster = await server.request('/api/teacher/roster', {
      headers: server.authHeaders(parentToken),
    });
    assert.equal(parRoster.status, 403);
  });

  test('Bulk provisioning keeps event loop responsive for /livez and preserves cost-12 bcrypt login compatibility', async () => {
    const batch = Array.from({ length: 5 }, (_, idx) => ({
      name: `Async Hash Student ${idx + 1}`,
      role: 'student',
      username: `p5.async.stu.${idx + 1}`,
      rollNo: `P5-ASYNC-${idx + 1}`,
      className: class10Name,
      divisionName: div10Name,
      password: 'AsyncPass#2026',
    }));

    const bulkPromise = server.request('/api/admin/credentials/bulk', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({ users: batch }),
    });

    // Probe /livez while async bcrypt.hash(12) is running to confirm event loop is not blocked
    const livezRes = await server.request('/livez');
    assert.equal(livezRes.status, 200);

    const bulkRes = await bulkPromise;
    assert.equal(bulkRes.status, 201);
    assert.equal(bulkRes.body.importedCount, 5);

    const loginRes = await server.login('p5.async.stu.1', 'AsyncPass#2026', 'student');
    assert.equal(loginRes.user.username, 'p5.async.stu.1');
  });
});
