import type pg from 'pg';

export type DbContext = pg.PoolClient | undefined;

export type UserRole = 'superadmin' | 'teacher' | 'parent' | 'student';
export type ExamStatus = 'draft' | 'published' | 'completed' | 'cancelled';
export type CanonicalQuestionType =
  | 'single'
  | 'true_false'
  | 'multi'
  | 'short'
  | 'numerical'
  | 'fill_blank'
  | 'subjective';

export interface PaginationParams {
  page: number;
  limit: number;
}

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface AcademicYearRecord {
  id: string;
  name: string;
  isCurrent: boolean;
}

export interface ClassRecord {
  id: string;
  name: string;
  level: number;
  archived: boolean;
}

export interface DivisionRecord {
  id: string;
  classId: string;
  name: string;
  roomNumber?: string | null;
  archived: boolean;
}

export interface SubjectRecord {
  id: string;
  name: string;
  code?: string | null;
  icon?: string | null;
}

export interface TeacherAssignmentRecord {
  teacherId: string;
  classId: string;
  divisionId: string | null; // null = all divisions in class
  subjectId: string;
}

export interface UserRecord {
  id: string;
  name: string;
  username: string;
  email?: string | null;
  phone?: string | null;
  role: UserRole;
  passwordHash: string;
  mustChangePassword: boolean;
  rollNo?: string | null;
  employeeId?: string | null;
  classId?: string | null;
  divisionId?: string | null;
  bonusPoints: number;
  createdAt: string;
  updatedAt?: string | null;
}

export type PublicUserRecord = Omit<UserRecord, 'passwordHash'>;

export interface AuthCredentialsRecord {
  id: string;
  username: string;
  role: UserRole;
  passwordHash: string;
  mustChangePassword: boolean;
}

export interface LoginAuditRecord {
  id: string;
  occurredAt: string;
  userId?: string | null;
  userName?: string | null;
  role: string;
  identifier: string;
  ipAddress?: string | null;
  userAgent?: string | null;
  status: 'Success' | 'Failed';
  failureReason?: string | null;
}

export interface DeletedCredentialAuditInput {
  id: string;
  deletedUserName: string;
  role: string;
  identifier: string;
  deletedBy: string;
  reason?: string | null;
}

export interface QuestionBankRecord {
  id: string;
  text: string;
  type: CanonicalQuestionType;
  options: Array<{ id: string; text: string }>;
  correctAnswer: unknown;
  tolerance?: number | null;
  explanation?: string | null;
  points: number;
  subjectId: string;
  classId: string;
  chapterName: string;
  difficulty: string;
  teacherId?: string | null;
  imageUrl?: string | null;
  createdAt: string;
  updatedAt?: string | null;
}

export interface ExamQuestionRecord {
  id: string;
  examId: string;
  position: number;
  text: string;
  type: CanonicalQuestionType;
  options: Array<{ id: string; text: string }>;
  correctAnswer: unknown;
  tolerance?: number | null;
  explanation?: string | null;
  points: number;
  imageUrl?: string | null;
}

export interface ExamRecord {
  id: string;
  title: string;
  description: string;
  subjectId: string;
  classId: string;
  divisionId: string | null; // null when isAllDivisions === true
  isAllDivisions: boolean;
  teacherId?: string | null;
  status: ExamStatus;
  startTime: string;
  endTime: string;
  durationMinutes: number;
  passingScore: number;
  totalMarks: number;
  questions: ExamQuestionRecord[];
  createdAt: string;
  updatedAt?: string | null;
}

export interface ExamAttemptRecord {
  id: string;
  examId: string;
  studentId: string;
  startedAt: string;
  completedAt?: string | null;
  savedAnswers: Record<string, unknown>;
  serverViolationCount: number;
  processedEventIds: string[];
  status: 'in_progress' | 'completed' | 'expired' | 'rescheduled';
  rescheduled: boolean;
}

export interface SubmissionRecord {
  id: string;
  examId: string;
  studentId: string;
  classId: string;
  divisionId?: string | null;
  answers: Record<string, unknown>;
  manualGrades: Record<string, number>;
  feedback: Record<string, string>;
  questionEvaluations: Record<string, unknown>;
  score: number;
  totalMarks: number;
  percentage: number;
  passed: boolean | null;
  evaluationStatus: 'evaluated' | 'pending_manual';
  status: string;
  bonusPointsAwarded: number;
  bonusPointsReversed: boolean;
  cheatingFlagged: boolean;
  cheatingDetails: Record<string, unknown>;
  rescheduled: boolean;
  rescheduledAt?: string | null;
  rescheduledBy?: string | null;
  deleted: boolean;
  idempotencyKey?: string | null;
  submittedAt: string;
  evaluatedBy?: string | null;
  evaluatedAt?: string | null;
}

