import assert from 'node:assert/strict';
import test from 'node:test';
import { startTestServer, TestServer } from './helpers/harness.ts';

test('Phase 9 E2E: Student/Faculty/Parent self-registration, verification, approval, suspension, individual force logout, and RBAC', async () => {
  let srv: TestServer | null = null;
  try {
    srv = await startTestServer({ DATABASE_URL: '' });
    const admin = await srv.login('admin', 'Admin@Nexus2026', 'superadmin');
    const otherStudent = await srv.login('student.demo', 'Student@Nexus2026', 'student');

    // Seed authorized school records via Admin
    const seedStu = await srv.request('/api/admin/authorized-records', {
      method: 'POST',
      headers: srv.authHeaders(admin.token),
      body: JSON.stringify({
        recordType: 'student',
        identifier: 'ADM-2026-101',
        expectedName: 'Riya Verma',
        classId: 'cls-10',
        divisionId: 'div-10a',
        verificationHint: 'PIN-101',
      }),
    });
    assert.equal(seedStu.status, 201);

    const seedFac = await srv.request('/api/admin/authorized-records', {
      method: 'POST',
      headers: srv.authHeaders(admin.token),
      body: JSON.stringify({
        recordType: 'teacher',
        identifier: 'FAC-2026-88',
        expectedName: 'Prof. Kulkarni',
        verificationHint: 'FAC-PIN-88',
      }),
    });
    assert.equal(seedFac.status, 201);

    // 1. Privileged role self-registration blocked (403)
    const adminReg = await srv.request('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        role: 'superadmin',
        name: 'Rogue Admin',
        email: 'rogue@example.com',
        password: 'Password@123',
      }),
    });
    assert.equal(adminReg.status, 403);

    // 2. Unknown student admission number allowed as PENDING_APPROVAL (no blocking),
    //    while unknown faculty identity is still rejected (403)
    const unknownStu = await srv.request('/api/auth/register/student', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Unknown Kid',
        username: 'unknown.kid.999',
        admissionNumber: 'UNKNOWN-999',
        classId: 'cls-10',
        divisionId: 'div-10a',
        email: 'unknown@example.com',
        password: 'Password@123',
      }),
    });
    assert.equal(unknownStu.status, 201);
    assert.equal(unknownStu.body.account.accountStatus, 'pending');
    assert.equal(
      unknownStu.body.message,
      'Registration submitted successfully. Your account is waiting for Admin verification.'
    );
    const unknownStuId = unknownStu.body.account.id;

    // Pending student cannot log in before Admin verification
    const unknownPendingLogin = await srv.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'unknown.kid.999', password: 'Password@123', expectedRole: 'student' }),
    });
    assert.equal(unknownPendingLogin.status, 403);

    // Admin sees pending student with officialRecordMatch === 'not_in_records' and can reject it
    const pendingList = await srv.request('/api/admin/accounts?role=student&status=pending', {
      headers: srv.authHeaders(admin.token),
    });
    assert.equal(pendingList.status, 200);
    const listedUnknown = pendingList.body.accounts.find((a: any) => a.id === unknownStuId);
    assert.ok(listedUnknown);
    assert.equal(listedUnknown.officialRecordMatch, 'not_in_records');

    const rejectUnknown = await srv.request(`/api/admin/accounts/${unknownStuId}/reject`, {
      method: 'POST',
      headers: srv.authHeaders(admin.token),
      body: JSON.stringify({ reason: 'Admission number not verified by office' }),
    });
    assert.equal(rejectUnknown.status, 200);

    const rejectedLogin = await srv.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'unknown.kid.999', password: 'Password@123', expectedRole: 'student' }),
    });
    assert.equal(rejectedLogin.status, 403);

    const badFac = await srv.request('/api/auth/register/faculty', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Unknown Teacher',
        employeeId: 'FAKE-FAC-01',
        email: 'fakefac@example.com',
        password: 'Password@123',
      }),
    });
    assert.equal(badFac.status, 403);

    // 3. Valid Student self-registration -> Pending Approval
    const regStu = await srv.request('/api/auth/register/student', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Riya Verma',
        username: 'riya.10a.new',
        admissionNumber: 'ADM-2026-101',
        classId: 'cls-10',
        divisionId: 'div-10a',
        verificationCode: 'PIN-101',
        email: 'riya.verma@example.com',
        phone: '+91 98111 22233',
        password: 'RiyaPassword@2026',
      }),
    });
    assert.equal(regStu.status, 201);
    assert.equal(regStu.body.account.accountStatus, 'pending');
    const newStudentId = regStu.body.account.id;

    // 4. Duplicate registration prevented (409)
    const dupStu = await srv.request('/api/auth/register/student', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Riya Verma Clone',
        username: 'riya.clone',
        admissionNumber: 'ADM-2026-101',
        classId: 'cls-10',
        divisionId: 'div-10a',
        verificationCode: 'PIN-101',
        email: 'riya2@example.com',
        password: 'RiyaPassword@2026',
      }),
    });
    assert.equal(dupStu.status, 409);

    // 5. Valid Faculty self-registration -> Pending Approval
    const regFac = await srv.request('/api/auth/register/faculty', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Prof. Kulkarni',
        username: 'kulkarni.fac',
        employeeId: 'FAC-2026-88',
        verificationCode: 'FAC-PIN-88',
        email: 'kulkarni@example.com',
        phone: '+91 98222 33344',
        password: 'FacultyPassword@2026',
      }),
    });
    assert.equal(regFac.status, 201);
    assert.equal(regFac.body.account.accountStatus, 'pending');
    const newFacultyId = regFac.body.account.id;

    // 6. Parent self-registration: unknown child rejected (403); valid linked child -> Pending Approval
    const badParent = await srv.request('/api/auth/register/parent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Bad Parent',
        childAdmissionNumbers: ['NONEXISTENT-1'],
        email: 'badparent@example.com',
        password: 'ParentPassword@2026',
      }),
    });
    assert.equal(badParent.status, 403);

    const regParent = await srv.request('/api/auth/register/parent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Anil Verma',
        username: 'anil.verma.parent',
        childAdmissionNumbers: ['ADM-2026-101'],
        verificationCode: 'PIN-101',
        email: 'anil.verma@example.com',
        phone: '+91 98333 44455',
        password: 'ParentPassword@2026',
      }),
    });
    assert.equal(regParent.status, 201);
    assert.equal(regParent.body.account.accountStatus, 'pending');
    const newParentId = regParent.body.account.id;

    // 7. Pending accounts cannot log in (403)
    const pendingLogin = await srv.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'riya.10a.new', password: 'RiyaPassword@2026', expectedRole: 'student' }),
    });
    assert.equal(pendingLogin.status, 403);

    // 8. Admin accounts list hides passwords; unauthorized non-admin blocked (403)
    const nonAdminAcc = await srv.request('/api/admin/accounts', {
      headers: srv.authHeaders(otherStudent.token),
    });
    assert.equal(nonAdminAcc.status, 403);

    const adminAcc = await srv.request('/api/admin/accounts', {
      headers: srv.authHeaders(admin.token),
    });
    assert.equal(adminAcc.status, 200);
    for (const acc of adminAcc.body.accounts) {
      assert.equal(acc.password, undefined);
      assert.equal(acc.passwordHash, undefined);
    }

    // 9. Admin approves Student, Faculty (with subject assignment), and Parent
    for (const [uid, body] of [
      [newStudentId, { reason: 'Verified admission ADM-2026-101' }],
      [newFacultyId, { reason: 'Verified faculty FAC-2026-88', assignedSubjects: [{ classId: 'cls-10', divisionId: 'all', subjectId: 'sub-phy' }] }],
      [newParentId, { reason: 'Verified parent of ADM-2026-101', childrenIds: [newStudentId] }],
    ] as const) {
      const appRes = await srv.request(`/api/admin/accounts/${uid}/approve`, {
        method: 'POST',
        headers: srv.authHeaders(admin.token),
        body: JSON.stringify(body),
      });
      assert.equal(appRes.status, 200);
    }

    // All three can now log in
    const stuSession = await srv.login('riya.10a.new', 'RiyaPassword@2026', 'student');
    const facSession = await srv.login('kulkarni.fac', 'FacultyPassword@2026', 'teacher');
    const parSession = await srv.login('anil.verma.parent', 'ParentPassword@2026', 'parent');

    // 10. Individual suspension revokes active session & blocks login; restore re-enables
    const suspRes = await srv.request(`/api/admin/accounts/${newStudentId}/status`, {
      method: 'POST',
      headers: srv.authHeaders(admin.token),
      body: JSON.stringify({ status: 'suspended', reason: 'Temporary disciplinary review' }),
    });
    assert.equal(suspRes.status, 200);

    const stuWhileSuspended = await srv.request('/api/student/exams', {
      headers: srv.authHeaders(stuSession.token),
    });
    assert.equal(stuWhileSuspended.status, 401);

    const restoreRes = await srv.request(`/api/admin/accounts/${newStudentId}/status`, {
      method: 'POST',
      headers: srv.authHeaders(admin.token),
      body: JSON.stringify({ status: 'active', reason: 'Review cleared' }),
    });
    assert.equal(restoreRes.status, 200);
    const stuSession2 = await srv.login('riya.10a.new', 'RiyaPassword@2026', 'student');

    // 11. Individual Force Logout for Student, Faculty, Parent while other users stay logged in
    for (const [uid, sess, testUrl] of [
      [newStudentId, stuSession2, '/api/student/exams'],
      [newFacultyId, facSession, '/api/teacher/exams'],
      [newParentId, parSession, '/api/parent/children'],
    ] as const) {
      const flRes = await srv.request(`/api/admin/accounts/${uid}/force-logout`, {
        method: 'POST',
        headers: srv.authHeaders(admin.token),
        body: JSON.stringify({ reason: 'Security session reset test' }),
      });
      assert.equal(flRes.status, 200);

      const afterFl = await srv.request(testUrl, {
        headers: srv.authHeaders(sess.token),
      });
      assert.equal(afterFl.status, 401);
      assert.equal(afterFl.body.code, 'SESSION_REVOKED');
    }

    // Other users remain logged in!
    const otherCheck = await srv.request('/api/student/exams', {
      headers: srv.authHeaders(otherStudent.token),
    });
    assert.equal(otherCheck.status, 200);
    const adminCheck = await srv.request('/api/admin/accounts', {
      headers: srv.authHeaders(admin.token),
    });
    assert.equal(adminCheck.status, 200);
  } finally {
    if (srv) await srv.stop();
  }
});
