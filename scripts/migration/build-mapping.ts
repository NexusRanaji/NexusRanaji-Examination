import { RUNTIME_EXCLUDED_KEYS, SOURCE_COLLECTION_KEYS, SourceToTableMappingEntry } from './types.ts';

export const SOURCE_TO_TABLE_MAPPING: SourceToTableMappingEntry[] = [
  {
    sourceCollection: 'academicYears',
    targetTables: ['academic_years'],
    transformation: 'Direct 1:1 mapping; normalize isCurrent -> is_current boolean.',
    relationshipNotes: 'Partial unique index uq_academic_years_single_current enforces <= 1 current year.',
  },
  {
    sourceCollection: 'classes',
    targetTables: ['classes'],
    transformation: 'Direct 1:1 mapping; preserve id, name, level, archived.',
    relationshipNotes: 'Referenced by divisions, class_subjects, users, question_bank, exams, study_materials.',
  },
  {
    sourceCollection: 'divisions',
    targetTables: ['divisions'],
    transformation: 'Direct 1:1 mapping; roomNumber -> room_number.',
    relationshipNotes: 'FK class_id -> classes(id) ON DELETE RESTRICT.',
  },
  {
    sourceCollection: 'subjects',
    targetTables: ['subjects'],
    transformation: 'Direct 1:1 mapping; preserve id, name, code, icon.',
    relationshipNotes: 'Referenced by class_subjects, teacher_assignments, question_bank, exams, study_materials.',
  },
  {
    sourceCollection: 'classSubjects',
    targetTables: ['class_subjects'],
    transformation: 'Direct composite mapping (class_id, subject_id).',
    relationshipNotes: 'M:N join between classes and subjects.',
  },
  {
    sourceCollection: 'users',
    targetTables: ['users', 'parent_children', 'teacher_assignments'],
    transformation: 'Normalize user rows; extract parent-child links into parent_children and assignedSubjects into teacher_assignments.',
    relationshipNotes: 'parent_children enforces parent_id <> student_id; teacher_assignments normalizes empty/"all" divisionId to NULL.',
  },
  {
    sourceCollection: 'questionBank',
    targetTables: ['question_bank'],
    transformation: 'Normalize canonical question type; serialize options and correctAnswer to JSONB; preserve 0 points/tolerance.',
    relationshipNotes: 'FKs to subjects, classes, users(teacher_id).',
  },
  {
    sourceCollection: 'exams',
    targetTables: ['exams', 'exam_questions'],
    transformation: 'Normalize divisionId="all"/null to is_all_divisions=TRUE; extract questions[] into exam_questions with deterministic position.',
    relationshipNotes: 'exam_questions stores exam-scoped snapshots independently of question_bank.',
  },
  {
    sourceCollection: 'examAttempts',
    targetTables: ['exam_attempts'],
    transformation: 'Direct mapping; serialize savedAnswers & processedEventIds as JSONB; normalize timestamps to UTC.',
    relationshipNotes: 'uq_exam_attempts_active enforces <= 1 non-rescheduled attempt per (exam_id, student_id).',
  },
  {
    sourceCollection: 'submissions',
    targetTables: ['submissions'],
    transformation: 'Serialize answers, manualGrades, feedback, questionEvaluations, cheatingDetails as JSONB; preserve null passed for pending_manual.',
    relationshipNotes: 'uq_submissions_active_exam_student & uq_submissions_idempotency.',
  },
  {
    sourceCollection: 'submissionAudits',
    targetTables: ['submission_audits'],
    transformation: 'Preserve full submission snapshot in snapshot_payload JSONB; archived_reason in (rescheduled, exam_deleted, deleted).',
    relationshipNotes: 'Append-only historical archive (no FK constraint so deleted exams/users stay auditable).',
  },
  {
    sourceCollection: 'loginAudits',
    targetTables: ['login_audits'],
    transformation: 'Direct mapping; normalize occurredAt to UTC TIMESTAMPTZ.',
    relationshipNotes: 'Append-only audit table.',
  },
  {
    sourceCollection: 'cheatingAudits',
    targetTables: ['cheating_audits'],
    transformation: 'Direct mapping; preserve superseded and examDeleted flags.',
    relationshipNotes: 'Retained even if exam is deleted.',
  },
  {
    sourceCollection: 'deletedCredentialAudits',
    targetTables: ['deleted_credential_audits'],
    transformation: 'Direct mapping; preserve deletedAt, deletedBy, reason.',
    relationshipNotes: 'Append-only deletion audit.',
  },
  {
    sourceCollection: 'appNotifications',
    targetTables: ['notifications', 'notification_reads'],
    transformation: 'Extract readBy[] into notification_reads; preserve legacy read:true as legacy_read_all.',
    relationshipNotes: 'uq_notifications_event_recipient prevents duplicate lifecycle notifications.',
  },
  {
    sourceCollection: 'studyMaterials',
    targetTables: ['study_materials'],
    transformation: 'Direct metadata mapping; normalize "all" divisionId to NULL.',
    relationshipNotes: 'Stores file URL/reference only, never raw binary bytes.',
  },
  {
    sourceCollection: 'supportTickets',
    targetTables: ['support_tickets', 'ticket_replies'],
    transformation: 'Extract nested replies[] into ticket_replies preserving chronological order.',
    relationshipNotes: 'FKs to users(parent_id, student_id, recipient_id).',
  },
  {
    sourceCollection: 'schoolNotices',
    targetTables: ['school_notices'],
    transformation: 'Direct mapping; normalize createdAt to UTC TIMESTAMPTZ.',
    relationshipNotes: 'FK author_id -> users(id) ON DELETE SET NULL.',
  },
  {
    sourceCollection: 'uploadedFiles',
    targetTables: ['uploaded_files'],
    transformation: 'Direct metadata mapping; preserve filename PK, uploadedBy, isPrivate.',
    relationshipNotes: 'Physical files remain in object/file storage.',
  },
  {
    sourceCollection: 'academicConfig',
    targetTables: ['academic_config'],
    transformation: 'Singleton id="default"; serialize testBadges, overallBadges, standingTiers as JSONB.',
    relationshipNotes: 'CHECK (id = \'default\').',
  },
];

export function verifyMappingCompleteness(): {
  ok: boolean;
  unmappedCollections: string[];
  excludedRuntimeKeys: readonly string[];
} {
  const mappedSet = new Set(SOURCE_TO_TABLE_MAPPING.map((m) => m.sourceCollection));
  const unmappedCollections = SOURCE_COLLECTION_KEYS.filter((k) => !mappedSet.has(k));
  return {
    ok: unmappedCollections.length === 0,
    unmappedCollections,
    excludedRuntimeKeys: RUNTIME_EXCLUDED_KEYS,
  };
}