export interface NotificationRecord {
  id: string;
  title: string;
  message: string;
  category: string;
  targetRole: string;
  targetUserId?: string | null;
  linkTab: string;
  linkId?: string | null;
  metadata: Record<string, unknown>;
  eventKey?: string | null;
  legacyReadAll: boolean;
  createdAt: string;
}

export interface StudyMaterialRecord {
  id: string;
  title: string;
  description?: string | null;
  subjectId: string;
  classId: string;
  divisionId?: string | null;
  teacherId?: string | null;
  type: 'file' | 'link';
  url: string;
  fileName?: string | null;
  fileSize?: string | null;
  createdAt: string;
}

export interface SupportTicketRecord {
  id: string;
  parentId: string;
  studentId: string;
  recipientId?: string | null;
  subject: string;
  category: string;
  message: string;
  status: 'Open' | 'In Progress' | 'Resolved';
  priority: string;
  createdAt: string;
  updatedAt: string;
}

export interface UploadedFileMetadataRecord {
  filename: string;
  uploadedBy?: string | null;
  uploaderRole: string;
  isPrivate: boolean;
  createdAt: string;
}

// =============================================================================
// 8 Domain Repository Interfaces (Contracts Only)
// =============================================================================

export interface AcademicStructureRepo {
  // Academic Years
  listAcademicYears(tx?: DbContext): Promise<AcademicYearRecord[]>;
  getAcademicYearById(id: string, tx?: DbContext): Promise<AcademicYearRecord | null>;
  createAcademicYear(input: AcademicYearRecord, tx?: DbContext): Promise<AcademicYearRecord>;
  updateAcademicYear(id: string, patch: Partial<Omit<AcademicYearRecord, 'id'>>, tx?: DbContext): Promise<AcademicYearRecord | null>;
  setCurrentAcademicYear(id: string, tx?: DbContext): Promise<AcademicYearRecord>;

  // Classes
  listClasses(includeArchived?: boolean, tx?: DbContext): Promise<ClassRecord[]>;
  getClassById(id: string, tx?: DbContext): Promise<ClassRecord | null>;
  createClass(input: Omit<ClassRecord, 'archived'> & { archived?: boolean }, tx?: DbContext): Promise<ClassRecord>;
  updateClass(id: string, patch: Partial<Omit<ClassRecord, 'id'>>, tx?: DbContext): Promise<ClassRecord | null>;
  deleteClass(id: string, tx?: DbContext): Promise<boolean>;

  // Divisions
  listDivisions(classId?: string, includeArchived?: boolean, tx?: DbContext): Promise<DivisionRecord[]>;
  getDivisionById(id: string, tx?: DbContext): Promise<DivisionRecord | null>;
  createDivision(input: Omit<DivisionRecord, 'archived'> & { archived?: boolean }, tx?: DbContext): Promise<DivisionRecord>;
  updateDivision(id: string, patch: Partial<Omit<DivisionRecord, 'id'>>, tx?: DbContext): Promise<DivisionRecord | null>;
  deleteDivision(id: string, tx?: DbContext): Promise<boolean>;

  // Subjects
  listSubjects(tx?: DbContext): Promise<SubjectRecord[]>;
  getSubjectById(id: string, tx?: DbContext): Promise<SubjectRecord | null>;
  createSubject(input: SubjectRecord, tx?: DbContext): Promise<SubjectRecord>;
  updateSubject(id: string, patch: Partial<Omit<SubjectRecord, 'id'>>, tx?: DbContext): Promise<SubjectRecord | null>;
  deleteSubject(id: string, tx?: DbContext): Promise<boolean>;

  // Class-Subject Offerings
  listClassSubjects(classId?: string, tx?: DbContext): Promise<Array<{ classId: string; subjectId: string }>>;
  addClassSubject(classId: string, subjectId: string, tx?: DbContext): Promise<{ classId: string; subjectId: string }>;
  removeClassSubject(classId: string, subjectId: string, tx?: DbContext): Promise<boolean>;
  replaceClassSubjects(classId: string, subjectIds: string[], tx?: DbContext): Promise<Array<{ classId: string; subjectId: string }>>;

  // Academic Config
  getAcademicConfig(tx?: DbContext): Promise<Record<string, unknown>>;
  updateAcademicConfig(config: Record<string, unknown>, tx?: DbContext): Promise<void>;
}

