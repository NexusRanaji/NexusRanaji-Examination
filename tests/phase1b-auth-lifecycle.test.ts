import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startTestServer, TestServer } from './helpers/harness.ts';

async function readDbJson(dbPath: string): Promise<any> {
  for (let i = 0; i < 10; i++) {
    try {
      const raw = fs.readFileSync(dbPath, 'utf-8');
      if (raw.trim().length > 0) return JSON.parse(raw);
    } catch {
      // retry briefly if atomic rename is in flight
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return JSON.parse(fs.readFileSync(dbPath, 'utf-8'));
}

describe('Phase 1B Authentication & Account Lifecycle Suite', () => {
  let server: TestServer;
  let adminToken: string;
  let teacherToken: string;

  before(async () => {
    server = await startTestServer({ DATABASE_URL: '' });
    adminToken = (await server.login('admin', 'Admin@Nexus2026', 'superadmin')).token;
    teacherToken = (await server.login('teacher.demo', 'Teacher@Nexus2026', 'teacher')).token;
  });

  after(async () => {
    if (server) await server.stop();
  });

  // =========================================================================
  // 1. STRICT PORTAL-SPECIFIC LOGIN & ROLE ISOLATION
  // =========================================================================

  test('P1B-LOGIN-1: Missing, null, empty, non-string, and invalid expectedRole return 400', async () => {
    const invalidPayloads = [
      { identifier: 'admin', password: 'Admin@Nexus2026' },
      { identifier: 'admin', password: 'Admin@Nexus2026', expectedRole: null },
      { identifier: 'admin', password: 'Admin@Nexus2026', expectedRole: '' },
      { identifier: 'admin', password: 'Admin@Nexus2026', expectedRole: 123 },
      { identifier: 'admin', password: 'Admin@Nexus2026', expectedRole: ['superadmin'] },
      { identifier: 'admin', password: 'Admin@Nexus2026', expectedRole: 'admin' },
      { identifier: 'admin', password: 'Admin@Nexus2026', expectedRole: 'STUDENT' },
      { identifier: 'admin', password: 'Admin@Nexus2026', expectedRole: 'guest' },
    ];

    for (const payload of invalidPayloads) {
      const res = await server.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(res.status, 400, `Payload ${JSON.stringify(payload)} must return 400`);
    }
  });

  test('P1B-LOGIN-2: Valid role logins succeed for all four portals', async () => {
    const cases = [
      { identifier: 'student.demo', password: 'Student@Nexus2026', expectedRole: 'student' },
      { identifier: 'parent.demo', password: 'Parent@Nexus2026', expectedRole: 'parent' },
      { identifier: 'teacher.demo', password: 'Teacher@Nexus2026', expectedRole: 'teacher' },
      { identifier: 'admin', password: 'Admin@Nexus2026', expectedRole: 'superadmin' },
    ];

    for (const c of cases) {
      const res = await server.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(c),
      });
      assert.equal(res.status, 200, `${c.expectedRole} login must succeed`);
      assert.equal(res.body.user.role, c.expectedRole);
      assert.ok(res.body.token);
    }
  });

  test('P1B-LOGIN-3: Wrong portal fails identically to wrong password without revealing password validity', async () => {
    const rightPasswordWrongPortal = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        identifier: 'admin',
        password: 'Admin@Nexus2026',
        expectedRole: 'student',
      }),
    });

    const wrongPasswordWrongPortal = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        identifier: 'admin',
        password: 'CompletelyWrongPassword!',
        expectedRole: 'student',
      }),
    });

    assert.equal(rightPasswordWrongPortal.status, 401);
    assert.equal(wrongPasswordWrongPortal.status, 401);
    assert.equal(rightPasswordWrongPortal.body.error, wrongPasswordWrongPortal.body.error);
    assert.equal(rightPasswordWrongPortal.body.error, 'Invalid institutional credentials');
  });

  test('P1B-LOGIN-4: /api/auth/student/login accepts only student and /api/auth/faculty/login accepts only teacher', async () => {
    // Student endpoint
    const studOk = await server.request('/api/auth/student/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'student.demo', password: 'Student@Nexus2026' }),
    });
    assert.equal(studOk.status, 200);
    assert.equal(studOk.body.user.role, 'student');

    for (const bad of [
      { identifier: 'teacher.demo', password: 'Teacher@Nexus2026' },
      { identifier: 'parent.demo', password: 'Parent@Nexus2026' },
      { identifier: 'admin', password: 'Admin@Nexus2026' },
    ]) {
      const res = await server.request('/api/auth/student/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bad),
      });
      assert.equal(res.status, 401, `${bad.identifier} must not authenticate on /api/auth/student/login`);
    }

    const studConflictRole = await server.request('/api/auth/student/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'student.demo', password: 'Student@Nexus2026', expectedRole: 'teacher' }),
    });
    assert.equal(studConflictRole.status, 400);

    // Faculty endpoint
    const facOk = await server.request('/api/auth/faculty/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'teacher.demo', password: 'Teacher@Nexus2026' }),
    });
    assert.equal(facOk.status, 200);
    assert.equal(facOk.body.user.role, 'teacher');

    for (const bad of [
      { identifier: 'student.demo', password: 'Student@Nexus2026' },
      { identifier: 'parent.demo', password: 'Parent@Nexus2026' },
      { identifier: 'admin', password: 'Admin@Nexus2026' },
    ]) {
      const res = await server.request('/api/auth/faculty/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bad),
      });
      assert.equal(res.status, 401, `${bad.identifier} must not authenticate on /api/auth/faculty/login`);
    }
  });

  test('P1B-LOGIN-5: Parent and student sharing a phone number can each log in on their own portal across Indian formats', async () => {
    // Both parent.demo and student.demo share +91 98201 44521 in seed data
    for (const phoneFmt of ['9820144521', '09820144521', '+91 98201 44521']) {
      const studRes = await server.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: phoneFmt, password: 'Student@Nexus2026', expectedRole: 'student' }),
      });
      assert.equal(studRes.status, 200, `Student login with ${phoneFmt} must succeed`);
      assert.equal(studRes.body.user.username, 'student.demo');

      const parRes = await server.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: phoneFmt, password: 'Parent@Nexus2026', expectedRole: 'parent' }),
      });
      assert.equal(parRes.status, 200, `Parent login with ${phoneFmt} must succeed`);
      assert.equal(parRes.body.user.username, 'parent.demo');
    }

    // Ambiguous partial name substring must not authenticate
    const partialNameRes = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'Demo St', password: 'Student@Nexus2026', expectedRole: 'student' }),
    });
    assert.equal(partialNameRes.status, 401);
  });

  test('P1B-LOGIN-6: Identifier aliases and formatted phone variants cannot bypass login rate limiting', async () => {
    // Use an isolated server so rate-limit state does not affect other tests
    const rlServer = await startTestServer({ DATABASE_URL: '' });
    try {
      const rotatedAliases = ['student', 'rohan', 'aarav', 'student.demo', '9820144521'];
      for (let i = 0; i < rotatedAliases.length; i++) {
        const res = await rlServer.request('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            identifier: rotatedAliases[i],
            password: 'WrongPassword#999',
            expectedRole: 'student',
          }),
        });
        assert.equal(res.status, 401, `Attempt ${i + 1} (${rotatedAliases[i]}) should be 401`);
      }

      // 6th attempt using another format/alias must be rate-limited (429)
      const sixth = await rlServer.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          identifier: '+91 98201 44521',
          password: 'WrongPassword#999',
          expectedRole: 'student',
        }),
      });
      assert.equal(sixth.status, 429, 'Rotating aliases/phone formats must hit shared 429 rate limit');
    } finally {
      await rlServer.stop();
    }
  });

  // =========================================================================
  // 2. PHONE NORMALIZATION, PARENT LINKING & CREDENTIAL DELIVERY
  // =========================================================================

  test('P1B-PARENT-1: All three Indian phone formats normalize identically, 7-digit substrings fail, and existing parent is reused without password reset', async () => {
    const ts = Date.now();
    // Create first student with parent (+91 98765 43210)
    const firstRes = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `Sibling One ${ts}`,
        role: 'student',
        classId: 'cls-10',
        divisionId: 'div-10a',
        rollNo: `S1-${ts.toString().slice(-4)}`,
        parentName: 'Mrs. Kavita Rao',
        parentPhone: '+91 98765 43210',
      }),
    });
    assert.equal(firstRes.status, 201);
    assert.ok(firstRes.body.parent, 'Admin student creation must return created parent public info');
    assert.ok(firstRes.body.parentTemporaryPassword, 'Admin student creation must return one-time parentTemporaryPassword');
    assert.equal(firstRes.body.parent.password, undefined);
    assert.equal(firstRes.body.parent.rawPassword, undefined);

    const parentId = firstRes.body.parent.id;
    const parentUname = firstRes.body.parent.username;
    const parentTempPass = firstRes.body.parentTemporaryPassword;

    const dbAfterFirst = await readDbJson(server.dbPath);
    const savedParent = dbAfterFirst.users.find((u: any) => u.id === parentId);
    assert.ok(savedParent);
    assert.equal('rawPassword' in savedParent, false);
    assert.equal(savedParent.mustChangePassword, true);
    const parentHashBefore = savedParent.password;

    // Auto-created parent can log in with returned temporary password
    const parLogin = await server.login(parentUname, parentTempPass, 'parent');
    assert.equal(parLogin.user.id, parentId);
    assert.equal(parLogin.user.mustChangePassword, true);

    // 7-digit substring must be rejected with 400 and NEVER match Mrs. Kavita Rao
    const substringRes = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `Unrelated Substring ${ts}`,
        role: 'student',
        classId: 'cls-10',
        divisionId: 'div-10a',
        rollNo: `SUB-${ts.toString().slice(-4)}`,
        parentName: 'Substring Attempt',
        parentPhone: '7654321',
      }),
    });
    assert.equal(substringRes.status, 400);

    // Create second sibling with 0-prefixed format (09876543210) -> reuses same parent, no new password
    const secondRes = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `Sibling Two ${ts}`,
        role: 'student',
        classId: 'cls-10',
        divisionId: 'div-10a',
        rollNo: `S2-${ts.toString().slice(-4)}`,
        parentName: 'Mrs. Kavita Rao',
        parentPhone: '09876543210',
      }),
    });
    assert.equal(secondRes.status, 201);
    assert.equal(secondRes.body.parent.id, parentId);
    assert.equal(secondRes.body.parentTemporaryPassword, undefined, 'Reused parent must not reset or return a password');

    // Teacher creates third sibling with bare 10-digit format (9876543210) -> reuses same parent
    const thirdRes = await server.request('/api/teacher/students', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        name: `Sibling Three ${ts}`,
        phone: '9876543211',
        classId: 'cls-10',
        divisionId: 'div-10a',
        parentName: 'Mrs. Kavita Rao',
        parentPhone: '9876543210',
      }),
    });
    assert.equal(thirdRes.status, 201);
    assert.equal(thirdRes.body.parent.id, parentId);
    assert.equal(thirdRes.body.parentTemporaryPassword, undefined, 'Teacher reuse must not reset or disclose password');

    // Verify parent hash is unchanged and no duplicate parent was created
    const dbAfterThird = await readDbJson(server.dbPath);
    const matchingParents = dbAfterThird.users.filter((u: any) => u.role === 'parent' && u.id === parentId);
    assert.equal(matchingParents.length, 1);
    assert.equal(matchingParents[0].password, parentHashBefore);
    assert.equal(matchingParents[0].childrenIds.length, 3);
  });

  test('P1B-PARENT-2: Invalid parentId, non-parent ID, partial parent info, and ambiguous phone matches are rejected', async () => {
    const ts = Date.now();
    // 1. Nonexistent parentId -> 404
    const badIdAdmin = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `Bad ParentId ${ts}`,
        role: 'student',
        classId: 'cls-10',
        divisionId: 'div-10a',
        rollNo: `BP1-${ts.toString().slice(-4)}`,
        parentId: 'usr-parent-does-not-exist',
      }),
    });
    assert.equal(badIdAdmin.status, 404);

    // 2. Non-parent ID (student ID passed as parentId) -> 400
    const nonParentAdmin = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `Non ParentId ${ts}`,
        role: 'student',
        classId: 'cls-10',
        divisionId: 'div-10a',
        rollNo: `NP1-${ts.toString().slice(-4)}`,
        parentId: 'usr-student-demo',
      }),
    });
    assert.equal(nonParentAdmin.status, 400);

    const nonParentTeacher = await server.request('/api/teacher/students', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        name: `Teacher Non ParentId ${ts}`,
        phone: '9800112233',
        classId: 'cls-10',
        divisionId: 'div-10a',
        existingParentId: 'usr-teacher-demo',
      }),
    });
    assert.equal(nonParentTeacher.status, 400);

    // 3. Partial parent info (name only / phone only) -> 400
    const nameOnly = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `Name Only ${ts}`,
        role: 'student',
        classId: 'cls-10',
        divisionId: 'div-10a',
        rollNo: `NO1-${ts.toString().slice(-4)}`,
        parentName: 'Only Name Provided',
      }),
    });
    assert.equal(nameOnly.status, 400);

    const phoneOnly = await server.request('/api/teacher/students', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        name: `Phone Only ${ts}`,
        phone: '9800112244',
        classId: 'cls-10',
        divisionId: 'div-10a',
        parentPhone: '9800112255',
      }),
    });
    assert.equal(phoneOnly.status, 400);

    // 4. Linking existing valid parent by parentId succeeds without generating password
    const validLink = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `Valid Linked ${ts}`,
        role: 'student',
        classId: 'cls-10',
        divisionId: 'div-10a',
        rollNo: `VL1-${ts.toString().slice(-4)}`,
        parentId: 'usr-parent-demo',
      }),
    });
    assert.equal(validLink.status, 201);
    assert.equal(validLink.body.parent.id, 'usr-parent-demo');
    assert.equal(validLink.body.parentTemporaryPassword, undefined);

    // 5. Ambiguous phone match in isolated DB -> rejected with 409
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-ambig-'));
    const ambigDbPath = path.join(tempDir, 'ambig_db.json');
    const baseDb = await readDbJson(server.dbPath);
    baseDb.users.push(
      {
        id: 'usr-parent-ambig-1',
        name: 'Ambiguous Parent 1',
        role: 'parent',
        phone: '+91 97777 66666',
        username: 'parent.ambig1',
        password: baseDb.users[0].password,
        childrenIds: [],
      },
      {
        id: 'usr-parent-ambig-2',
        name: 'Ambiguous Parent 2',
        role: 'parent',
        phone: '09777766666',
        username: 'parent.ambig2',
        password: baseDb.users[0].password,
        childrenIds: [],
      }
    );
    fs.writeFileSync(ambigDbPath, JSON.stringify(baseDb, null, 2), 'utf-8');
    const ambigServer = await startTestServer({ DB_FILE: ambigDbPath, DATABASE_URL: '' });
    try {
      const ambigAdmin = (await ambigServer.login('admin', 'Admin@Nexus2026', 'superadmin')).token;
      const ambigRes = await ambigServer.request('/api/admin/create-credential', {
        method: 'POST',
        headers: ambigServer.authHeaders(ambigAdmin),
        body: JSON.stringify({
          name: 'Ambiguous Child',
          role: 'student',
          classId: 'cls-10',
          divisionId: 'div-10a',
          rollNo: 'AMB-01',
          parentName: 'Some Parent',
          parentPhone: '9777766666',
        }),
      });
      assert.equal(ambigRes.status, 409);
    } finally {
      await ambigServer.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('P1B-PARENT-3: Teacher parent creation prevents duplicate accounts across Indian phone formats & keeps credentials transient', async () => {
    const ts = Date.now();
    const createPar = await server.request('/api/teacher/parents', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        name: `Teacher Created Parent ${ts}`,
        phone: '+91 96666 55555',
        studentIds: ['usr-student-demo'],
      }),
    });
    assert.equal(createPar.status, 201);
    assert.ok(createPar.body.temporaryPassword);
    assert.equal(createPar.body.parent.mustChangePassword, true);
    assert.equal(createPar.body.parent.password, undefined);
    assert.equal(createPar.body.parent.rawPassword, undefined);

    // Attempting to register another parent with same number in 0-prefixed format -> 409
    const dupPhone = await server.request('/api/teacher/parents', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        name: `Duplicate Phone Parent ${ts}`,
        phone: '09666655555',
        studentIds: ['usr-student-demo'],
      }),
    });
    assert.equal(dupPhone.status, 409);

    // Roster & admin directory never return temporary password
    const rosterRes = await server.request('/api/teacher/roster', { headers: server.authHeaders(teacherToken) });
    assert.equal(rosterRes.status, 200);
    const listedParent = rosterRes.body.parents.find((p: any) => p.id === createPar.body.parent.id);
    assert.ok(listedParent);
    assert.equal(listedParent.password, undefined);
    assert.equal(listedParent.rawPassword, undefined);
    assert.equal(listedParent.temporaryPassword, undefined);
  });

  // =========================================================================
  // 3. MANDATORY FIRST-LOGIN PASSWORD CHANGE (mustChangePassword)
  // =========================================================================

  test('P1B-PWD-1: Generated/reset accounts require password change, block operational APIs with 403 PASSWORD_CHANGE_REQUIRED, allow /me and unlock after change', async () => {
    const ts = Date.now();
    const dbBefore = await readDbJson(server.dbPath);
    const adminHashBefore = dbBefore.users.find((u: any) => u.username === 'admin').password;

    // 1. Admin creates student with system-generated temporary password
    const studCreate = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `MustChange Student ${ts}`,
        role: 'student',
        classId: 'cls-10',
        divisionId: 'div-10a',
        rollNo: `MC-${ts.toString().slice(-4)}`,
      }),
    });
    assert.equal(studCreate.status, 201);
    assert.equal(studCreate.body.user.mustChangePassword, true);

    const studSession = await server.login(studCreate.body.username, studCreate.body.temporaryPassword, 'student');
    assert.equal(studSession.user.mustChangePassword, true);

    // /api/auth/me must remain accessible
    const meAllowed = await server.request('/api/auth/me', { headers: server.authHeaders(studSession.token) });
    assert.equal(meAllowed.status, 200);
    assert.equal(meAllowed.body.user.mustChangePassword, true);

    // Operational APIs must be blocked with 403 PASSWORD_CHANGE_REQUIRED
    for (const blockedEp of ['/api/student/exams', '/api/student/profile', '/api/notifications', '/api/notices']) {
      const blocked = await server.request(blockedEp, { headers: server.authHeaders(studSession.token) });
      assert.equal(blocked.status, 403, `${blockedEp} must return 403 when mustChangePassword is true`);
      assert.equal(blocked.body.code, 'PASSWORD_CHANGE_REQUIRED');
    }

    // Complete mandatory password change
    const newPass = 'StudentPermanent#2026!';
    const changeRes = await server.request('/api/auth/change-password', {
      method: 'POST',
      headers: server.authHeaders(studSession.token),
      body: JSON.stringify({
        currentPassword: studCreate.body.temporaryPassword,
        newPassword: newPass,
      }),
    });
    assert.equal(changeRes.status, 200);
    assert.equal(changeRes.body.user.mustChangePassword, false);

    // Operational APIs immediately become accessible
    const examsAfter = await server.request('/api/student/exams', { headers: server.authHeaders(studSession.token) });
    assert.equal(examsAfter.status, 200);

    // 2. Bulk-created account without custom password also requires password change
    const bulkRes = await server.request('/api/admin/credentials/bulk', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        users: [
          {
            name: `Bulk MustChange ${ts}`,
            role: 'student',
            classId: 'cls-10',
            divisionId: 'div-10a',
            rollNo: `BMC-${ts.toString().slice(-4)}`,
          },
        ],
      }),
    });
    assert.equal(bulkRes.status, 201);
    assert.equal(bulkRes.body.users[0].mustChangePassword, true);
    const bulkSession = await server.login(bulkRes.body.users[0].username, bulkRes.body.users[0].temporaryPassword, 'student');
    const bulkBlocked = await server.request('/api/student/exams', { headers: server.authHeaders(bulkSession.token) });
    assert.equal(bulkBlocked.status, 403);
    assert.equal(bulkBlocked.body.code, 'PASSWORD_CHANGE_REQUIRED');

    // 3. Reset-password account is blocked until password changed
    const rstRes = await server.request(`/api/admin/credentials/${studCreate.body.user.id}/reset-password`, {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({}),
    });
    assert.equal(rstRes.status, 200);
    assert.equal(rstRes.body.user.mustChangePassword, true);
    const rstBlocked = await server.request('/api/student/exams', { headers: server.authHeaders(studSession.token) });
    assert.equal(rstBlocked.status, 403);
    assert.equal(rstBlocked.body.code, 'PASSWORD_CHANGE_REQUIRED');

    // Verify existing admin hash was never touched
    const dbAfter = await readDbJson(server.dbPath);
    assert.equal(dbAfter.users.find((u: any) => u.username === 'admin').password, adminHashBefore);
  });

  // =========================================================================
  // 4. COLLISION-RESISTANT IDS & USERNAMES
  // =========================================================================

  test('P1B-UNIQ-1: Rapid concurrent creation yields distinct UUID-based IDs & unique usernames, including non-ASCII/empty names, and 409 on conflicts', async () => {
    const ts = Date.now();

    // Concurrent creation of students with non-ASCII / punctuation-only names
    const payloads = [
      { name: 'आरव शर्मा', role: 'student', classId: 'cls-10', divisionId: 'div-10a', rollNo: `NC1-${ts}` },
      { name: '!!!@@@', role: 'student', classId: 'cls-10', divisionId: 'div-10a', rollNo: `NC2-${ts}` },
      { name: 'आरव शर्मा', role: 'student', classId: 'cls-10', divisionId: 'div-10a', rollNo: `NC3-${ts}` },
      { name: 'Same Name', role: 'student', classId: 'cls-10', divisionId: 'div-10a', rollNo: `NC4-${ts}`, parentName: '@@@', parentPhone: '9555511111' },
      { name: 'Same Name', role: 'student', classId: 'cls-10', divisionId: 'div-10a', rollNo: `NC5-${ts}`, parentName: 'श्री राजेश', parentPhone: '9555522222' },
    ];

    const responses = await Promise.all(
      payloads.map((body) =>
        server.request('/api/admin/create-credential', {
          method: 'POST',
          headers: server.authHeaders(adminToken),
          body: JSON.stringify(body),
        })
      )
    );

    const ids = new Set<string>();
    const usernames = new Set<string>();
    for (const r of responses) {
      assert.equal(r.status, 201, `Concurrent creation failed: ${JSON.stringify(r.body)}`);
      assert.ok(r.body.user.id.length > 14, 'ID must use UUID-length random suffix rather than 5-digit timestamp');
      assert.ok(r.body.user.username && !r.body.user.username.endsWith('.'), `Username must not end bare: ${r.body.user.username}`);
      ids.add(r.body.user.id);
      usernames.add(r.body.user.username.toLowerCase());
      if (r.body.parent) {
        assert.ok(r.body.parent.username && !r.body.parent.username.endsWith('.'), `Parent username must not end bare: ${r.body.parent.username}`);
        ids.add(r.body.parent.id);
        usernames.add(r.body.parent.username.toLowerCase());
      }
    }
    assert.equal(ids.size, 7, 'All 5 students and 2 parents must have distinct IDs');
    assert.equal(usernames.size, 7, 'All 5 students and 2 parents must have distinct usernames');

    // Duplicate username/email checks on teacher routes and admin edit
    const u1 = responses[0].body.user;
    const u2 = responses[1].body.user;
    const dupTeacherStud = await server.request('/api/teacher/students', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        name: 'Dup Username Test',
        phone: '9555533333',
        classId: 'cls-10',
        divisionId: 'div-10a',
        username: u1.username,
      }),
    });
    assert.equal(dupTeacherStud.status, 409);

    // Admin edit: keeping own username/email succeeds; colliding with another user's username/email returns 409
    const selfEdit = await server.request(`/api/admin/credentials/${u1.id}`, {
      method: 'PUT',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        username: u1.username,
        email: `unique.${ts}@nexusrana.edu`,
      }),
    });
    assert.equal(selfEdit.status, 200);

    const dupUsernameEdit = await server.request(`/api/admin/credentials/${u2.id}`, {
      method: 'PUT',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({ username: u1.username.toUpperCase() }),
    });
    assert.equal(dupUsernameEdit.status, 409);

    const dupEmailEdit = await server.request(`/api/admin/credentials/${u2.id}`, {
      method: 'PUT',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({ email: `UNIQUE.${ts}@nexusrana.edu` }),
    });
    assert.equal(dupEmailEdit.status, 409);

    // Verify DB file remained valid JSON with zero rawPassword fields
    const finalDb = await readDbJson(server.dbPath);
    assert.equal(finalDb.users.every((u: any) => !('rawPassword' in u)), true);
  });

  // =========================================================================
  // 5. PHASE 1B CORRECTION PASS — BULK, TEACHER EDIT & EMAIL UNIQUENESS
  // =========================================================================

  test('P1B-CORR-1: Bulk custom password minimum length, parentId validation, and parent.childrenIds sync', async () => {
    const ts = Date.now();

    // 1. Short custom password (< 8 chars), invalid parentId, and non-parent parentId are rejected without creation
    const invalidBulk = await server.request('/api/admin/credentials/bulk', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        users: [
          {
            name: `Short Pwd ${ts}`,
            role: 'student',
            classId: 'cls-10',
            divisionId: 'div-10a',
            rollNo: `SP-${ts.toString().slice(-4)}`,
            password: 'short7',
          },
          {
            name: `Missing Parent ${ts}`,
            role: 'student',
            classId: 'cls-10',
            divisionId: 'div-10a',
            rollNo: `MP-${ts.toString().slice(-4)}`,
            parentId: 'usr-parent-does-not-exist',
          },
          {
            name: `Wrong Role Parent ${ts}`,
            role: 'student',
            classId: 'cls-10',
            divisionId: 'div-10a',
            rollNo: `WP-${ts.toString().slice(-4)}`,
            parentId: 'usr-student-demo',
          },
        ],
      }),
    });
    assert.equal(invalidBulk.status, 201);
    assert.equal(invalidBulk.body.importedCount, 0);
    assert.equal(invalidBulk.body.users.length, 0);
    assert.equal(invalidBulk.body.skippedDuplicates.length, 3);
    assert.match(invalidBulk.body.skippedDuplicates[0].reason, /8 characters/i);
    assert.match(invalidBulk.body.skippedDuplicates[1].reason, /not found/i);
    assert.match(invalidBulk.body.skippedDuplicates[2].reason, /not a parent/i);

    // 2. Valid >= 8-char custom password succeeds and valid parentId synchronizes parent.childrenIds without duplicates
    const parentSetup = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `Bulk Target Parent ${ts}`,
        role: 'parent',
        phone: '9444411111',
      }),
    });
    assert.equal(parentSetup.status, 201);
    const bulkParentId = parentSetup.body.user.id;

    const validBulk = await server.request('/api/admin/credentials/bulk', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        users: [
          {
            name: `Bulk Valid Custom ${ts}`,
            role: 'student',
            classId: 'cls-10',
            divisionId: 'div-10a',
            rollNo: `BV-${ts.toString().slice(-4)}`,
            password: 'ValidBulk#2026!',
            parentId: bulkParentId,
          },
        ],
      }),
    });
    assert.equal(validBulk.status, 201);
    assert.equal(validBulk.body.importedCount, 1);
    const createdStudent = validBulk.body.users[0];
    assert.equal(createdStudent.mustChangePassword, false);
    assert.equal(createdStudent.parentId, bulkParentId);

    const customLogin = await server.login(createdStudent.username, 'ValidBulk#2026!', 'student');
    assert.equal(customLogin.user.id, createdStudent.id);

    const dbAfterBulk = await readDbJson(server.dbPath);
    const updatedParent = dbAfterBulk.users.find((u: any) => u.id === bulkParentId);
    assert.deepEqual(updatedParent.childrenIds, [createdStudent.id]);
    assert.equal(new Set(updatedParent.childrenIds).size, updatedParent.childrenIds.length);
  });

  test('P1B-CORR-2: Teacher edit validates parentId, childrenIds, duplicate email (409), and sets mustChangePassword=true on password override', async () => {
    const ts = Date.now();
    const createRes = await server.request('/api/teacher/students', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        name: `Teacher Edit Target ${ts}`,
        phone: '9333311111',
        email: `edit.target.${ts}@student.nexusrana.edu`,
        classId: 'cls-10',
        divisionId: 'div-10a',
        parentName: `Teacher Edit Parent ${ts}`,
        parentPhone: '9333322222',
      }),
    });
    assert.equal(createRes.status, 201);
    const studId = createRes.body.student.id;
    const studUsername = createRes.body.student.username;
    const parId = createRes.body.parent.id;

    // Nonexistent parentId -> 404
    const missingParentEdit = await server.request(`/api/teacher/users/${studId}`, {
      method: 'PUT',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ parentId: 'usr-parent-missing' }),
    });
    assert.equal(missingParentEdit.status, 404);

    // Non-parent parentId -> 400
    const nonParentEdit = await server.request(`/api/teacher/users/${studId}`, {
      method: 'PUT',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ parentId: 'usr-student-demo' }),
    });
    assert.equal(nonParentEdit.status, 400);

    // Invalid childrenIds on parent edit -> 404 (missing) and 400 (wrong role)
    const missingChildEdit = await server.request(`/api/teacher/users/${parId}`, {
      method: 'PUT',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ childrenIds: ['usr-student-does-not-exist'] }),
    });
    assert.equal(missingChildEdit.status, 404);

    const wrongRoleChildEdit = await server.request(`/api/teacher/users/${parId}`, {
      method: 'PUT',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ childrenIds: ['usr-teacher-demo'] }),
    });
    assert.equal(wrongRoleChildEdit.status, 400);

    // Duplicate email on teacher edit -> 409
    const dupEmailEdit = await server.request(`/api/teacher/users/${studId}`, {
      method: 'PUT',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ email: 'student.demo@student.nexusrana.edu' }),
    });
    assert.equal(dupEmailEdit.status, 409);

    // Password override sets mustChangePassword = true, hashes password, and blocks operational APIs until changed
    const overridePwd = 'TeacherResetStud#2026';
    const pwdOverrideRes = await server.request(`/api/teacher/users/${studId}`, {
      method: 'PUT',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({ password: overridePwd }),
    });
    assert.equal(pwdOverrideRes.status, 200);
    assert.equal(pwdOverrideRes.body.user.mustChangePassword, true);

    const dbAfterOverride = await readDbJson(server.dbPath);
    const dbStud = dbAfterOverride.users.find((u: any) => u.id === studId);
    assert.ok(dbStud.password.startsWith('$2'));
    assert.equal('rawPassword' in dbStud, false);
    assert.equal(dbStud.mustChangePassword, true);

    const studLogin = await server.login(studUsername, overridePwd, 'student');
    assert.equal(studLogin.user.mustChangePassword, true);
    const blockedRes = await server.request('/api/student/exams', {
      headers: server.authHeaders(studLogin.token),
    });
    assert.equal(blockedRes.status, 403);
    assert.equal(blockedRes.body.code, 'PASSWORD_CHANGE_REQUIRED');
  });

  test('P1B-CORR-3: Teacher creation rejects duplicate explicit and auto-generated fallback emails with 409', async () => {
    const ts = Date.now();
    // 1. Explicit duplicate email on student creation -> 409
    const explicitDupStud = await server.request('/api/teacher/students', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        name: `Dup Explicit Stud ${ts}`,
        phone: '9222211111',
        email: 'student.demo@student.nexusrana.edu',
        classId: 'cls-10',
        divisionId: 'div-10a',
      }),
    });
    assert.equal(explicitDupStud.status, 409);

    // 2. Fallback email collision: reserve "<expectedUsername>@student.nexusrana.edu" on another user first
    const uniqueName = `fbstud${String(ts).slice(-4)}`;
    const expectedUsername = `student.${uniqueName}`;
    const collidingFallbackEmail = `${expectedUsername}@student.nexusrana.edu`;
    const reserveStud = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `Reserved Email Owner ${ts}`,
        role: 'student',
        username: `student.resv${String(ts).slice(-4)}`,
        email: collidingFallbackEmail,
        classId: 'cls-10',
        divisionId: 'div-10a',
        rollNo: `RES-${String(ts).slice(-4)}`,
      }),
    });
    assert.equal(reserveStud.status, 201);

    const fallbackDupStud = await server.request('/api/teacher/students', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        name: uniqueName,
        phone: '9222222222',
        classId: 'cls-10',
        divisionId: 'div-10a',
      }),
    });
    assert.equal(fallbackDupStud.status, 409);

    // 3. Explicit and fallback email duplicate checks on POST /api/teacher/parents -> 409
    const explicitDupPar = await server.request('/api/teacher/parents', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        name: `Dup Explicit Par ${ts}`,
        phone: '9222233333',
        email: 'parent.demo@nexusrana.edu',
        studentIds: ['usr-student-demo'],
      }),
    });
    assert.equal(explicitDupPar.status, 409);

    const uniqueParName = `fbpar${String(ts).slice(-4)}`;
    const expectedParUsername = `parent.${uniqueParName}`;
    const collidingParEmail = `${expectedParUsername}@parent.nexusrana.edu`;
    const reservePar = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: `Reserved Par Email ${ts}`,
        role: 'parent',
        username: `parent.resv${String(ts).slice(-4)}`,
        email: collidingParEmail,
        phone: '9222244444',
      }),
    });
    assert.equal(reservePar.status, 201);

    const fallbackDupPar = await server.request('/api/teacher/parents', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        name: uniqueParName,
        phone: '9222255555',
        studentIds: ['usr-student-demo'],
      }),
    });
    assert.equal(fallbackDupPar.status, 409);
  });
});
