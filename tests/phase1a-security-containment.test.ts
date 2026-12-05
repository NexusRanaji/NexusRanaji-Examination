import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import { startTestServer, TestServer } from './helpers/harness.ts';

async function readDbJson(dbPath: string): Promise<any> {
  // Allow async res.on('finish') persistence hook to settle before reading
  for (let i = 0; i < 10; i++) {
    try {
      const raw = fs.readFileSync(dbPath, 'utf-8');
      if (raw.trim().length > 0) {
        return JSON.parse(raw);
      }
    } catch {
      // retry briefly if write/rename is in flight
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  return JSON.parse(fs.readFileSync(dbPath, 'utf-8'));
}

describe('Phase 1A Security Containment Regression Suite', () => {
  let server: TestServer;
  let adminToken: string;
  let teacherToken: string;
  let studentToken: string;
  let parentToken: string;

  before(async () => {
    server = await startTestServer({ DATABASE_URL: '' });
    adminToken = (await server.login('admin', 'Admin@Nexus2026')).token;
    teacherToken = (await server.login('teacher.demo', 'Teacher@Nexus2026')).token;
    studentToken = (await server.login('student.demo', 'Student@Nexus2026')).token;
    parentToken = (await server.login('parent.demo', 'Parent@Nexus2026')).token;
  });

  after(async () => {
    if (server) await server.stop();
  });

  // --- 1. x-user-id Authentication Bypass Removal & JWT / RBAC Validation ---

  test('P1A-AUTH-1: Unauthenticated requests to protected endpoints return 401', async () => {
    const endpoints = ['/api/auth/me', '/api/admin/credentials', '/api/notifications', '/api/parent/children'];
    for (const ep of endpoints) {
      const res = await server.request(ep);
      assert.equal(res.status, 401, `${ep} must reject unauthenticated requests with 401`);
    }
  });

  test('P1A-AUTH-2: Supplying x-user-id or x-userid headers cannot authenticate any request', async () => {
    const attempts = [
      { 'x-user-id': 'admin' },
      { 'x-user-id': 'usr-admin' },
      { 'x-userid': 'admin@nexusrana.edu' },
      { 'x-user-id': 'usr-teacher-demo' },
    ];

    for (const headers of attempts) {
      const meRes = await server.request('/api/auth/me', { headers });
      assert.equal(meRes.status, 401, `x-user-id header ${JSON.stringify(headers)} must return 401 on /api/auth/me`);

      const adminRes = await server.request('/api/admin/credentials', { headers });
      assert.equal(adminRes.status, 401, `x-user-id header ${JSON.stringify(headers)} must return 401 on /api/admin/credentials`);

      const notifRes = await server.request('/api/notifications', { headers });
      assert.equal(notifRes.status, 401, `x-user-id header ${JSON.stringify(headers)} must return 401 on /api/notifications`);
    }
  });

  test('P1A-AUTH-3: CORS preflight does not advertise x-user-id or x-userid headers', async () => {
    const res = await server.request('/api/notifications', {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:3000',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'Authorization, Content-Type',
      },
    });
    const allowed = (res.headers.get('access-control-allow-headers') || '').toLowerCase();
    assert.equal(allowed.includes('x-user-id'), false, 'CORS must not allow x-user-id');
    assert.equal(allowed.includes('x-userid'), false, 'CORS must not allow x-userid');
  });

  test('P1A-AUTH-4: Invalid, malformed, wrong-secret, role-mismatched, and expired JWTs are rejected', async () => {
    const malformed = await server.request('/api/auth/me', {
      headers: { Authorization: 'Bearer not-a-jwt' },
    });
    assert.equal(malformed.status, 401);

    const wrongSecret = jwt.sign({ sub: 'usr-admin', role: 'superadmin' }, 'completely_wrong_secret_32_characters_long!', {
      expiresIn: '1h',
    });
    const wrongSecretRes = await server.request('/api/auth/me', {
      headers: { Authorization: `Bearer ${wrongSecret}` },
    });
    assert.equal(wrongSecretRes.status, 401);

    const expired = jwt.sign({ sub: 'usr-admin', role: 'superadmin' }, server.jwtSecret, { expiresIn: -10 });
    const expiredRes = await server.request('/api/auth/me', {
      headers: { Authorization: `Bearer ${expired}` },
    });
    assert.equal(expiredRes.status, 401);

    const tamperedRoleClaim = jwt.sign({ sub: 'usr-student-demo', role: 'superadmin' }, server.jwtSecret, { expiresIn: '1h' });
    const tamperedRes = await server.request('/api/auth/me', {
      headers: { Authorization: `Bearer ${tamperedRoleClaim}` },
    });
    assert.equal(tamperedRes.status, 401);

    const missingRoleClaim = jwt.sign({ sub: 'usr-admin' }, server.jwtSecret, { expiresIn: '1h' });
    const missingRoleRes = await server.request('/api/auth/me', {
      headers: { Authorization: `Bearer ${missingRoleClaim}` },
    });
    assert.equal(missingRoleRes.status, 401, 'JWT missing role claim must be rejected');

    const invalidRoleClaim = jwt.sign({ sub: 'usr-admin', role: 'guest' }, server.jwtSecret, { expiresIn: '1h' });
    const invalidRoleRes = await server.request('/api/auth/me', {
      headers: { Authorization: `Bearer ${invalidRoleClaim}` },
    });
    assert.equal(invalidRoleRes.status, 401, 'JWT with invalid role claim must be rejected');
  });

  test('P1A-AUTH-6: JWT for a deleted user is rejected with 401', async () => {
    const uname = `p1a.del.${Date.now()}`;
    const createRes = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: 'Deleted Token Target',
        role: 'student',
        username: uname,
        classId: 'cls-10',
        divisionId: 'div-10a',
        rollNo: `DEL-${Date.now().toString().slice(-4)}`,
      }),
    });
    assert.equal(createRes.status, 201);
    const createdId = createRes.body.user.id;
    const tempPass = createRes.body.temporaryPassword;
    const userSession = await server.login(uname, tempPass);

    // Valid before deletion
    const beforeDel = await server.request('/api/auth/me', { headers: server.authHeaders(userSession.token) });
    assert.equal(beforeDel.status, 200);

    // Delete user as superadmin
    const delRes = await server.request(`/api/admin/credentials/${createdId}`, {
      method: 'DELETE',
      headers: server.authHeaders(adminToken),
    });
    assert.equal(delRes.status, 200);

    // Previously valid JWT must now be rejected
    const afterDel = await server.request('/api/auth/me', { headers: server.authHeaders(userSession.token) });
    assert.equal(afterDel.status, 401, 'JWT belonging to a deleted user must be rejected with 401');
  });

  test('P1A-AUTH-5: Valid JWTs succeed for authorized roles and fail with 403 across role boundaries', async () => {
    const adminMe = await server.request('/api/auth/me', { headers: server.authHeaders(adminToken) });
    assert.equal(adminMe.status, 200);
    assert.equal(adminMe.body.user.role, 'superadmin');

    const teacherMe = await server.request('/api/auth/me', { headers: server.authHeaders(teacherToken) });
    assert.equal(teacherMe.status, 200);
    assert.equal(teacherMe.body.user.role, 'teacher');

    const studentMe = await server.request('/api/auth/me', { headers: server.authHeaders(studentToken) });
    assert.equal(studentMe.status, 200);
    assert.equal(studentMe.body.user.role, 'student');

    const parentMe = await server.request('/api/auth/me', { headers: server.authHeaders(parentToken) });
    assert.equal(parentMe.status, 200);
    assert.equal(parentMe.body.user.role, 'parent');

    // Cross-role RBAC checks
    assert.equal((await server.request('/api/admin/credentials', { headers: server.authHeaders(teacherToken) })).status, 403);
    assert.equal((await server.request('/api/admin/credentials', { headers: server.authHeaders(studentToken) })).status, 403);
    assert.equal((await server.request('/api/admin/credentials', { headers: server.authHeaders(parentToken) })).status, 403);
    assert.equal((await server.request('/api/parent/children', { headers: server.authHeaders(studentToken) })).status, 403);
    assert.equal((await server.request('/api/teacher/question-bank', { headers: server.authHeaders(studentToken) })).status, 403);
  });

  // --- 2. Plaintext Password Persistence Removal & Lifecycle ---

  test('P1A-PWD-1: Single credential creation hashes password, omits rawPassword from disk & user object, and allows login + password change', async () => {
    const uname = `p1a.stud.${Date.now()}`;
    const createRes = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: 'Phase1A Test Student',
        role: 'student',
        username: uname,
        classId: 'cls-10',
        divisionId: 'div-10a',
        rollNo: `P1A-${Date.now().toString().slice(-4)}`,
        parentName: 'Phase1A Test Parent',
        parentPhone: '9899001122',
      }),
    });

    assert.equal(createRes.status, 201);
    assert.ok(createRes.body.temporaryPassword, 'One-time temporaryPassword must be returned');
    assert.equal(createRes.body.rawPassword, undefined, 'rawPassword must not be returned');
    assert.equal(createRes.body.user.password, undefined, 'user.password must not be exposed');
    assert.equal(createRes.body.user.rawPassword, undefined, 'user.rawPassword must not be exposed');

    // Inspect temp DB file on disk
    const db = await readDbJson(server.dbPath);
    const savedStudent = db.users.find((u: any) => u.username === uname);
    assert.ok(savedStudent, 'Student must be saved to temp DB');
    assert.ok(savedStudent.password.startsWith('$2'), 'Student password must be bcrypt hashed');
    assert.equal('rawPassword' in savedStudent, false, 'Student must not persist rawPassword');

    const savedParent = db.users.find((u: any) => u.id === savedStudent.parentId);
    assert.ok(savedParent, 'Auto-created parent must be saved to temp DB');
    assert.ok(savedParent.password.startsWith('$2'), 'Parent password must be bcrypt hashed');
    assert.equal('rawPassword' in savedParent, false, 'Parent must not persist rawPassword');

    // Verify new student can log in with one-time temporaryPassword and change password
    const tempPass = createRes.body.temporaryPassword;
    const studLogin = await server.login(uname, tempPass);
    const nextPass = 'RotatedSecure#2026!';
    const changeRes = await server.request('/api/auth/change-password', {
      method: 'POST',
      headers: server.authHeaders(studLogin.token),
      body: JSON.stringify({
        currentPassword: tempPass,
        newPassword: nextPass,
      }),
    });
    assert.equal(changeRes.status, 200);
    assert.equal(changeRes.body.user.password, undefined);
    assert.equal(changeRes.body.user.rawPassword, undefined);

    // Ensure changed password is NOT persisted in plaintext
    const dbAfterChange = await readDbJson(server.dbPath);
    const updatedStudent = dbAfterChange.users.find((u: any) => u.username === uname);
    assert.equal('rawPassword' in updatedStudent, false, 'rawPassword must never be stored on password change');
    assert.ok(updatedStudent.password.startsWith('$2'));
    assert.notEqual(updatedStudent.password, savedStudent.password);
    assert.equal(dbAfterChange.users.every((u: any) => !('rawPassword' in u)), true);

    // Old password rejected, new password accepted
    const oldAttempt = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: uname, password: tempPass, expectedRole: 'student' }),
    });
    assert.equal(oldAttempt.status, 401);

    const newAttempt = await server.login(uname, nextPass);
    assert.equal(newAttempt.user.username, uname);
  });

  test('P1A-PWD-2: Bulk creation and teacher student/parent creation do not persist rawPassword or expose password hashes', async () => {
    const ts = Date.now();
    const bulkRes = await server.request('/api/admin/credentials/bulk', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        users: [
          {
            name: `Bulk P1A ${ts}`,
            role: 'student',
            classId: 'cls-10',
            divisionId: 'div-10a',
            rollNo: `BLK-${ts.toString().slice(-4)}`,
          },
        ],
      }),
    });
    assert.equal(bulkRes.status, 201);
    assert.equal(bulkRes.body.importedCount, 1);
    assert.ok(bulkRes.body.users[0].temporaryPassword);
    assert.equal(bulkRes.body.users[0].password, undefined);
    assert.equal(bulkRes.body.users[0].rawPassword, undefined);

    const teacherStudRes = await server.request('/api/teacher/students', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        name: `TeachStud P1A ${ts}`,
        phone: '9811223344',
        classId: 'cls-10',
        divisionId: 'div-10a',
        parentName: `TeachPar P1A ${ts}`,
        parentPhone: '9811223355',
      }),
    });
    assert.equal(teacherStudRes.status, 201);
    assert.ok(teacherStudRes.body.temporaryPassword);
    assert.ok(teacherStudRes.body.parentTemporaryPassword);
    assert.equal(teacherStudRes.body.student.password, undefined);
    assert.equal(teacherStudRes.body.student.rawPassword, undefined);
    assert.equal(teacherStudRes.body.parent.password, undefined);
    assert.equal(teacherStudRes.body.parent.rawPassword, undefined);

    const db = await readDbJson(server.dbPath);
    assert.equal(db.users.every((u: any) => !('rawPassword' in u)), true, 'No user in DB may have rawPassword');
    assert.equal(db.users.every((u: any) => typeof u.password === 'string' && u.password.startsWith('$2')), true);
  });

  test('P1A-PWD-3: Admin directory APIs never expose password or rawPassword', async () => {
    for (const ep of ['/api/auth/users', '/api/admin/credentials']) {
      const res = await server.request(`${ep}?limit=2000`, { headers: server.authHeaders(adminToken) });
      assert.equal(res.status, 200);
      for (const u of res.body.users) {
        assert.equal(u.password, undefined, `${ep} leaked password`);
        assert.equal(u.rawPassword, undefined, `${ep} leaked rawPassword`);
      }
    }
  });

  // --- 3. Admin Profile Edit Password Overwrite Protection ---

  test('P1A-EDIT-1: Editing user profile leaves existing password hash unchanged and rejects password field in PUT', async () => {
    const uname = `p1a.edit.${Date.now()}`;
    const initialPass = 'UserRealSecret#2026!';
    const createRes = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: 'Profile Edit Target',
        role: 'teacher',
        username: uname,
        password: initialPass,
        employeeId: `NRES-FAC-${Date.now().toString().slice(-3)}`,
      }),
    });
    assert.equal(createRes.status, 201);
    const targetId = createRes.body.user.id;

    const dbBefore = await readDbJson(server.dbPath);
    const hashBefore = dbBefore.users.find((u: any) => u.id === targetId).password;

    // Ordinary profile edit (name, phone, email)
    const putRes = await server.request(`/api/admin/credentials/${targetId}`, {
      method: 'PUT',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: 'Profile Edit Target Updated',
        phone: '+91 98201 77889',
        email: `${uname}@nexusrana.edu`,
      }),
    });
    assert.equal(putRes.status, 200);
    assert.equal(putRes.body.user.name, 'Profile Edit Target Updated');
    assert.equal(putRes.body.user.password, undefined, 'PUT must never return password');
    assert.equal(putRes.body.user.rawPassword, undefined, 'PUT must never return rawPassword');
    assert.equal(putRes.body.temporaryPassword, undefined, 'Profile edit PUT must not return temporaryPassword');

    const dbAfter = await readDbJson(server.dbPath);
    const hashAfter = dbAfter.users.find((u: any) => u.id === targetId).password;
    assert.equal(hashAfter, hashBefore, 'Password hash must remain identical after ordinary profile edit');

    // Verify user can still authenticate with original password
    await server.login(uname, initialPass);

    // Attempting to send password directly in profile PUT must be rejected
    const badPutRes = await server.request(`/api/admin/credentials/${targetId}`, {
      method: 'PUT',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: 'Should Not Overwrite Password',
        password: 'InjectedPassword#999',
      }),
    });
    assert.equal(badPutRes.status, 400);

    const dbAfterBadPut = await readDbJson(server.dbPath);
    assert.equal(dbAfterBadPut.users.find((u: any) => u.id === targetId).password, hashBefore);

    // Explicit password reset endpoint works and updates hash without persisting rawPassword
    const resetRes = await server.request(`/api/admin/credentials/${targetId}/reset-password`, {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({}),
    });
    assert.equal(resetRes.status, 200);
    assert.ok(resetRes.body.temporaryPassword);
    assert.equal(resetRes.body.user.password, undefined);
    assert.equal(resetRes.body.user.rawPassword, undefined);
    assert.equal(resetRes.body.user.mustChangePassword, true);

    const dbAfterReset = await readDbJson(server.dbPath);
    const userAfterReset = dbAfterReset.users.find((u: any) => u.id === targetId);
    assert.notEqual(userAfterReset.password, hashBefore);
    assert.equal('rawPassword' in userAfterReset, false);

    // New reset password works for login
    await server.login(uname, resetRes.body.temporaryPassword);

    // Changing role via profile PUT preserves the existing password hash and login
    const hashBeforeRoleChange = userAfterReset.password;
    const rolePutRes = await server.request(`/api/admin/credentials/${targetId}`, {
      method: 'PUT',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        role: 'superadmin',
      }),
    });
    assert.equal(rolePutRes.status, 200);
    assert.equal(rolePutRes.body.user.role, 'superadmin');

    const dbAfterRoleChange = await readDbJson(server.dbPath);
    const userAfterRoleChange = dbAfterRoleChange.users.find((u: any) => u.id === targetId);
    assert.equal(userAfterRoleChange.password, hashBeforeRoleChange, 'Role change must preserve password hash');
    assert.equal('rawPassword' in userAfterRoleChange, false);

    // Still authenticates with reset password after role change
    const postRoleLogin = await server.login(uname, resetRes.body.temporaryPassword);
    assert.equal(postRoleLogin.user.role, 'superadmin');
  });

  test('P1A-RESET-1: Password reset enforces strict RBAC (401/403), length validation (400), and 404 handling', async () => {
    const uname = `p1a.rst.${Date.now()}`;
    const createRes = await server.request('/api/admin/create-credential', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({
        name: 'Reset RBAC Target',
        role: 'student',
        username: uname,
        classId: 'cls-10',
        divisionId: 'div-10a',
        rollNo: `RST-${Date.now().toString().slice(-4)}`,
      }),
    });
    assert.equal(createRes.status, 201);
    const targetId = createRes.body.user.id;
    const resetEndpoint = `/api/admin/credentials/${targetId}/reset-password`;

    // 1. Unauthenticated -> 401
    const unauthRes = await server.request(resetEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(unauthRes.status, 401);

    // 2. Teacher, Student, Parent -> 403
    for (const [label, tok] of [
      ['teacher', teacherToken],
      ['student', studentToken],
      ['parent', parentToken],
    ] as const) {
      const roleRes = await server.request(resetEndpoint, {
        method: 'POST',
        headers: server.authHeaders(tok),
        body: JSON.stringify({}),
      });
      assert.equal(roleRes.status, 403, `${label} must receive 403 on password reset`);
    }

    // 3. Superadmin with short password (< 8 chars) -> 400
    const shortRes = await server.request(resetEndpoint, {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({ newPassword: 'short' }),
    });
    assert.equal(shortRes.status, 400);

    // 4. Unknown user -> 404
    const notFoundRes = await server.request('/api/admin/credentials/nonexistent-user-id-999/reset-password', {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({}),
    });
    assert.equal(notFoundRes.status, 404);

    // 5. Valid superadmin reset succeeds
    const okRes = await server.request(resetEndpoint, {
      method: 'POST',
      headers: server.authHeaders(adminToken),
      body: JSON.stringify({}),
    });
    assert.equal(okRes.status, 200);
    assert.ok(okRes.body.temporaryPassword);
    assert.equal(okRes.body.user.password, undefined);
    assert.equal(okRes.body.user.rawPassword, undefined);
    await server.login(uname, okRes.body.temporaryPassword);
  });

  test('P1A-REG-1: Teacher parent creation & teacher profile update never persist rawPassword, and change-password rejects missing/wrong currentPassword', async () => {
    const ts = Date.now();
    // Create a student first under cls-10 for teacher parent creation
    const studRes = await server.request('/api/teacher/students', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        name: `Reg Student ${ts}`,
        phone: '9822334455',
        classId: 'cls-10',
        divisionId: 'div-10a',
      }),
    });
    assert.equal(studRes.status, 201);
    const studId = studRes.body.student.id;
    const studTempPass = studRes.body.temporaryPassword;

    // Teacher creates parent linked to student
    const parRes = await server.request('/api/teacher/parents', {
      method: 'POST',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        name: `Reg Parent ${ts}`,
        phone: '9822334466',
        studentIds: [studId],
      }),
    });
    assert.equal(parRes.status, 201);
    assert.ok(parRes.body.temporaryPassword);
    assert.equal(parRes.body.parent.password, undefined);
    assert.equal(parRes.body.parent.rawPassword, undefined);

    const dbAfterPar = await readDbJson(server.dbPath);
    const savedPar = dbAfterPar.users.find((u: any) => u.id === parRes.body.parent.id);
    assert.ok(savedPar.password.startsWith('$2'));
    assert.equal('rawPassword' in savedPar, false, 'Teacher parent creation must not persist rawPassword');

    // Teacher updates student profile (and explicit password update) without persisting rawPassword
    const updRes = await server.request(`/api/teacher/users/${studId}`, {
      method: 'PUT',
      headers: server.authHeaders(teacherToken),
      body: JSON.stringify({
        name: `Reg Student Updated ${ts}`,
        password: 'TeacherUpdatedStud#2026',
      }),
    });
    assert.equal(updRes.status, 200);
    assert.equal(updRes.body.user.password, undefined);
    assert.equal(updRes.body.user.rawPassword, undefined);

    const dbAfterUpd = await readDbJson(server.dbPath);
    const savedStud = dbAfterUpd.users.find((u: any) => u.id === studId);
    assert.ok(savedStud.password.startsWith('$2'));
    assert.equal('rawPassword' in savedStud, false, 'Teacher user update must not persist rawPassword');
    assert.equal(dbAfterUpd.users.every((u: any) => !('rawPassword' in u)), true);

    // Verify change-password rejects missing or wrong currentPassword
    const studAuth = await server.login(studRes.body.student.username, 'TeacherUpdatedStud#2026');
    const hashBeforeFail = savedStud.password;

    const missingCurrent = await server.request('/api/auth/change-password', {
      method: 'POST',
      headers: server.authHeaders(studAuth.token),
      body: JSON.stringify({ newPassword: 'AnotherValidPassword#1' }),
    });
    assert.equal(missingCurrent.status, 401);

    const wrongCurrent = await server.request('/api/auth/change-password', {
      method: 'POST',
      headers: server.authHeaders(studAuth.token),
      body: JSON.stringify({
        currentPassword: studTempPass, // old password, no longer valid
        newPassword: 'AnotherValidPassword#1',
      }),
    });
    assert.equal(wrongCurrent.status, 401);

    const dbAfterFailedChange = await readDbJson(server.dbPath);
    assert.equal(dbAfterFailedChange.users.find((u: any) => u.id === studId).password, hashBeforeFail);
  });

  // --- 4. Safe Migration of Legacy rawPassword Without Locking Out Existing Accounts ---

  test('P1A-MIG-1: Startup purge strips legacy rawPassword while preserving valid existing bcrypt hashes', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-mig-'));
    const legacyDbPath = path.join(tempDir, 'legacy_db.json');
    const currentDb = JSON.parse(fs.readFileSync(server.dbPath, 'utf-8'));

    // Inject legacy rawPassword onto a copy of the existing student account (keep its valid bcrypt hash intact)
    const studentRec = currentDb.users.find((u: any) => u.username === 'student.demo');
    assert.ok(studentRec);
    const originalHash = studentRec.password;
    studentRec.rawPassword = 'LegacyStalePlaintextDoNotUse';
    fs.writeFileSync(legacyDbPath, JSON.stringify(currentDb, null, 2), 'utf-8');

    const migServer = await startTestServer({ DB_FILE: legacyDbPath, DATABASE_URL: '' });
    try {
      const cleanedDb = JSON.parse(fs.readFileSync(legacyDbPath, 'utf-8'));
      const cleanedStudent = cleanedDb.users.find((u: any) => u.username === 'student.demo');
      assert.equal('rawPassword' in cleanedStudent, false, 'Legacy rawPassword must be purged on startup');
      assert.equal(cleanedStudent.password, originalHash, 'Valid existing bcrypt hash must be preserved');

      // Existing account still logs in with its real password
      const loginRes = await migServer.login('student.demo', 'Student@Nexus2026');
      assert.equal(loginRes.user.username, 'student.demo');
    } finally {
      await migServer.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