export interface UserAuthRepo {
  listUsers(
    filters?: { role?: UserRole; classId?: string; divisionId?: string; search?: string },
    pagination?: PaginationParams,
    tx?: DbContext
  ): Promise<PaginatedResult<PublicUserRecord>>;
  findById(userId: string, tx?: DbContext): Promise<PublicUserRecord | null>;
  findByIdentifier(identifier: string, tx?: DbContext): Promise<PublicUserRecord | null>;
  findAuthCredentialsByIdentifier(
    identifier: string,
    expectedRole?: UserRole,
    tx?: DbContext
  ): Promise<AuthCredentialsRecord | null>;
  createUser(user: UserRecord, tx?: DbContext): Promise<PublicUserRecord>;
  updateUser(
    userId: string,
    patch: Partial<Pick<PublicUserRecord, 'name' | 'email' | 'phone' | 'rollNo' | 'employeeId' | 'classId' | 'divisionId' | 'mustChangePassword'>>,
    tx?: DbContext
  ): Promise<PublicUserRecord | null>;
  updatePasswordHash(
    userId: string,
    passwordHash: string,
    mustChangePassword: boolean,
    tx?: DbContext
  ): Promise<boolean>;
  deleteUser(userId: string, audit: DeletedCredentialAuditInput, tx?: DbContext): Promise<boolean>;

  // Parent-Child Relationships
  getLinkedChildIds(parentId: string, tx?: DbContext): Promise<string[]>;
  getLinkedParentIds(studentId: string, tx?: DbContext): Promise<string[]>;
  linkParentChild(parentId: string, studentId: string, tx?: DbContext): Promise<void>;
  unlinkParentChild(parentId: string, studentId: string, tx?: DbContext): Promise<boolean>;
  replaceParentChildren(parentId: string, studentIds: string[], tx?: DbContext): Promise<void>;

  // Teacher Assignments
  getTeacherAssignments(teacherId: string, tx?: DbContext): Promise<TeacherAssignmentRecord[]>;
  listTeachersByClassOrSubject(
    filters: { classId: string; divisionId?: string | null; subjectId?: string },
    tx?: DbContext
  ): Promise<PublicUserRecord[]>;
  addTeacherAssignment(assignment: TeacherAssignmentRecord, tx?: DbContext): Promise<TeacherAssignmentRecord>;
  removeTeacherAssignment(assignment: TeacherAssignmentRecord, tx?: DbContext): Promise<boolean>;
  replaceTeacherAssignments(teacherId: string, assignments: TeacherAssignmentRecord[], tx?: DbContext): Promise<void>;

  // Bonus & Login Audits
  adjustStudentBonusPoints(studentId: string, delta: number, tx?: DbContext): Promise<number>;
  recordLoginAudit(audit: Omit<LoginAuditRecord, 'occurredAt'> & { occurredAt?: string }, tx?: DbContext): Promise<void>;
  listLoginAudits(
    filters?: { userId?: string; status?: 'Success' | 'Failed' },
    pagination?: PaginationParams,
    tx?: DbContext
  ): Promise<PaginatedResult<LoginAuditRecord>>;
}

export interface QuestionScopeActor {
  id: string;
  role: 'superadmin' | 'teacher';
}

export interface QuestionBankRepo {
  listQuestions(
    filters: {
      classId?: string;
      subjectId?: string;
      chapterName?: string;
      teacherId?: string;
      type?: CanonicalQuestionType | string;
    },
    pagination?: PaginationParams,
    tx?: DbContext
  ): Promise<PaginatedResult<QuestionBankRecord>>;
  findById(questionId: string, tx?: DbContext): Promise<QuestionBankRecord | null>;
  createQuestion(
    question: QuestionBankRecord,
    tx?: DbContext,
    actor?: QuestionScopeActor
  ): Promise<QuestionBankRecord>;
  createQuestionsBulk(
    questions: QuestionBankRecord[],
    tx?: DbContext,
    actor?: QuestionScopeActor
  ): Promise<QuestionBankRecord[]>;
  updateQuestion(
    questionId: string,
    patch: Partial<QuestionBankRecord>,
    tx?: DbContext,
    actor?: QuestionScopeActor
  ): Promise<QuestionBankRecord | null>;
  deleteQuestion(questionId: string, tx?: DbContext, actor?: QuestionScopeActor): Promise<boolean>;
}

