import crypto from 'node:crypto';
import fs from 'node:fs';
import { validateAndNormalizeQuestionInput } from '../../src/lib/questionTypes.ts';
import {
  CollectionStats,
  FindingSeverity,
  RUNTIME_EXCLUDED_KEYS,
  SOURCE_COLLECTION_KEYS,
  ValidationFinding,
  ValidationReport,
} from './types.ts';

const VALID_ROLES = new Set(['superadmin', 'teacher', 'parent', 'student']);
const VALID_EXAM_STATUSES = new Set(['draft', 'published', 'completed', 'cancelled']);
const VALID_TICKET_STATUSES = new Set(['Open', 'In Progress', 'Resolved']);

export function computeFileSha256(content: Buffer | string): string {
  return crypto.createHash('sha256').update(content).digest('hex').toUpperCase();
}

export function readAndVerifySourceFile(
  sourcePath: string,
  expectedSha256?: string
): { raw: Record<string, any>; sha256: string } {
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`Source JSON file does not exist: ${sourcePath}`);
  }
  const buf = fs.readFileSync(sourcePath);
  const sha256 = computeFileSha256(buf);
  if (expectedSha256 && sha256 !== expectedSha256.toUpperCase()) {
    throw new Error(`Source SHA-256 mismatch: expected ${expectedSha256.toUpperCase()}, got ${sha256}.`);
  }
  const parsed = JSON.parse(buf.toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Source JSON root must be a plain object.');
  }
  return { raw: parsed, sha256 };
}

function isValidIsoDate(val: unknown): boolean {
  if (typeof val !== 'string' || !val.trim()) return false;
  return !Number.isNaN(new Date(val).getTime());
}

