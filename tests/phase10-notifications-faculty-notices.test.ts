import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer } from './helpers/harness.ts';

test('Phase 10 E2E: Shared Notifications, Automatic Exam Triggers, and Faculty Notice Board across all 4 portals', async () => {
  const srv = await startTestServer({ DATABASE_URL: '' });
  try {
    const admin = await srv.login('admin', 'Admin@Nexus2026', 'superadmin');
    const teacher = await srv.login('teacher.demo', 'Teacher@Nexus2026', 'teacher');
    const student = await srv.login('student.demo', 'Student@Nexus2026', 'student');
    const parent = await srv.login('parent.demo', 'Parent@Nexus2026', 'parent');

    // 1. Admin publishes a notice -> Faculty, Student, and Parent receive notifications
    const adminNoticeRes = await srv.request('/api/notices', {
      method: 'POST',
      headers: srv.authHeaders(admin.token),
      body: JSON.stringify({
        title: 'Annual Exam Guidelines 2026',
        content: 'All students must arrive 15 minutes before their scheduled slot.',
        category: 'Academic Notice',
        targetAudience: 'All',
        priority: 'urgent',
      }),
    });
    assert.equal(adminNoticeRes.status, 201);
    const adminNoticeId = adminNoticeRes.body.notice.id;

    // Faculty sees Admin notice
    const facNotices = await srv.request('/api/notices', { headers: srv.authHeaders(teacher.token) });
    assert.equal(facNotices.status, 200);
    assert.ok(facNotices.body.notices.some((n: any) => n.id === adminNoticeId));

    // 2. Unauthorized faculty cannot publish school-wide notice (403)
    const badFacNotice = await srv.request('/api/notices', {
      method: 'POST',
      headers: srv.authHeaders(teacher.token),
      body: JSON.stringify({
        title: 'Unauthorized School Broadcast',
        content: 'Should be blocked.',
        targetAudience: 'All',
      }),
    });
    assert.equal(badFacNotice.status, 403);

    // 3. Faculty creates permitted class-specific notice -> pending_approval -> Admin approves -> Student & Parent notified
    const facNoticeRes = await srv.request('/api/notices', {
      method: 'POST',
      headers: srv.authHeaders(teacher.token),
      body: JSON.stringify({
        title: 'Class 10A Math Revision Sheet',
        content: 'Please complete Chapter 3 exercises before Friday.',
        category: 'Academic Notice',
        targetAudience: 'Students and Parents',
        classId: 'cls-10',
        divisionId: 'div-10a',
      }),
    });
    assert.equal(facNoticeRes.status, 201);
    assert.equal(facNoticeRes.body.notice.status, 'pending_approval');
    const facNoticeId = facNoticeRes.body.notice.id;

    // Before approval, student does not see pending faculty notice
    const stuNoticesBefore = await srv.request('/api/notices', { headers: srv.authHeaders(student.token) });
    assert.equal(stuNoticesBefore.body.notices.some((n: any) => n.id === facNoticeId), false);

    // Admin approves faculty notice
    const approveNotice = await srv.request(`/api/notices/${facNoticeId}/review`, {
      method: 'PATCH',
      headers: srv.authHeaders(admin.token),
      body: JSON.stringify({ action: 'approve', reviewNote: 'Approved for Class 10A' }),
    });
    assert.equal(approveNotice.status, 200);
    assert.equal(approveNotice.body.notice.status, 'approved');

    // Now Student and Parent see the approved faculty notice
    const stuNoticesAfter = await srv.request('/api/notices', { headers: srv.authHeaders(student.token) });
    assert.ok(stuNoticesAfter.body.notices.some((n: any) => n.id === facNoticeId));
    const parNoticesAfter = await srv.request('/api/notices', { headers: srv.authHeaders(parent.token) });
    assert.ok(parNoticesAfter.body.notices.some((n: any) => n.id === facNoticeId));

    const assignedSubjectId = teacher.user?.assignedSubjects?.[0]?.subjectId || 'subj-math-10';
    // 4. Faculty schedules & publishes an active exam (starting now) -> student & parent notified + Start Test action
    const now = Date.now();
    const activeExamRes = await srv.request('/api/teacher/exams', {
      method: 'POST',
      headers: srv.authHeaders(teacher.token),
      body: JSON.stringify({
        title: 'Live Notification Physics Quiz',
        classId: 'cls-10',
        divisionId: 'div-10a',
        subjectId: assignedSubjectId,
        status: 'published',
        startTime: new Date(now - 60_000).toISOString(),
        endTime: new Date(now + 30 * 60_000).toISOString(),
        durationMinutes: 20,
        passingScore: 40,
        questions: [
          {
            text: 'Unit of force is?',
            type: 'single',
            options: ['Newton', 'Joule', 'Watt', 'Volt'],
            correctAnswer: 'Newton',
            marks: 5,
          },
        ],
      }),
    });
    assert.equal(activeExamRes.status, 201, JSON.stringify(activeExamRes.body));
    const activeExamId = activeExamRes.body.exam.id;

    // Also create an exam and cancel it -> must NOT emit starting_now
    const cancelledExamRes = await srv.request('/api/teacher/exams', {
      method: 'POST',
      headers: srv.authHeaders(teacher.token),
      body: JSON.stringify({
        title: 'Cancelled Mock Quiz',
        classId: 'cls-10',
        divisionId: 'div-10a',
        subjectId: assignedSubjectId,
        status: 'draft',
        startTime: new Date(now - 60_000).toISOString(),
        endTime: new Date(now + 30 * 60_000).toISOString(),
        durationMinutes: 20,
        passingScore: 40,
        questions: [
          {
            text: '2 + 2 = ?',
            type: 'single',
            options: ['3', '4', '5', '6'],
            correctAnswer: '4',
            marks: 5,
          },
        ],
      }),
    });
    assert.equal(cancelledExamRes.status, 201);
    const cancelledExamId = cancelledExamRes.body.exam.id;
    const cancelPut = await srv.request(`/api/teacher/exams/${cancelledExamId}`, {
      method: 'PUT',
      headers: srv.authHeaders(teacher.token),
      body: JSON.stringify({ status: 'cancelled' }),
    });
    assert.equal(cancelPut.status, 200);

    // 5. Student fetches notifications -> gets published + starting_now (with Start Test action), NO cancelled start notif
    const stuNotifs1 = await srv.request('/api/notifications', { headers: srv.authHeaders(student.token) });
    assert.equal(stuNotifs1.status, 200);
    const startNotifs = stuNotifs1.body.notifications.filter(
      (n: any) => n.linkId === activeExamId && n.metadata?.action === 'start_test'
    );
    assert.equal(startNotifs.length, 1);
    assert.equal(startNotifs[0].linkTab, 'exams');
    assert.equal(
      stuNotifs1.body.notifications.some((n: any) => n.linkId === cancelledExamId && n.metadata?.action === 'start_test'),
      false
    );

    // Refreshing notifications again must NOT create duplicates
    const stuNotifs2 = await srv.request('/api/notifications', { headers: srv.authHeaders(student.token) });
    const startNotifsAfter = stuNotifs2.body.notifications.filter(
      (n: any) => n.linkId === activeExamId && n.metadata?.action === 'start_test'
    );
    assert.equal(startNotifsAfter.length, 1);

    // 6. Parent receives scheduled notification for their linked child
    const parNotifs = await srv.request('/api/notifications', { headers: srv.authHeaders(parent.token) });
    assert.equal(parNotifs.status, 200);
    assert.ok(parNotifs.body.notifications.some((n: any) => n.linkId === activeExamId && n.metadata?.childId));

    // 7. Mark as Read persists across re-login; unauthorized user cannot read/mark another user's notification
    const targetNotifId = startNotifs[0].id;
    const unauthMark = await srv.request(`/api/notifications/${targetNotifId}/read`, {
      method: 'PATCH',
      headers: srv.authHeaders(teacher.token),
    });
    assert.equal(unauthMark.status, 403);

    const markRes = await srv.request(`/api/notifications/${targetNotifId}/read`, {
      method: 'PATCH',
      headers: srv.authHeaders(student.token),
    });
    assert.equal(markRes.status, 200);

    const studentRelogin = await srv.login('student.demo', 'Student@Nexus2026', 'student');
    const stuNotifsRelogin = await srv.request('/api/notifications', { headers: srv.authHeaders(studentRelogin.token) });
    const persisted = stuNotifsRelogin.body.notifications.find((n: any) => n.id === targetNotifId);
    assert.equal(persisted.read, true);

    // 8. Admin Broadcast + Overview
    const bcastRes = await srv.request('/api/admin/notifications/broadcast', {
      method: 'POST',
      headers: srv.authHeaders(admin.token),
      body: JSON.stringify({
        title: 'Holiday Alert',
        message: 'School closed tomorrow.',
        roles: ['student', 'parent'],
        urgent: true,
      }),
    });
    assert.equal(bcastRes.status, 201);
    assert.ok(bcastRes.body.deliveredCount >= 2);

    const ovRes = await srv.request('/api/admin/notifications/overview', {
      headers: srv.authHeaders(admin.token),
    });
    assert.equal(ovRes.status, 200);
    assert.ok(ovRes.body.notifications.length > 0);
  } finally {
    if (srv) await srv.stop();
  }
});