export interface ExamRepo {
  listExams(
    filters: {
      classId?: string;
      divisionId?: string;
      subjectId?: string;
      status?: ExamStatus;
      teacherId?: string;
      scheduledAfter?: string;
      scheduledBefore?: string;
    },
    pagination?: PaginationParams,
    tx?: DbContext
  ): Promise<PaginatedResult<ExamRecord>>;
  findById(examId: string, tx?: DbContext): Promise<ExamRecord | null>;
  createExamWithQuestions(
    exam: ExamRecord,
    tx?: DbContext,
    actor?: QuestionScopeActor
  ): Promise<ExamRecord>;
  updateExamWithQuestions(
    examId: string,
    exam: ExamRecord,
    replaceQuestions: boolean,
    tx?: DbContext,
    actor?: QuestionScopeActor
  ): Promise<ExamRecord | null>;
  updateExamStatus(
    examId: string,
    status: ExamStatus,
    tx?: DbContext,
    actor?: QuestionScopeActor
  ): Promise<ExamRecord | null>;
  deleteExam(examId: string, tx?: DbContext, actor?: QuestionScopeActor): Promise<boolean>;
}

export interface AttemptScopeActor {
  id: string;
  role: UserRole;
  linkedChildIds?: string[];
}

export interface ProctoringEventInput {
  auditId: string;
  examId: string;
  studentId: string;
  eventId?: string | null;
  violationCount?: number;
  reason?: string | null;
  studentName?: string | null;
  studentRollNo?: string | null;
  examTitle?: string | null;
  now?: Date;
}

export interface ProctoringEventResult {
  duplicate: boolean;
  violationCount: number;
  actionTaken: string;
  attemptId: string;
}

