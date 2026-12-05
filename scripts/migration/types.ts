export type FindingSeverity = 'ERROR' | 'WARNING' | 'INFO';

export interface ValidationFinding {
  severity: FindingSeverity;
  collection: string;
  recordId?: string;
  code: string;
  message: string;
  remediation?: string;
}

export interface CollectionStats {
  collection: string;
  total: number;
  valid: number;
  invalid: number;
}

export interface ValidationReport {
  ok: boolean;
  sourceSha256: string;
  collectionStats: CollectionStats[];
  findings: ValidationFinding[];
  errorCount: number;
  warningCount: number;
  infoCount: number;
}

export interface SourceToTableMappingEntry {
  sourceCollection: string;
  targetTables: string[];
  transformation: string;
  relationshipNotes: string;
}

export const SOURCE_COLLECTION_KEYS = [
  'academicYears',
  'classes',
  'divisions',
  'subjects',
  'classSubjects',
  'users',
  'questionBank',
  'loginAudits',
  'cheatingAudits',
  'deletedCredentialAudits',
  'schoolNotices',
  'academicConfig',
  'appNotifications',
  'exams',
  'submissions',
  'submissionAudits',
  'studyMaterials',
  'supportTickets',
  'examAttempts',
  'uploadedFiles',
] as const;

export const RUNTIME_EXCLUDED_KEYS = [
  'loginRateLimits',
  'aiThreads',
  'GeminiServicePool',
] as const;

export const IMPORT_DEPENDENCY_ORDER = [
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
  'login_audits',
  'cheating_audits',
  'deleted_credential_audits',
  'notifications',
  'notification_reads',
  'study_materials',
  'support_tickets',
  'ticket_replies',
  'school_notices',
  'uploaded_files',
  'academic_config',
] as const;

export type TargetTableName = (typeof IMPORT_DEPENDENCY_ORDER)[number];

export interface TransformedDataset {
  academic_years: Array<Record<string, any>>;
  classes: Array<Record<string, any>>;
  divisions: Array<Record<string, any>>;
  subjects: Array<Record<string, any>>;
  class_subjects: Array<Record<string, any>>;
  users: Array<Record<string, any>>;
  parent_children: Array<Record<string, any>>;
  teacher_assignments: Array<Record<string, any>>;
  question_bank: Array<Record<string, any>>;
  exams: Array<Record<string, any>>;
  exam_questions: Array<Record<string, any>>;
  exam_attempts: Array<Record<string, any>>;
  submissions: Array<Record<string, any>>;
  submission_audits: Array<Record<string, any>>;
  login_audits: Array<Record<string, any>>;
  cheating_audits: Array<Record<string, any>>;
  deleted_credential_audits: Array<Record<string, any>>;
  notifications: Array<Record<string, any>>;
  notification_reads: Array<Record<string, any>>;
  study_materials: Array<Record<string, any>>;
  support_tickets: Array<Record<string, any>>;
  ticket_replies: Array<Record<string, any>>;
  school_notices: Array<Record<string, any>>;
  uploaded_files: Array<Record<string, any>>;
  academic_config: Array<Record<string, any>>;
}

export interface DryRunReport {
  ok: boolean;
  sourcePath: string;
  sourceSha256: string;
  validation: ValidationReport;
  plannedCounts: Record<TargetTableName, number>;
  targetSchemaMissingTables: string[];
  targetConflicts: Array<{ table: string; id: string }>;
}

export interface ImportReport {
  ok: boolean;
  runId: string;
  sourceSha256: string;
  schemaVersion: string;
  toolVersion: string;
  status: 'completed' | 'failed';
  insertedCounts: Record<TargetTableName, number>;
  errorMessage?: string;
}

export interface ParityTableResult {
  table: TargetTableName;
  sourceCount: number;
  targetCount: number;
  countMatch: boolean;
  sourceHash: string;
  targetHash: string;
  valueMatch: boolean;
}

export interface ParityReport {
  ok: boolean;
  tables: ParityTableResult[];
  mismatches: string[];
}

export interface RollbackReport {
  ok: boolean;
  runId: string;
  dryRun: boolean;
  deletedCounts: Partial<Record<TargetTableName, number>>;
}

export const PROTECTED_DATABASE_NAMES = ['nexus_ranaji_dev', 'postgres', 'production', 'prod'] as const;
export const TOOL_VERSION = '4a5-1.0.0';
export const EXPECTED_SCHEMA_VERSION = '001_initial_schema';