export function validateSourceData(raw: Record<string, any>, sourceSha256 = ''): ValidationReport {
  const findings: ValidationFinding[] = [];
  const statsMap = new Map<string, CollectionStats>();

  const addFinding = (
    severity: FindingSeverity,
    collection: string,
    code: string,
    message: string,
    recordId?: string,
    remediation?: string
  ) => {
    findings.push({ severity, collection, recordId, code, message, remediation });
  };

  // 1. Validate root collections presence & types, and report excluded/unmapped keys
  const knownSourceSet = new Set<string>(SOURCE_COLLECTION_KEYS as readonly string[]);
  const runtimeExcludedSet = new Set<string>(RUNTIME_EXCLUDED_KEYS as readonly string[]);
  for (const rawKey of Object.keys(raw)) {
    if (runtimeExcludedSet.has(rawKey)) {
      addFinding(
        'INFO',
        rawKey,
        'RUNTIME_EXCLUDED_COLLECTION',
        `Runtime-only key "${rawKey}" is intentionally excluded from PostgreSQL migration.`
      );
    } else if (!knownSourceSet.has(rawKey)) {
      addFinding(
        'INFO',
        rawKey,
        'UNMAPPED_COLLECTION',
        `Unmapped top-level JSON key "${rawKey}" has no PostgreSQL destination table and will not be migrated.`
      );
    }
  }

  for (const key of SOURCE_COLLECTION_KEYS) {
    if (key === 'academicConfig') {
      const cfg = raw[key];
      const valid = cfg && typeof cfg === 'object' && !Array.isArray(cfg);
      statsMap.set(key, { collection: key, total: cfg ? 1 : 0, valid: valid ? 1 : 0, invalid: valid ? 0 : 1 });
      if (!valid) {
        addFinding('ERROR', key, 'INVALID_COLLECTION_TYPE', 'academicConfig must be a non-null object.');
      }
    } else {
      const arr = raw[key];
      if (!Array.isArray(arr)) {
        statsMap.set(key, { collection: key, total: 0, valid: 0, invalid: 1 });
        addFinding('ERROR', key, 'MISSING_OR_INVALID_COLLECTION', `Collection "${key}" must be an array.`);
      } else {
        statsMap.set(key, { collection: key, total: arr.length, valid: arr.length, invalid: 0 });
      }
    }
  }

  const markInvalid = (col: string) => {
    const st = statsMap.get(col);
    if (st && st.valid > 0) {
      st.valid--;
      st.invalid++;
    }
  };

  const trackUniqueIds = (col: string, items: any[], idField = 'id'): Set<string> => {
    const ids = new Set<string>();
    for (const item of items) {
      const id = typeof item?.[idField] === 'string' ? item[idField].trim() : '';
      if (!id) {
        markInvalid(col);
        addFinding('ERROR', col, 'MISSING_ID', `Record missing required "${idField}".`);
        continue;
      }
      if (ids.has(id)) {
        markInvalid(col);
        addFinding('ERROR', col, 'DUPLICATE_ID', `Duplicate ${idField} "${id}" in "${col}".`, id);
        continue;
      }
      ids.add(id);
    }
    return ids;
  };

  const academicYears = Array.isArray(raw.academicYears) ? raw.academicYears : [];
  const classes = Array.isArray(raw.classes) ? raw.classes : [];
  const divisions = Array.isArray(raw.divisions) ? raw.divisions : [];
  const subjects = Array.isArray(raw.subjects) ? raw.subjects : [];
  const classSubjects = Array.isArray(raw.classSubjects) ? raw.classSubjects : [];
  const users = Array.isArray(raw.users) ? raw.users : [];
  const questionBank = Array.isArray(raw.questionBank) ? raw.questionBank : [];
  const exams = Array.isArray(raw.exams) ? raw.exams : [];
  const examAttempts = Array.isArray(raw.examAttempts) ? raw.examAttempts : [];
  const submissions = Array.isArray(raw.submissions) ? raw.submissions : [];
  const studyMaterials = Array.isArray(raw.studyMaterials) ? raw.studyMaterials : [];
  const supportTickets = Array.isArray(raw.supportTickets) ? raw.supportTickets : [];
  const schoolNotices = Array.isArray(raw.schoolNotices) ? raw.schoolNotices : [];
  const appNotifications = Array.isArray(raw.appNotifications) ? raw.appNotifications : [];
  const uploadedFiles = Array.isArray(raw.uploadedFiles) ? raw.uploadedFiles : [];
  const loginAudits = Array.isArray(raw.loginAudits) ? raw.loginAudits : [];
  const cheatingAudits = Array.isArray(raw.cheatingAudits) ? raw.cheatingAudits : [];
  const submissionAudits = Array.isArray(raw.submissionAudits) ? raw.submissionAudits : [];
  const deletedCredentialAudits = Array.isArray(raw.deletedCredentialAudits) ? raw.deletedCredentialAudits : [];

  // Track unique IDs
  trackUniqueIds('academicYears', academicYears);
  const classIds = trackUniqueIds('classes', classes);
  const divisionIds = trackUniqueIds('divisions', divisions);
  const subjectIds = trackUniqueIds('subjects', subjects);
  const userIds = trackUniqueIds('users', users);
  trackUniqueIds('questionBank', questionBank);
  const examIds = trackUniqueIds('exams', exams);
  trackUniqueIds('examAttempts', examAttempts);
  trackUniqueIds('submissions', submissions);
  trackUniqueIds('studyMaterials', studyMaterials);
  trackUniqueIds('supportTickets', supportTickets);
  trackUniqueIds('schoolNotices', schoolNotices);
  trackUniqueIds('appNotifications', appNotifications);
  trackUniqueIds('uploadedFiles', uploadedFiles, 'filename');
  trackUniqueIds('loginAudits', loginAudits);
  trackUniqueIds('cheatingAudits', cheatingAudits);
  trackUniqueIds('deletedCredentialAudits', deletedCredentialAudits);

  // Academic years single-current invariant
  const currentYears = academicYears.filter((y) => Boolean(y?.isCurrent));
  if (currentYears.length > 1) {
    addFinding('ERROR', 'academicYears', 'MULTIPLE_CURRENT_YEARS', 'More than one academic year is marked current.');
  }

  // Divisions -> Classes
  const divisionClassMap = new Map<string, string>();
  for (const d of divisions) {
    if (d?.id) divisionClassMap.set(d.id, d.classId);
    if (!d?.classId || !classIds.has(d.classId)) {
      markInvalid('divisions');
      addFinding('ERROR', 'divisions', 'MISSING_CLASS_REF', `Division "${d?.id}" references missing class "${d?.classId}".`, d?.id);
    }
  }

  // ClassSubjects
  for (const cs of classSubjects) {
    if (!classIds.has(cs?.classId) || !subjectIds.has(cs?.subjectId)) {
      markInvalid('classSubjects');
      addFinding('ERROR', 'classSubjects', 'INVALID_CLASS_SUBJECT', `classSubjects entry (${cs?.classId}, ${cs?.subjectId}) references missing class or subject.`);
    }
  }

  // Users, Parent-Child reconciliation, Teacher Assignments
  const userRoleMap = new Map<string, string>();
  const usernamesSeen = new Set<string>();
  const parentDeclaredChildren = new Map<string, Set<string>>();
  const studentDeclaredParents = new Map<string, Set<string>>();

  for (const u of users) {
    if (!u?.id) continue;
    if (!VALID_ROLES.has(u.role)) {
      markInvalid('users');
      addFinding('ERROR', 'users', 'INVALID_ROLE', `User "${u.id}" has invalid role "${u.role}".`, u.id);
      continue;
    }
    userRoleMap.set(u.id, u.role);
    const uname = typeof u.username === 'string' ? u.username.trim().toLowerCase() : '';
    if (!uname) {
      markInvalid('users');
      addFinding('ERROR', 'users', 'MISSING_USERNAME', `User "${u.id}" is missing username.`, u.id);
    } else if (usernamesSeen.has(uname)) {
      markInvalid('users');
      addFinding('ERROR', 'users', 'DUPLICATE_USERNAME', `Duplicate username "${uname}".`, u.id);
    } else {
      usernamesSeen.add(uname);
    }

    if (typeof u.passwordHash !== 'string' || !u.passwordHash.trim()) {
      markInvalid('users');
      addFinding('ERROR', 'users', 'MISSING_PASSWORD_HASH', `User "${u.id}" is missing passwordHash.`, u.id);
    }

    if (u.role === 'parent') {
      const children = new Set<string>();
      const rawChildren = Array.isArray(u.linkedStudentIds)
        ? u.linkedStudentIds
        : Array.isArray(u.children)
          ? u.children
          : [];
      for (const sid of rawChildren) {
        if (typeof sid === 'string' && sid.trim()) children.add(sid.trim());
      }
      parentDeclaredChildren.set(u.id, children);
    }
    if (u.role === 'student') {
      const parents = new Set<string>();
      if (typeof u.parentId === 'string' && u.parentId.trim()) parents.add(u.parentId.trim());
      if (Array.isArray(u.parentIds)) {
        for (const pid of u.parentIds) {
          if (typeof pid === 'string' && pid.trim()) parents.add(pid.trim());
        }
      }
      studentDeclaredParents.set(u.id, parents);
    }
  }

  // Reconcile parent-child links & detect contradictions
  for (const [pId, childIds] of parentDeclaredChildren.entries()) {
    for (const sId of childIds) {
      if (pId === sId) {
        addFinding('ERROR', 'users', 'SELF_LINK_PARENT_CHILD', `Parent "${pId}" cannot link to themselves.`, pId);
      } else if (!userIds.has(sId) || userRoleMap.get(sId) !== 'student') {
        addFinding('ERROR', 'users', 'MISSING_LINKED_STUDENT', `Parent "${pId}" references invalid student "${sId}".`, pId);
      } else {
        const sParents = studentDeclaredParents.get(sId);
        if (sParents && sParents.size > 0 && !sParents.has(pId)) {
          addFinding('ERROR', 'users', 'PARENT_CHILD_CONTRADICTION', `Contradictory parent-child link between parent "${pId}" and student "${sId}".`, pId);
        }
      }
    }
  }
  for (const [sId, pIds] of studentDeclaredParents.entries()) {
    for (const pId of pIds) {
      if (!userIds.has(pId) || userRoleMap.get(pId) !== 'parent') {
        addFinding('ERROR', 'users', 'MISSING_LINKED_PARENT', `Student "${sId}" references invalid parent "${pId}".`, sId);
      } else {
        const pChildren = parentDeclaredChildren.get(pId);
        if (pChildren && pChildren.size > 0 && !pChildren.has(sId)) {
          addFinding('ERROR', 'users', 'PARENT_CHILD_CONTRADICTION', `Student "${sId}" declares parent "${pId}", but parent record omits "${sId}".`, sId);
        }
      }
    }
  }

  // Teacher assignments
  for (const u of users) {
    if (u?.role === 'teacher' && Array.isArray(u.assignedSubjects)) {
      for (const asgn of u.assignedSubjects) {
        if (!classIds.has(asgn?.classId) || !subjectIds.has(asgn?.subjectId)) {
          addFinding('ERROR', 'users', 'INVALID_TEACHER_ASSIGNMENT', `Teacher "${u.id}" has invalid assignment (${asgn?.classId}, ${asgn?.subjectId}).`, u.id);
        }
        if (asgn?.divisionId && asgn.divisionId !== 'all' && divisionClassMap.get(asgn.divisionId) !== asgn.classId) {
          addFinding('ERROR', 'users', 'INVALID_ASSIGNMENT_DIVISION', `Teacher "${u.id}" division "${asgn.divisionId}" does not belong to class "${asgn.classId}".`, u.id);
        }
      }
    }
  }

  // QuestionBank
  for (const q of questionBank) {
    if (!classIds.has(q?.classId) || !subjectIds.has(q?.subjectId)) {
      markInvalid('questionBank');
      addFinding('ERROR', 'questionBank', 'INVALID_QUESTION_SCOPE', `Question "${q?.id}" references missing class or subject.`, q?.id);
      continue;
    }
    const res = validateAndNormalizeQuestionInput(q, { defaultPoints: 10 });
    if (!('question' in res)) {
      markInvalid('questionBank');
      addFinding('ERROR', 'questionBank', 'INVALID_QUESTION_PAYLOAD', `Question "${q?.id}": ${res.error}`, q?.id);
    }
  }

  // Exams
  for (const ex of exams) {
    if (!classIds.has(ex?.classId) || !subjectIds.has(ex?.subjectId)) {
      markInvalid('exams');
      addFinding('ERROR', 'exams', 'INVALID_EXAM_SCOPE', `Exam "${ex?.id}" references missing class or subject.`, ex?.id);
    }
    if (ex?.divisionId && ex.divisionId !== 'all' && !divisionIds.has(ex.divisionId)) {
      markInvalid('exams');
      addFinding('ERROR', 'exams', 'INVALID_EXAM_DIVISION', `Exam "${ex?.id}" references missing division "${ex.divisionId}".`, ex?.id);
    }
    if (!VALID_EXAM_STATUSES.has(ex?.status)) {
      markInvalid('exams');
      addFinding('ERROR', 'exams', 'INVALID_EXAM_STATUS', `Exam "${ex?.id}" has invalid status "${ex?.status}".`, ex?.id);
    }
    if (!isValidIsoDate(ex?.startTime) || !isValidIsoDate(ex?.endTime) || new Date(ex.endTime) <= new Date(ex.startTime)) {
      markInvalid('exams');
      addFinding('ERROR', 'exams', 'INVALID_EXAM_WINDOW', `Exam "${ex?.id}" has invalid startTime/endTime window.`, ex?.id);
    }
    if (typeof ex?.durationMinutes !== 'number' || ex.durationMinutes <= 0) {
      markInvalid('exams');
      addFinding('ERROR', 'exams', 'INVALID_DURATION', `Exam "${ex?.id}" durationMinutes must be > 0.`, ex?.id);
    }
    if (Array.isArray(ex?.questions)) {
      for (const eq of ex.questions) {
        const res = validateAndNormalizeQuestionInput(eq, { defaultPoints: 10 });
        if (!('question' in res)) {
          markInvalid('exams');
          addFinding('ERROR', 'exams', 'INVALID_EXAM_QUESTION', `Exam "${ex?.id}" question "${eq?.id}": ${res.error}`, ex?.id);
        }
      }
    }
  }

  // Attempts & Submissions
  for (const att of examAttempts) {
    if (!examIds.has(att?.examId) || !userIds.has(att?.studentId)) {
      markInvalid('examAttempts');
      addFinding('ERROR', 'examAttempts', 'INVALID_ATTEMPT_REF', `Attempt "${att?.id}" references missing exam or student.`, att?.id);
    }
  }
  for (const sub of submissions) {
    if (!examIds.has(sub?.examId) || !userIds.has(sub?.studentId) || !classIds.has(sub?.classId)) {
      markInvalid('submissions');
      addFinding('ERROR', 'submissions', 'INVALID_SUBMISSION_REF', `Submission "${sub?.id}" references missing exam, student, or class.`, sub?.id);
    }
  }

  // Study materials & Support tickets
  for (const mat of studyMaterials) {
    if (!classIds.has(mat?.classId) || !subjectIds.has(mat?.subjectId)) {
      markInvalid('studyMaterials');
      addFinding('ERROR', 'studyMaterials', 'INVALID_MATERIAL_SCOPE', `Study material "${mat?.id}" references missing class or subject.`, mat?.id);
    }
    if (typeof mat?.url === 'string' && mat.url.startsWith('data:')) {
      markInvalid('studyMaterials');
      addFinding('ERROR', 'studyMaterials', 'INLINE_DATA_URI', `Study material "${mat?.id}" contains inline data URI.`, mat?.id);
    }
  }
  for (const tkt of supportTickets) {
    if (!userIds.has(tkt?.parentId) || !userIds.has(tkt?.studentId)) {
      markInvalid('supportTickets');
      addFinding('ERROR', 'supportTickets', 'INVALID_TICKET_USERS', `Support ticket "${tkt?.id}" references missing parent or student.`, tkt?.id);
    }
    if (tkt?.status && !VALID_TICKET_STATUSES.has(tkt.status)) {
      markInvalid('supportTickets');
      addFinding('ERROR', 'supportTickets', 'INVALID_TICKET_STATUS', `Support ticket "${tkt?.id}" has invalid status "${tkt.status}".`, tkt?.id);
    }
  }

  // Historical audits: preserve orphan references as INFO/WARNING, never fatal
  for (const sa of submissionAudits) {
    if (sa?.examId && !examIds.has(sa.examId)) {
      addFinding('INFO', 'submissionAudits', 'HISTORICAL_EXAM_ORPHAN', `Historical submission audit "${sa?.submissionId ?? sa?.id}" references deleted/absent exam "${sa.examId}" (preserved).`);
    }
  }

  const errorCount = findings.filter((f) => f.severity === 'ERROR').length;
  const warningCount = findings.filter((f) => f.severity === 'WARNING').length;
  const infoCount = findings.filter((f) => f.severity === 'INFO').length;

  return {
    ok: errorCount === 0,
    sourceSha256,
    collectionStats: Array.from(statsMap.values()),
    findings,
    errorCount,
    warningCount,
    infoCount,
  };
}