export interface AttemptSubmissionRepo {
  findAttemptById(
    attemptId: string,
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<ExamAttemptRecord | null>;
  getActiveAttempt(
    examId: string,
    studentId: string,
    forUpdate?: boolean,
    tx?: DbContext
  ): Promise<ExamAttemptRecord | null>;
  listAttempts(
    filters: { examId?: string; studentId?: string; status?: ExamAttemptRecord['status'] },
    pagination?: PaginationParams,
    tx?: DbContext
  ): Promise<PaginatedResult<ExamAttemptRecord>>;
  createOrGetAttempt(attempt: ExamAttemptRecord, tx?: DbContext): Promise<ExamAttemptRecord>;
  saveAttemptAnswers(
    attemptId: string,
    answersPatch: Record<string, unknown>,
    tx?: DbContext,
    opts?: { studentId?: string; now?: Date }
  ): Promise<ExamAttemptRecord | null>;
  markAttemptExpired(attemptId: string, tx?: DbContext): Promise<ExamAttemptRecord | null>;
  findActiveSubmission(examId: string, studentId: string, tx?: DbContext): Promise<SubmissionRecord | null>;
  findByIdempotencyKey(examId: string, studentId: string, key: string, tx?: DbContext): Promise<SubmissionRecord | null>;
  findSubmissionById(
    submissionId: string,
    forUpdate?: boolean,
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<SubmissionRecord | null>;
  listSubmissions(
    filters: {
      examId?: string;
      studentId?: string;
      classId?: string;
      evaluationStatus?: 'evaluated' | 'pending_manual';
    },
    pagination?: PaginationParams,
    tx?: DbContext
  ): Promise<PaginatedResult<SubmissionRecord>>;
  createSubmission(
    submission: SubmissionRecord,
    tx?: DbContext,
    opts?: { now?: Date; enforceDeadline?: boolean }
  ): Promise<SubmissionRecord>;
  updateSubmissionEvaluation(
    submissionId: string,
    patch: Partial<SubmissionRecord>,
    tx?: DbContext,
    actor?: QuestionScopeActor
  ): Promise<SubmissionRecord | null>;
  markSubmissionRescheduled(submissionId: string, archivedBy: string, tx?: DbContext): Promise<void>;
  deleteSubmissionAndArchive(submissionId: string, deletedBy: string, tx?: DbContext): Promise<SubmissionRecord>;
  reverseBonusPointsOnce(submissionId: string, tx?: DbContext): Promise<number>;
  recordCheatingAudit(audit: Record<string, unknown>, tx?: DbContext): Promise<void>;
  recordProctoringEvent(input: ProctoringEventInput, tx?: DbContext): Promise<ProctoringEventResult>;
}

export interface NotificationRepo {
  listVisibleForUser(
    params: { userId: string; role: UserRole; linkedChildIds: string[]; unreadOnly?: boolean },
    pagination?: PaginationParams,
    tx?: DbContext
  ): Promise<PaginatedResult<NotificationRecord & { read: boolean }>>;
  findById(
    notificationId: string,
    tx?: DbContext,
    visibility?: { userId: string; role: UserRole; linkedChildIds: string[] }
  ): Promise<NotificationRecord | null>;
  createIfNotExists(notification: NotificationRecord, tx?: DbContext): Promise<boolean>;
  markReadForUser(
    notificationId: string,
    userId: string,
    tx?: DbContext,
    visibility?: { role: UserRole; linkedChildIds: string[] }
  ): Promise<void>;
  markAllReadForUser(userId: string, visibleIds: string[], tx?: DbContext): Promise<void>;
}

export interface CommunicationRepo {
  listNotices(audience?: string, tx?: DbContext): Promise<Array<Record<string, unknown>>>;
  createNotice(notice: Record<string, unknown>, tx?: DbContext): Promise<Record<string, unknown>>;
  listStudyMaterials(
    filters: { classId?: string; subjectId?: string; divisionId?: string; teacherId?: string },
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<StudyMaterialRecord[]>;
  createStudyMaterial(
    material: StudyMaterialRecord,
    tx?: DbContext,
    actor?: QuestionScopeActor
  ): Promise<StudyMaterialRecord>;
  deleteStudyMaterial(materialId: string, tx?: DbContext, actor?: QuestionScopeActor): Promise<boolean>;
  listSupportTickets(
    filters: { parentId?: string; recipientId?: string; status?: SupportTicketRecord['status'] },
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<SupportTicketRecord[]>;
  createSupportTicket(
    ticket: SupportTicketRecord,
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<SupportTicketRecord>;
  addTicketReply(
    ticketId: string,
    reply: Record<string, unknown>,
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<void>;
}

export interface AuditRepo {
  listLoginAudits(
    filters: { userId?: string; status?: 'Success' | 'Failed' },
    pagination?: PaginationParams,
    actor?: AttemptScopeActor,
    tx?: DbContext
  ): Promise<PaginatedResult<LoginAuditRecord>>;
  listCheatingAudits(
    filters: { examId?: string; studentId?: string; includeSuperseded?: boolean },
    pagination?: PaginationParams,
    actor?: AttemptScopeActor,
    tx?: DbContext
  ): Promise<PaginatedResult<Record<string, unknown>>>;
  listSubmissionAudits(
    filters: { examId?: string; studentId?: string },
    pagination?: PaginationParams,
    actor?: AttemptScopeActor,
    tx?: DbContext
  ): Promise<PaginatedResult<Record<string, unknown>>>;
  listDeletedCredentialAudits(
    filters: { deletedBy?: string; role?: UserRole },
    pagination?: PaginationParams,
    actor?: AttemptScopeActor,
    tx?: DbContext
  ): Promise<PaginatedResult<DeletedCredentialAuditInput & { deletedAt: string }>>;
}

export interface SchoolNoticeRecord {
  id: string;
  title: string;
  content: string;
  category: string;
  targetAudience: string;
  status?: 'pending_approval' | 'approved' | 'rejected' | 'withdrawn';
  priority?: 'normal' | 'urgent';
  isPinned?: boolean;
  classId?: string | null;
  divisionId?: string | null;
  subjectId?: string | null;
  expiresAt?: string | null;
  attachmentName?: string | null;
  attachmentUrl?: string | null;
  reviewedBy?: string | null;
  reviewNote?: string | null;
  authorId?: string | null;
  authorName: string;
  authorRole: string;
  createdAt: string;
  updatedAt?: string | null;
}

export interface StorageMetadataRepo {
  findByFilename(
    filename: string,
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<UploadedFileMetadataRecord | null>;
  listFileMetadata(
    filters?: { uploadedBy?: string; isPrivate?: boolean },
    pagination?: PaginationParams,
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<PaginatedResult<UploadedFileMetadataRecord>>;
  upsertFileMetadata(
    meta: UploadedFileMetadataRecord,
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<UploadedFileMetadataRecord>;
  deleteFileMetadata(
    filename: string,
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<boolean>;
}

export interface RepositoriesBundle {
  academicStructure: AcademicStructureRepo;
  userAuth: UserAuthRepo;
  questionBank: QuestionBankRepo;
  exams: ExamRepo;
  attemptsAndSubmissions: AttemptSubmissionRepo;
  notifications: NotificationRepo;
  communications: CommunicationRepo;
  storageMetadata: StorageMetadataRepo;
  audits: AuditRepo;
}
