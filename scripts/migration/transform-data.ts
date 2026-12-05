import { normalizeQuestionType, validateAndNormalizeQuestionInput } from '../../src/lib/questionTypes.ts';
import { TransformedDataset } from './types.ts';

function toUtcIso(val: unknown, fallback?: string): string {
  if (typeof val === 'string' && val.trim()) {
    const d = new Date(val);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return fallback ?? new Date(0).toISOString();
}

export function transformSourceToPostgres(raw: Record<string, any>): TransformedDataset {
  const academic_years = (raw.academicYears || []).map((y: any) => ({
    id: String(y.id),
    name: String(y.name),
    is_current: Boolean(y.isCurrent),
  }));

  const classes = (raw.classes || []).map((c: any) => ({
    id: String(c.id),
    name: String(c.name),
    level: Number(c.level),
    archived: Boolean(c.archived),
  }));

  const divisions = (raw.divisions || []).map((d: any) => ({
    id: String(d.id),
    class_id: String(d.classId),
    name: String(d.name),
    room_number: d.roomNumber ?? null,
    archived: Boolean(d.archived),
  }));

  const subjects = (raw.subjects || []).map((s: any) => ({
    id: String(s.id),
    name: String(s.name),
    code: s.code ?? null,
    icon: s.icon ?? null,
  }));

  const class_subjects = (raw.classSubjects || []).map((cs: any) => ({
    class_id: String(cs.classId),
    subject_id: String(cs.subjectId),
  }));

  const users: Array<Record<string, any>> = [];
  const parentChildSet = new Set<string>();
  const parent_children: Array<Record<string, any>> = [];
  const teacherAssignSet = new Set<string>();
  const teacher_assignments: Array<Record<string, any>> = [];

  for (const u of raw.users || []) {
    users.push({
      id: String(u.id),
      name: String(u.name),
      username: String(u.username),
      email: u.email ?? null,
      phone: u.phone ?? null,
      role: String(u.role),
      password_hash: String(u.passwordHash),
      must_change_password: Boolean(u.mustChangePassword),
      roll_no: u.rollNo ?? null,
      employee_id: u.employeeId ?? null,
      class_id: u.classId ?? null,
      division_id: u.divisionId ?? null,
      bonus_points: u.bonusPoints !== undefined && u.bonusPoints !== null ? Number(u.bonusPoints) : 0,
      created_at: toUtcIso(u.createdAt),
      updated_at: u.updatedAt ? toUtcIso(u.updatedAt) : null,
    });

    if (u.role === 'parent') {
      const children = Array.isArray(u.linkedStudentIds)
        ? u.linkedStudentIds
        : Array.isArray(u.children)
          ? u.children
          : [];
      for (const sId of children) {
        const key = `${u.id}::${sId}`;
        if (!parentChildSet.has(key)) {
          parentChildSet.add(key);
          parent_children.push({ parent_id: String(u.id), student_id: String(sId) });
        }
      }
    }
    if (u.role === 'student') {
      const parents = [
        ...(typeof u.parentId === 'string' && u.parentId.trim() ? [u.parentId.trim()] : []),
        ...(Array.isArray(u.parentIds) ? u.parentIds : []),
      ];
      for (const pId of parents) {
        const key = `${pId}::${u.id}`;
        if (!parentChildSet.has(key)) {
          parentChildSet.add(key);
          parent_children.push({ parent_id: String(pId), student_id: String(u.id) });
        }
      }
    }
    if (u.role === 'teacher' && Array.isArray(u.assignedSubjects)) {
      for (const asgn of u.assignedSubjects) {
        const divId =
          asgn.divisionId && String(asgn.divisionId).trim() !== '' && asgn.divisionId !== 'all'
            ? String(asgn.divisionId).trim()
            : null;
        const key = `${u.id}::${asgn.classId}::${asgn.subjectId}::${divId ?? ''}`;
        if (!teacherAssignSet.has(key)) {
          teacherAssignSet.add(key);
          teacher_assignments.push({
            teacher_id: String(u.id),
            class_id: String(asgn.classId),
            division_id: divId,
            subject_id: String(asgn.subjectId),
          });
        }
      }
    }
  }

  const question_bank = (raw.questionBank || []).map((q: any) => {
    const res = validateAndNormalizeQuestionInput(q, { defaultPoints: 10 });
    const norm = 'question' in res ? res.question : q;
    const type = normalizeQuestionType(q.type, 'single')!;
    return {
      id: String(q.id),
      text: String(norm.text),
      type,
      options: norm.options ?? [],
      correct_answer: type === 'subjective' && !norm.correctAnswer ? null : norm.correctAnswer,
      tolerance: type === 'numerical' && norm.tolerance !== undefined ? Number(norm.tolerance) : null,
      explanation: norm.explanation || null,
      points: Number(norm.points),
      subject_id: String(q.subjectId),
      class_id: String(q.classId),
      chapter_name: q.chapterName || 'General Chapter',
      difficulty: q.difficulty || 'medium',
      teacher_id: q.teacherId ?? null,
      image_url: norm.imageUrl || null,
      created_at: toUtcIso(q.createdAt),
      updated_at: q.updatedAt ? toUtcIso(q.updatedAt) : null,
    };
  });

  const exams: Array<Record<string, any>> = [];
  const exam_questions: Array<Record<string, any>> = [];

  for (const ex of raw.exams || []) {
    const isAllDiv = Boolean(ex.isAllDivisions) || !ex.divisionId || ex.divisionId === 'all';
    exams.push({
      id: String(ex.id),
      title: String(ex.title),
      description: String(ex.description ?? ''),
      subject_id: String(ex.subjectId),
      class_id: String(ex.classId),
      division_id: isAllDiv ? null : String(ex.divisionId),
      is_all_divisions: isAllDiv,
      teacher_id: ex.teacherId ?? null,
      status: String(ex.status ?? 'draft'),
      start_time: toUtcIso(ex.startTime),
      end_time: toUtcIso(ex.endTime),
      duration_minutes: Number(ex.durationMinutes),
      passing_score: ex.passingScore !== undefined && ex.passingScore !== null ? Number(ex.passingScore) : 40,
      total_marks: ex.totalMarks !== undefined && ex.totalMarks !== null ? Number(ex.totalMarks) : 0,
      created_at: toUtcIso(ex.createdAt),
      updated_at: ex.updatedAt ? toUtcIso(ex.updatedAt) : null,
    });

    (ex.questions || []).forEach((eq: any, idx: number) => {
      const res = validateAndNormalizeQuestionInput(eq, { defaultPoints: 10 });
      const norm = 'question' in res ? res.question : eq;
      const type = normalizeQuestionType(eq.type, 'single')!;
      exam_questions.push({
        id: String(eq.id),
        exam_id: String(ex.id),
        position: eq.position !== undefined && eq.position !== null ? Number(eq.position) : idx,
        text: String(norm.text),
        type,
        options: norm.options ?? [],
        correct_answer: type === 'subjective' && !norm.correctAnswer ? null : norm.correctAnswer,
        tolerance: type === 'numerical' && norm.tolerance !== undefined ? Number(norm.tolerance) : null,
        explanation: norm.explanation || null,
        points: Number(norm.points),
        image_url: norm.imageUrl || null,
      });
    });
  }

  const exam_attempts = (raw.examAttempts || []).map((a: any) => ({
    id: String(a.id),
    exam_id: String(a.examId),
    student_id: String(a.studentId),
    started_at: toUtcIso(a.startedAt),
    completed_at: a.completedAt ? toUtcIso(a.completedAt) : null,
    saved_answers: a.savedAnswers ?? {},
    server_violation_count: Number(a.serverViolationCount ?? 0),
    processed_event_ids: Array.isArray(a.processedEventIds) ? a.processedEventIds : [],
    status: String(a.status ?? 'in_progress'),
    rescheduled: Boolean(a.rescheduled),
  }));

  const submissions = (raw.submissions || []).map((s: any) => ({
    id: String(s.id),
    exam_id: String(s.examId),
    student_id: String(s.studentId),
    class_id: String(s.classId),
    division_id: s.divisionId && s.divisionId !== 'all' ? String(s.divisionId) : null,
    answers: s.answers ?? {},
    manual_grades: s.manualGrades ?? {},
    feedback: s.feedback ?? {},
    question_evaluations: s.questionEvaluations ?? {},
    score: Number(s.score ?? 0),
    total_marks: Number(s.totalMarks ?? 0),
    percentage: Number(s.percentage ?? 0),
    passed: s.passed === undefined ? null : s.passed,
    evaluation_status: String(s.evaluationStatus ?? 'evaluated'),
    status: String(s.status ?? 'evaluated'),
    bonus_points_awarded: Number(s.bonusPointsAwarded ?? 0),
    bonus_points_reversed: Boolean(s.bonusPointsReversed),
    cheating_flagged: Boolean(s.cheatingFlagged),
    cheating_details: s.cheatingDetails ?? {},
    rescheduled: Boolean(s.rescheduled),
    rescheduled_at: s.rescheduledAt ? toUtcIso(s.rescheduledAt) : null,
    rescheduled_by: s.rescheduledBy ?? null,
    deleted: Boolean(s.deleted),
    idempotency_key: s.idempotencyKey ?? null,
    submitted_at: toUtcIso(s.submittedAt),
    evaluated_by: s.evaluatedBy ?? null,
    evaluated_at: s.evaluatedAt ? toUtcIso(s.evaluatedAt) : null,
  }));

  const submission_audits = (raw.submissionAudits || []).map((sa: any) => ({
    submission_id: String(sa.submissionId ?? sa.id),
    exam_id: sa.examId ?? null,
    student_id: sa.studentId ?? null,
    snapshot_payload: sa,
    archived_reason: String(sa.archivedReason ?? 'rescheduled'),
    archived_at: toUtcIso(sa.archivedAt ?? sa.deletedAt),
    archived_by: sa.archivedBy ?? sa.deletedBy ?? null,
  }));

  const login_audits = (raw.loginAudits || []).map((la: any) => ({
    id: String(la.id),
    occurred_at: toUtcIso(la.occurredAt ?? la.timestamp),
    user_id: la.userId ?? null,
    user_name: la.userName ?? null,
    role: String(la.role),
    identifier: String(la.identifier),
    ip_address: la.ipAddress ?? null,
    user_agent: la.userAgent ?? null,
    status: String(la.status),
    failure_reason: la.failureReason ?? null,
  }));

  const cheating_audits = (raw.cheatingAudits || []).map((ca: any) => ({
    id: String(ca.id),
    occurred_at: toUtcIso(ca.occurredAt ?? ca.timestamp),
    student_id: ca.studentId ?? null,
    student_name: ca.studentName ?? null,
    student_roll_no: ca.studentRollNo ?? null,
    exam_id: ca.examId ?? null,
    exam_title: ca.examTitle ?? null,
    violation_count: Number(ca.violationCount ?? 1),
    action_taken: String(ca.actionTaken),
    details: ca.details ?? null,
    superseded: Boolean(ca.superseded),
    superseded_at: ca.supersededAt ? toUtcIso(ca.supersededAt) : null,
    superseded_reason: ca.supersededReason ?? null,
    exam_deleted: Boolean(ca.examDeleted),
  }));

  const deleted_credential_audits = (raw.deletedCredentialAudits || []).map((da: any) => ({
    id: String(da.id),
    deleted_at: toUtcIso(da.deletedAt),
    deleted_user_id: String(da.deletedUserId),
    deleted_user_name: String(da.deletedUserName),
    role: String(da.role),
    identifier: String(da.identifier),
    deleted_by: String(da.deletedBy),
    reason: da.reason ?? null,
  }));

  const notifications: Array<Record<string, any>> = [];
  const notification_reads: Array<Record<string, any>> = [];
  for (const n of raw.appNotifications || []) {
    notifications.push({
      id: String(n.id),
      title: String(n.title),
      message: String(n.message),
      category: String(n.category ?? 'announcement'),
      target_role: String(n.targetRole ?? 'all'),
      target_user_id: n.targetUserId ?? null,
      link_tab: String(n.linkTab ?? 'exams'),
      link_id: n.linkId ?? null,
      metadata: n.metadata ?? {},
      event_key: n.eventKey ?? null,
      legacy_read_all: Boolean(n.read === true || n.legacyReadAll),
      created_at: toUtcIso(n.createdAt),
    });
    if (Array.isArray(n.readBy)) {
      for (const uid of new Set(n.readBy)) {
        notification_reads.push({ notification_id: String(n.id), user_id: String(uid) });
      }
    }
  }

  const study_materials = (raw.studyMaterials || []).map((m: any) => ({
    id: String(m.id),
    title: String(m.title),
    description: m.description ?? null,
    subject_id: String(m.subjectId),
    class_id: String(m.classId),
    division_id: m.divisionId && m.divisionId !== 'all' ? String(m.divisionId) : null,
    teacher_id: m.teacherId ?? null,
    type: String(m.type ?? 'file'),
    url: String(m.url),
    file_name: m.fileName ?? null,
    file_size: m.fileSize ?? null,
    created_at: toUtcIso(m.createdAt),
  }));

  const support_tickets: Array<Record<string, any>> = [];
  const ticket_replies: Array<Record<string, any>> = [];
  for (const t of raw.supportTickets || []) {
    support_tickets.push({
      id: String(t.id),
      parent_id: String(t.parentId),
      student_id: String(t.studentId),
      recipient_id: t.recipientId ?? null,
      subject: String(t.subject),
      category: String(t.category),
      message: String(t.message),
      status: String(t.status ?? 'Open'),
      priority: String(t.priority ?? 'medium'),
      created_at: toUtcIso(t.createdAt),
      updated_at: toUtcIso(t.updatedAt ?? t.createdAt),
    });
    if (Array.isArray(t.replies)) {
      for (const r of t.replies) {
        ticket_replies.push({
          id: String(r.id),
          ticket_id: String(t.id),
          sender_id: r.senderId ?? null,
          sender_name: String(r.senderName),
          sender_role: String(r.senderRole),
          message: String(r.message),
          created_at: toUtcIso(r.createdAt ?? r.timestamp),
        });
      }
    }
  }

  const school_notices = (raw.schoolNotices || []).map((sn: any) => ({
    id: String(sn.id),
    title: String(sn.title),
    content: String(sn.content),
    category: String(sn.category),
    target_audience: String(sn.targetAudience ?? 'All'),
    author_id: sn.authorId ?? null,
    author_name: String(sn.authorName),
    author_role: String(sn.authorRole),
    created_at: toUtcIso(sn.createdAt),
  }));

  const uploaded_files = (raw.uploadedFiles || []).map((f: any) => ({
    filename: String(f.filename),
    uploaded_by: f.uploadedBy ?? null,
    uploader_role: String(f.uploaderRole),
    is_private: Boolean(f.isPrivate),
    created_at: toUtcIso(f.createdAt),
  }));

  const cfg = raw.academicConfig || {};
  const academic_config = [
    {
      id: 'default',
      test_badges: cfg.testBadges ?? [],
      overall_badges: cfg.overallBadges ?? [],
      standing_tiers: cfg.standingTiers ?? [],
    },
  ];

  return {
    academic_years,
    classes,
    divisions,
    subjects,
    class_subjects,
    users,
    parent_children,
    teacher_assignments,
    question_bank,
    exams,
    exam_questions,
    exam_attempts,
    submissions,
    submission_audits,
    login_audits,
    cheating_audits,
    deleted_credential_audits,
    notifications,
    notification_reads,
    study_materials,
    support_tickets,
    ticket_replies,
    school_notices,
    uploaded_files,
    academic_config,
  };
}
