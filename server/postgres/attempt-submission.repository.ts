import pg from 'pg';
import { gradeQuestionResponse, normalizeQuestionType } from '../../src/lib/questionTypes.ts';
import { AppDatabaseError, mapPostgresError } from './errors.ts';
import { PoolLike } from './pool.ts';
import {
  AttemptScopeActor,
  AttemptSubmissionRepo,
  DbContext,
  ExamAttemptRecord,
  PaginatedResult,
  PaginationParams,
  ProctoringEventInput,
  ProctoringEventResult,
  QuestionScopeActor,
  SubmissionRecord,
} from './repositories.ts';
import { withTransaction } from './transaction.ts';

export const EXAM_SUBMIT_GRACE_MS = 60 * 1000;

const ATTEMPT_COLUMNS = `
  id, exam_id, student_id, started_at, completed_at, saved_answers,
  server_violation_count, processed_event_ids, status, rescheduled
`;

const SUBMISSION_COLUMNS = `
  id, exam_id, student_id, class_id, division_id, answers, manual_grades,
  feedback, question_evaluations, score, total_marks, percentage, passed,
  evaluation_status, status, bonus_points_awarded, bonus_points_reversed,
  cheating_flagged, cheating_details, rescheduled, rescheduled_at,
  rescheduled_by, deleted, idempotency_key, submitted_at, evaluated_by, evaluated_at
`;

function assertNonEmpty(val: unknown, field: string): string {
  const s = typeof val === 'string' ? val.trim() : '';
  if (!s) {
    throw new AppDatabaseError({
      code: 'VALIDATION_ERROR',
      httpStatus: 400,
      message: `${field} is required and cannot be empty.`,
    });
  }
  return s;
}

function normalizePagination(pagination?: PaginationParams): { page: number; limit: number; offset: number } {
  const page = Math.max(1, Math.floor(Number(pagination?.page ?? 1) || 1));
  const limit = Math.min(5000, Math.max(1, Math.floor(Number(pagination?.limit ?? 50) || 50)));
  return { page, limit, offset: (page - 1) * limit };
}

function toIso(val: unknown): string {
  return val instanceof Date ? val.toISOString() : String(val);
}

function mapAttemptRow(row: any): ExamAttemptRecord {
  return {
    id: String(row.id),
    examId: String(row.exam_id),
    studentId: String(row.student_id),
    startedAt: toIso(row.started_at),
    completedAt: row.completed_at ? toIso(row.completed_at) : null,
    savedAnswers:
      row.saved_answers && typeof row.saved_answers === 'object' && !Array.isArray(row.saved_answers)
        ? row.saved_answers
        : {},
    serverViolationCount: Number(row.server_violation_count ?? 0),
    processedEventIds: Array.isArray(row.processed_event_ids)
      ? row.processed_event_ids.map(String)
      : [],
    status: row.status as ExamAttemptRecord['status'],
    rescheduled: Boolean(row.rescheduled),
  };
}

function mapSubmissionRow(row: any): SubmissionRecord {
  return {
    id: String(row.id),
    examId: String(row.exam_id),
    studentId: String(row.student_id),
    classId: String(row.class_id),
    divisionId: row.division_id ?? null,
    answers: row.answers && typeof row.answers === 'object' ? row.answers : {},
    manualGrades: row.manual_grades && typeof row.manual_grades === 'object' ? row.manual_grades : {},
    feedback: row.feedback && typeof row.feedback === 'object' ? row.feedback : {},
    questionEvaluations:
      row.question_evaluations && typeof row.question_evaluations === 'object'
        ? row.question_evaluations
        : {},
    score: Number(row.score),
    totalMarks: Number(row.total_marks),
    percentage: Number(row.percentage),
    passed: row.passed === null || row.passed === undefined ? null : Boolean(row.passed),
    evaluationStatus: row.evaluation_status as 'evaluated' | 'pending_manual',
    status: String(row.status),
    bonusPointsAwarded: Number(row.bonus_points_awarded ?? 0),
    bonusPointsReversed: Boolean(row.bonus_points_reversed),
    cheatingFlagged: Boolean(row.cheating_flagged),
    cheatingDetails:
      row.cheating_details && typeof row.cheating_details === 'object' ? row.cheating_details : {},
    rescheduled: Boolean(row.rescheduled),
    rescheduledAt: row.rescheduled_at ? toIso(row.rescheduled_at) : null,
    rescheduledBy: row.rescheduled_by ?? null,
    deleted: Boolean(row.deleted),
    idempotencyKey: row.idempotency_key ?? null,
    submittedAt: toIso(row.submitted_at),
    evaluatedBy: row.evaluated_by ?? null,
    evaluatedAt: row.evaluated_at ? toIso(row.evaluated_at) : null,
  };
}

export function computeServerAttemptTiming(
  exam: { duration_minutes: number; end_time: string | Date },
  attempt: { started_at: string | Date } | null,
  nowMs: number
) {
  const durationMin = Number(exam.duration_minutes);
  const totalDurationMs = (Number.isFinite(durationMin) && durationMin > 0 ? durationMin : 30) * 60 * 1000;
  const windowEndMs = new Date(exam.end_time).getTime();
  const hasWindowEnd = Number.isFinite(windowEndMs);

  let personalDeadlineMs = hasWindowEnd ? windowEndMs : nowMs + totalDurationMs;
  if (attempt?.started_at) {
    const startedMs = new Date(attempt.started_at).getTime();
    if (Number.isFinite(startedMs)) {
      const personalOnlyMs = startedMs + totalDurationMs;
      personalDeadlineMs = hasWindowEnd ? Math.min(personalOnlyMs, windowEndMs) : personalOnlyMs;
    }
  }

  return {
    personalDeadlineMs,
    remainingSeconds: Math.max(0, Math.floor((personalDeadlineMs - nowMs) / 1000)),
    isExpired: nowMs > personalDeadlineMs,
    isBeyondGrace: nowMs > personalDeadlineMs + EXAM_SUBMIT_GRACE_MS,
  };
}

export class PostgresAttemptSubmissionRepository implements AttemptSubmissionRepo {
  constructor(private readonly pool: PoolLike) {}

  private query<R extends pg.QueryResultRow = any>(
    tx: DbContext | undefined,
    sql: string,
    params?: any[]
  ): Promise<pg.QueryResult<R>> {
    return tx ? tx.query<R>(sql, params) : this.pool.query<R>(sql, params);
  }

  private async runInTx<T>(
    tx: DbContext | undefined,
    fn: (client: pg.PoolClient) => Promise<T>
  ): Promise<T> {
    if (tx) return fn(tx);
    return withTransaction(this.pool, fn);
  }

  private enforceActorReadAccess(
    actor: AttemptScopeActor | undefined,
    studentId: string
  ): void {
    if (!actor) return;
    if (actor.role === 'student' && actor.id !== studentId) {
      throw new AppDatabaseError({
        code: 'FORBIDDEN_ACCESS',
        httpStatus: 403,
        message: 'Students can only access their own attempts and submissions.',
      });
    }
    if (actor.role === 'parent') {
      const children = actor.linkedChildIds ?? [];
      if (!children.includes(studentId)) {
        throw new AppDatabaseError({
          code: 'FORBIDDEN_ACCESS',
          httpStatus: 403,
          message: 'Parents can only access linked children records.',
        });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Attempts & Answer Saving
  // ---------------------------------------------------------------------------

  public async findAttemptById(
    attemptId: string,
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<ExamAttemptRecord | null> {
    const cleanId = assertNonEmpty(attemptId, 'Attempt id');
    try {
      const res = await this.query(
        tx,
        `SELECT ${ATTEMPT_COLUMNS} FROM exam_attempts WHERE id = $1`,
        [cleanId]
      );
      if (res.rows.length === 0) return null;
      const attempt = mapAttemptRow(res.rows[0]);
      this.enforceActorReadAccess(actor, attempt.studentId);
      return attempt;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async getActiveAttempt(
    examId: string,
    studentId: string,
    forUpdate = false,
    tx?: DbContext
  ): Promise<ExamAttemptRecord | null> {
    const cleanExamId = assertNonEmpty(examId, 'Exam id');
    const cleanStudentId = assertNonEmpty(studentId, 'Student id');
    try {
      const lock = forUpdate ? 'FOR UPDATE' : '';
      const res = await this.query(
        tx,
        `SELECT ${ATTEMPT_COLUMNS}
         FROM exam_attempts
         WHERE exam_id = $1 AND student_id = $2 AND rescheduled = FALSE
         LIMIT 1 ${lock}`,
        [cleanExamId, cleanStudentId]
      );
      return res.rows[0] ? mapAttemptRow(res.rows[0]) : null;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async listAttempts(
    filters: { examId?: string; studentId?: string; status?: ExamAttemptRecord['status'] } = {},
    pagination?: PaginationParams,
    tx?: DbContext
  ): Promise<PaginatedResult<ExamAttemptRecord>> {
    const { page, limit, offset } = normalizePagination(pagination);
    const clauses: string[] = [];
    const params: any[] = [];

    if (filters.examId) {
      params.push(filters.examId.trim());
      clauses.push(`exam_id = $${params.length}`);
    }
    if (filters.studentId) {
      params.push(filters.studentId.trim());
      clauses.push(`student_id = $${params.length}`);
    }
    if (filters.status) {
      params.push(filters.status);
      clauses.push(`status = $${params.length}`);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM exam_attempts ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);

      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT ${ATTEMPT_COLUMNS}
         FROM exam_attempts ${where}
         ORDER BY started_at DESC, id ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map(mapAttemptRow),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async createOrGetAttempt(attempt: ExamAttemptRecord, tx?: DbContext): Promise<ExamAttemptRecord> {
    const id = assertNonEmpty(attempt.id, 'Attempt id');
    const examId = assertNonEmpty(attempt.examId, 'Exam id');
    const studentId = assertNonEmpty(attempt.studentId, 'Student id');

    try {
      return await this.runInTx(tx, async (client) => {
        const existing = await this.getActiveAttempt(examId, studentId, true, client);
        if (existing) return existing;

        const examRes = await client.query('SELECT id, status FROM exams WHERE id = $1', [examId]);
        if (examRes.rows.length === 0) {
          throw new AppDatabaseError({ code: 'NOT_FOUND', httpStatus: 404, message: `Exam "${examId}" not found.` });
        }
        if (examRes.rows[0].status !== 'published') {
          throw new AppDatabaseError({
            code: 'EXAM_NOT_PUBLISHED',
            httpStatus: 400,
            message: 'Exam is not published for student attempts.',
          });
        }

        const res = await client.query(
          `INSERT INTO exam_attempts (
             id, exam_id, student_id, started_at, completed_at, saved_answers,
             server_violation_count, processed_event_ids, status, rescheduled
           ) VALUES ($1, $2, $3, $4, NULL, $5::jsonb, 0, '[]'::jsonb, 'in_progress', FALSE)
           RETURNING ${ATTEMPT_COLUMNS}`,
          [
            id,
            examId,
            studentId,
            attempt.startedAt || new Date().toISOString(),
            JSON.stringify(attempt.savedAnswers ?? {}),
          ]
        );
        return mapAttemptRow(res.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async saveAttemptAnswers(
    attemptId: string,
    answersPatch: Record<string, unknown>,
    tx?: DbContext,
    opts?: { studentId?: string; now?: Date }
  ): Promise<ExamAttemptRecord | null> {
    const cleanId = assertNonEmpty(attemptId, 'Attempt id');
    if (!answersPatch || typeof answersPatch !== 'object' || Array.isArray(answersPatch)) {
      throw new AppDatabaseError({
        code: 'VALIDATION_ERROR',
        httpStatus: 400,
        message: 'answersPatch must be a non-null JSON object.',
      });
    }

    try {
      return await this.runInTx(tx, async (client) => {
        const curRes = await client.query(
          `SELECT ${ATTEMPT_COLUMNS} FROM exam_attempts WHERE id = $1 FOR UPDATE`,
          [cleanId]
        );
        if (curRes.rows.length === 0) return null;
        const attempt = mapAttemptRow(curRes.rows[0]);

        if (opts?.studentId && attempt.studentId !== opts.studentId) {
          throw new AppDatabaseError({
            code: 'FORBIDDEN_OWNERSHIP',
            httpStatus: 403,
            message: 'Cannot save answers to another student attempt.',
          });
        }

        if (attempt.status === 'completed' || attempt.status === 'rescheduled' || attempt.rescheduled) {
          throw new AppDatabaseError({
            code: 'ATTEMPT_CLOSED',
            httpStatus: 400,
            message: `Attempt "${cleanId}" is ${attempt.status} and cannot be modified.`,
          });
        }

        const examRes = await client.query(
          'SELECT id, duration_minutes, end_time FROM exams WHERE id = $1',
          [attempt.examId]
        );
        if (examRes.rows.length === 0) {
          throw new AppDatabaseError({ code: 'NOT_FOUND', httpStatus: 404, message: 'Linked exam not found.' });
        }

        const nowMs = (opts?.now ?? new Date()).getTime();
        const timing = computeServerAttemptTiming(
          examRes.rows[0],
          { started_at: attempt.startedAt },
          nowMs
        );
        if (attempt.status === 'expired' || timing.isExpired) {
          if (attempt.status !== 'expired' && !tx) {
            await this.pool.query(`UPDATE exam_attempts SET status = 'expired' WHERE id = $1`, [cleanId]);
          }
          throw new AppDatabaseError({
            code: 'ATTEMPT_EXPIRED',
            httpStatus: 403,
            message: 'Examination timer has expired. Further answer updates are not permitted.',
          });
        }

        const qRes = await client.query('SELECT id FROM exam_questions WHERE exam_id = $1', [attempt.examId]);
        const validQIds = new Set(qRes.rows.map((r: any) => String(r.id)));
        for (const qId of Object.keys(answersPatch)) {
          if (!validQIds.has(qId)) {
            throw new AppDatabaseError({
              code: 'INVALID_QUESTION_ID',
              httpStatus: 400,
              message: `Question "${qId}" does not belong to exam "${attempt.examId}".`,
            });
          }
        }

        const merged = { ...attempt.savedAnswers, ...answersPatch };
        const updRes = await client.query(
          `UPDATE exam_attempts SET saved_answers = $1::jsonb WHERE id = $2 RETURNING ${ATTEMPT_COLUMNS}`,
          [JSON.stringify(merged), cleanId]
        );
        return mapAttemptRow(updRes.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async markAttemptExpired(attemptId: string, tx?: DbContext): Promise<ExamAttemptRecord | null> {
    const cleanId = assertNonEmpty(attemptId, 'Attempt id');
    try {
      return await this.runInTx(tx, async (client) => {
        const curRes = await client.query(
          `SELECT ${ATTEMPT_COLUMNS} FROM exam_attempts WHERE id = $1 FOR UPDATE`,
          [cleanId]
        );
        if (curRes.rows.length === 0) return null;
        const cur = mapAttemptRow(curRes.rows[0]);
        if (cur.status === 'completed' || cur.status === 'rescheduled') {
          throw new AppDatabaseError({
            code: 'ATTEMPT_CLOSED',
            httpStatus: 400,
            message: `Cannot expire attempt in "${cur.status}" state.`,
          });
        }
        const updRes = await client.query(
          `UPDATE exam_attempts SET status = 'expired' WHERE id = $1 RETURNING ${ATTEMPT_COLUMNS}`,
          [cleanId]
        );
        return mapAttemptRow(updRes.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  // ---------------------------------------------------------------------------
  // Submissions, Grading & Idempotency
  // ---------------------------------------------------------------------------

  public async findActiveSubmission(
    examId: string,
    studentId: string,
    tx?: DbContext
  ): Promise<SubmissionRecord | null> {
    const cleanExamId = assertNonEmpty(examId, 'Exam id');
    const cleanStudentId = assertNonEmpty(studentId, 'Student id');
    try {
      const res = await this.query(
        tx,
        `SELECT ${SUBMISSION_COLUMNS}
         FROM submissions
         WHERE exam_id = $1 AND student_id = $2 AND rescheduled = FALSE AND deleted = FALSE
         LIMIT 1`,
        [cleanExamId, cleanStudentId]
      );
      return res.rows[0] ? mapSubmissionRow(res.rows[0]) : null;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async findByIdempotencyKey(
    examId: string,
    studentId: string,
    key: string,
    tx?: DbContext
  ): Promise<SubmissionRecord | null> {
    const cleanExamId = assertNonEmpty(examId, 'Exam id');
    const cleanStudentId = assertNonEmpty(studentId, 'Student id');
    const cleanKey = assertNonEmpty(key, 'Idempotency key');
    try {
      const res = await this.query(
        tx,
        `SELECT ${SUBMISSION_COLUMNS}
         FROM submissions
         WHERE exam_id = $1 AND student_id = $2 AND idempotency_key = $3 AND rescheduled = FALSE AND deleted = FALSE
         LIMIT 1`,
        [cleanExamId, cleanStudentId, cleanKey]
      );
      return res.rows[0] ? mapSubmissionRow(res.rows[0]) : null;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async findSubmissionById(
    submissionId: string,
    forUpdate = false,
    tx?: DbContext,
    actor?: AttemptScopeActor
  ): Promise<SubmissionRecord | null> {
    const cleanId = assertNonEmpty(submissionId, 'Submission id');
    try {
      const lock = forUpdate ? 'FOR UPDATE' : '';
      const res = await this.query(
        tx,
        `SELECT ${SUBMISSION_COLUMNS} FROM submissions WHERE id = $1 ${lock}`,
        [cleanId]
      );
      if (res.rows.length === 0) return null;
      const sub = mapSubmissionRow(res.rows[0]);
      this.enforceActorReadAccess(actor, sub.studentId);
      return sub;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async listSubmissions(
    filters: {
      examId?: string;
      studentId?: string;
      classId?: string;
      evaluationStatus?: 'evaluated' | 'pending_manual';
    } = {},
    pagination?: PaginationParams,
    tx?: DbContext
  ): Promise<PaginatedResult<SubmissionRecord>> {
    const { page, limit, offset } = normalizePagination(pagination);
    const clauses: string[] = ['rescheduled = FALSE', 'deleted = FALSE'];
    const params: any[] = [];

    if (filters.examId) {
      params.push(filters.examId.trim());
      clauses.push(`exam_id = $${params.length}`);
    }
    if (filters.studentId) {
      params.push(filters.studentId.trim());
      clauses.push(`student_id = $${params.length}`);
    }
    if (filters.classId) {
      params.push(filters.classId.trim());
      clauses.push(`class_id = $${params.length}`);
    }
    if (filters.evaluationStatus) {
      params.push(filters.evaluationStatus);
      clauses.push(`evaluation_status = $${params.length}`);
    }

    const where = `WHERE ${clauses.join(' AND ')}`;
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM submissions ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);

      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT ${SUBMISSION_COLUMNS}
         FROM submissions ${where}
         ORDER BY submitted_at DESC, id ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map(mapSubmissionRow),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async createSubmission(
    submission: SubmissionRecord,
    tx?: DbContext,
    opts?: { now?: Date; enforceDeadline?: boolean }
  ): Promise<SubmissionRecord> {
    const id = assertNonEmpty(submission.id, 'Submission id');
    const examId = assertNonEmpty(submission.examId, 'Exam id');
    const studentId = assertNonEmpty(submission.studentId, 'Student id');

    try {
      return await this.runInTx(tx, async (client) => {
        if (submission.idempotencyKey) {
          const replay = await this.findByIdempotencyKey(examId, studentId, submission.idempotencyKey, client);
          if (replay) return replay;
        }

        const existingActive = await this.findActiveSubmission(examId, studentId, client);
        if (existingActive) {
          throw new AppDatabaseError({
            code: 'DUPLICATE_SUBMISSION',
            httpStatus: 409,
            message: 'An active submission already exists for this student and exam.',
          });
        }

        const examRes = await client.query(
          `SELECT id, class_id, division_id, status, start_time, end_time, duration_minutes, passing_score, total_marks
           FROM exams WHERE id = $1`,
          [examId]
        );
        if (examRes.rows.length === 0) {
          throw new AppDatabaseError({ code: 'NOT_FOUND', httpStatus: 404, message: `Exam "${examId}" not found.` });
        }
        const exam = examRes.rows[0];
        if (exam.status !== 'published') {
          throw new AppDatabaseError({
            code: 'EXAM_NOT_PUBLISHED',
            httpStatus: 400,
            message: 'Cannot submit to an unpublished exam.',
          });
        }

        const activeAttempt = await this.getActiveAttempt(examId, studentId, true, client);
        if (activeAttempt && (activeAttempt.status === 'completed' || activeAttempt.status === 'expired')) {
          throw new AppDatabaseError({
            code: 'ATTEMPT_CLOSED',
            httpStatus: 400,
            message: `Attempt is already ${activeAttempt.status}.`,
          });
        }

        const nowMs = (opts?.now ?? new Date()).getTime();
        if (opts?.enforceDeadline !== false) {
          const timing = computeServerAttemptTiming(
            exam,
            activeAttempt ? { started_at: activeAttempt.startedAt } : null,
            nowMs
          );
          if (timing.isBeyondGrace) {
            if (activeAttempt && !tx) {
              await this.pool.query(`UPDATE exam_attempts SET status = 'expired' WHERE id = $1`, [activeAttempt.id]);
            }
            throw new AppDatabaseError({
              code: 'SUBMISSION_EXPIRED',
              httpStatus: 403,
              message: 'Submission rejected: examination deadline and grace window have expired.',
            });
          }
        }

        const qRes = await client.query(
          `SELECT id, type, options, correct_answer, tolerance, points
           FROM exam_questions WHERE exam_id = $1 ORDER BY position ASC, id ASC`,
          [examId]
        );
        const questions = qRes.rows.map((r: any) => ({
          id: String(r.id),
          type: r.type,
          options: Array.isArray(r.options) ? r.options : [],
          correctAnswer: r.correct_answer,
          tolerance: r.tolerance !== null && r.tolerance !== undefined ? Number(r.tolerance) : undefined,
          points: Number(r.points),
        }));

        const effectiveAnswers =
          submission.answers && Object.keys(submission.answers).length > 0
            ? submission.answers
            : (activeAttempt?.savedAnswers ?? {});

        let score = 0;
        let computedTotal = 0;
        let hasSubjective = false;
        const questionEvaluations: Record<string, unknown> = {};

        for (const q of questions) {
          const evalRes = gradeQuestionResponse(q, effectiveAnswers[q.id]);
          computedTotal += evalRes.maxPoints;
          if (evalRes.pendingManual) {
            hasSubjective = true;
          } else {
            score += evalRes.awardedPoints;
          }
          questionEvaluations[q.id] = {
            canonicalType: evalRes.canonicalType,
            maxPoints: evalRes.maxPoints,
            awardedPoints: evalRes.awardedPoints,
            isCorrect: evalRes.isCorrect,
            pendingManual: evalRes.pendingManual,
          };
        }

        const totalMarks = questions.length > 0 ? Math.round(computedTotal * 100) / 100 : Number(exam.total_marks ?? 0);
        const clampedScore = totalMarks > 0 ? Math.max(0, Math.min(totalMarks, Math.round(score * 100) / 100)) : 0;
        const percentage = totalMarks > 0 ? Math.max(0, Math.min(100, Math.round((clampedScore / totalMarks) * 100))) : 0;
        const passingScore = Number(exam.passing_score ?? 40);
        const evaluationStatus: 'evaluated' | 'pending_manual' = hasSubjective ? 'pending_manual' : 'evaluated';
        const passed: boolean | null = hasSubjective ? null : percentage >= passingScore;
        const bonusAwarded = hasSubjective ? 0 : percentage;
        const submittedIso = submission.submittedAt || new Date(nowMs).toISOString();

        const insRes = await client.query(
          `INSERT INTO submissions (
             id, exam_id, student_id, class_id, division_id, answers, manual_grades,
             feedback, question_evaluations, score, total_marks, percentage, passed,
             evaluation_status, status, bonus_points_awarded, bonus_points_reversed,
             cheating_flagged, cheating_details, rescheduled, deleted, idempotency_key, submitted_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6::jsonb, '{}'::jsonb,
             '{}'::jsonb, $7::jsonb, $8, $9, $10, $11,
             $12, $13, $14, FALSE,
             $15, $16::jsonb, FALSE, FALSE, $17, $18
           )
           RETURNING ${SUBMISSION_COLUMNS}`,
          [
            id,
            examId,
            studentId,
            String(exam.class_id),
            exam.division_id ?? submission.divisionId ?? null,
            JSON.stringify(effectiveAnswers),
            JSON.stringify(questionEvaluations),
            clampedScore,
            totalMarks,
            percentage,
            passed,
            evaluationStatus,
            hasSubjective ? 'pending_evaluation' : 'evaluated',
            bonusAwarded,
            Boolean(submission.cheatingFlagged),
            JSON.stringify(submission.cheatingDetails ?? {}),
            submission.idempotencyKey ?? null,
            submittedIso,
          ]
        );

        if (activeAttempt) {
          await client.query(
            `UPDATE exam_attempts SET status = 'completed', completed_at = $1 WHERE id = $2`,
            [submittedIso, activeAttempt.id]
          );
        }

        if (bonusAwarded > 0) {
          await client.query(
            `UPDATE users SET bonus_points = GREATEST(0, bonus_points + $1), updated_at = NOW() WHERE id = $2`,
            [bonusAwarded, studentId]
          );
        }

        return mapSubmissionRow(insRes.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async updateSubmissionEvaluation(
    submissionId: string,
    patch: Partial<SubmissionRecord>,
    tx?: DbContext,
    actor?: QuestionScopeActor
  ): Promise<SubmissionRecord | null> {
    const cleanId = assertNonEmpty(submissionId, 'Submission id');
    try {
      return await this.runInTx(tx, async (client) => {
        const curRes = await client.query(
          `SELECT ${SUBMISSION_COLUMNS} FROM submissions WHERE id = $1 FOR UPDATE`,
          [cleanId]
        );
        if (curRes.rows.length === 0) return null;
        const current = mapSubmissionRow(curRes.rows[0]);
        if (current.deleted || current.rescheduled) return null;

        const examRes = await client.query(
          'SELECT id, class_id, teacher_id, passing_score FROM exams WHERE id = $1',
          [current.examId]
        );
        if (examRes.rows.length === 0) {
          throw new AppDatabaseError({ code: 'NOT_FOUND', httpStatus: 404, message: 'Linked exam not found.' });
        }
        const exam = examRes.rows[0];

        if (actor?.role === 'teacher') {
          if (exam.teacher_id && exam.teacher_id !== actor.id) {
            throw new AppDatabaseError({
              code: 'FORBIDDEN_OWNERSHIP',
              httpStatus: 403,
              message: 'Teachers can only evaluate submissions for their own exams.',
            });
          }
          const taRes = await client.query(
            'SELECT 1 FROM teacher_assignments WHERE teacher_id = $1 AND class_id = $2 LIMIT 1',
            [actor.id, current.classId]
          );
          if (taRes.rows.length === 0) {
            throw new AppDatabaseError({
              code: 'FORBIDDEN_SCOPE',
              httpStatus: 403,
              message: 'Teacher is not assigned to this submission class.',
            });
          }
        }

        const qRes = await client.query(
          `SELECT id, type, options, correct_answer, tolerance, points
           FROM exam_questions WHERE exam_id = $1 ORDER BY position ASC, id ASC`,
          [current.examId]
        );
        const questions = qRes.rows.map((r: any) => ({
          id: String(r.id),
          type: r.type,
          options: Array.isArray(r.options) ? r.options : [],
          correctAnswer: r.correct_answer,
          tolerance: r.tolerance !== null && r.tolerance !== undefined ? Number(r.tolerance) : undefined,
          points: Number(r.points),
        }));
        const subjectiveQuestions = questions.filter((q) => normalizeQuestionType(q.type, 'single') === 'subjective');

        const nextManualGrades: Record<string, number> = { ...current.manualGrades };
        if (patch.manualGrades) {
          for (const [qId, rawScore] of Object.entries(patch.manualGrades)) {
            const qObj = subjectiveQuestions.find((q) => q.id === qId);
            if (!qObj) {
              throw new AppDatabaseError({
                code: 'VALIDATION_ERROR',
                httpStatus: 400,
                message: `Question "${qId}" is not a subjective question in this exam.`,
              });
            }
            const maxPts = Number(qObj.points);
            if (
              rawScore === null ||
              rawScore === undefined ||
              typeof rawScore === 'boolean' ||
              !Number.isFinite(Number(rawScore))
            ) {
              throw new AppDatabaseError({
                code: 'VALIDATION_ERROR',
                httpStatus: 400,
                message: `Invalid mark value for question "${qId}".`,
              });
            }
            const numScore = Number(rawScore);
            if (numScore < 0 || numScore > maxPts) {
              throw new AppDatabaseError({
                code: 'VALIDATION_ERROR',
                httpStatus: 400,
                message: `Awarded marks (${numScore}) for question "${qId}" must be between 0 and ${maxPts}.`,
              });
            }
            nextManualGrades[qId] = Math.round(numScore * 100) / 100;
          }
        }

        const missingSubjective = subjectiveQuestions.filter(
          (q) => typeof nextManualGrades[q.id] !== 'number' || !Number.isFinite(nextManualGrades[q.id])
        );

        let totalScore = 0;
        let totalMarks = 0;
        const questionEvaluations: Record<string, unknown> = {};
        for (const q of questions) {
          const isSubj = normalizeQuestionType(q.type, 'single') === 'subjective';
          const evalRes = gradeQuestionResponse(
            q,
            current.answers[q.id],
            isSubj ? nextManualGrades[q.id] : undefined
          );
          totalMarks += evalRes.maxPoints;
          totalScore += evalRes.awardedPoints;
          questionEvaluations[q.id] = {
            canonicalType: evalRes.canonicalType,
            maxPoints: evalRes.maxPoints,
            awardedPoints: evalRes.awardedPoints,
            isCorrect: evalRes.isCorrect,
            pendingManual: evalRes.pendingManual,
          };
        }

        const clampedScore = totalMarks > 0 ? Math.max(0, Math.min(totalMarks, Math.round(totalScore * 100) / 100)) : 0;
        const percentage = totalMarks > 0 ? Math.max(0, Math.min(100, Math.round((clampedScore / totalMarks) * 100))) : 0;
        const allGraded = missingSubjective.length === 0;
        const passingScore = Number(exam.passing_score ?? 40);
        const passed = allGraded ? percentage >= passingScore : null;
        const evaluationStatus: 'evaluated' | 'pending_manual' = allGraded ? 'evaluated' : 'pending_manual';

        const prevBonus = Math.max(0, current.bonusPointsAwarded);
        const nextBonus = allGraded ? percentage : 0;
        if (!current.bonusPointsReversed && prevBonus !== nextBonus) {
          const delta = nextBonus - prevBonus;
          await client.query(
            `UPDATE users SET bonus_points = GREATEST(0, bonus_points + $1), updated_at = NOW() WHERE id = $2`,
            [delta, current.studentId]
          );
        }

        const nextFeedback = patch.feedback ? { ...current.feedback, ...patch.feedback } : current.feedback;
        const evaluatedBy = patch.evaluatedBy ?? actor?.id ?? current.evaluatedBy ?? null;
        const evaluatedAt = patch.evaluatedAt ?? new Date().toISOString();

        const updRes = await client.query(
          `UPDATE submissions
           SET manual_grades = $1::jsonb,
               feedback = $2::jsonb,
               question_evaluations = $3::jsonb,
               score = $4,
               total_marks = $5,
               percentage = $6,
               passed = $7,
               evaluation_status = $8,
               status = $9,
               bonus_points_awarded = $10,
               evaluated_by = $11,
               evaluated_at = $12
           WHERE id = $13
           RETURNING ${SUBMISSION_COLUMNS}`,
          [
            JSON.stringify(nextManualGrades),
            JSON.stringify(nextFeedback),
            JSON.stringify(questionEvaluations),
            clampedScore,
            totalMarks,
            percentage,
            passed,
            evaluationStatus,
            allGraded ? 'evaluated' : 'pending_evaluation',
            nextBonus,
            evaluatedBy,
            evaluatedAt,
            cleanId,
          ]
        );
        return mapSubmissionRow(updRes.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async reverseBonusPointsOnce(submissionId: string, tx?: DbContext): Promise<number> {
    const cleanId = assertNonEmpty(submissionId, 'Submission id');
    try {
      return await this.runInTx(tx, async (client) => {
        const res = await client.query(
          `SELECT id, student_id, bonus_points_awarded, bonus_points_reversed
           FROM submissions WHERE id = $1 FOR UPDATE`,
          [cleanId]
        );
        if (res.rows.length === 0) return 0;
        const row = res.rows[0];
        const awarded = Math.max(0, Number(row.bonus_points_awarded ?? 0));
        if (row.bonus_points_reversed || awarded <= 0) {
          return 0;
        }
        await client.query(`UPDATE submissions SET bonus_points_reversed = TRUE WHERE id = $1`, [cleanId]);
        await client.query(
          `UPDATE users SET bonus_points = GREATEST(0, bonus_points - $1), updated_at = NOW() WHERE id = $2`,
          [awarded, String(row.student_id)]
        );
        return awarded;
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async markSubmissionRescheduled(
    submissionId: string,
    archivedBy: string,
    tx?: DbContext
  ): Promise<void> {
    const cleanId = assertNonEmpty(submissionId, 'Submission id');
    const cleanBy = assertNonEmpty(archivedBy, 'ArchivedBy user id');

    try {
      await this.runInTx(tx, async (client) => {
        const sub = await this.findSubmissionById(cleanId, true, client);
        if (!sub) {
          throw new AppDatabaseError({ code: 'NOT_FOUND', httpStatus: 404, message: `Submission "${cleanId}" not found.` });
        }

        await this.reverseBonusPointsOnce(cleanId, client);

        await client.query(
          `UPDATE submissions
           SET rescheduled = TRUE, rescheduled_at = NOW(), rescheduled_by = $1
           WHERE id = $2`,
          [cleanBy, cleanId]
        );

        await client.query(
          `UPDATE exam_attempts
           SET status = 'rescheduled', rescheduled = TRUE
           WHERE exam_id = $1 AND student_id = $2 AND rescheduled = FALSE`,
          [sub.examId, sub.studentId]
        );

        await client.query(
          `INSERT INTO submission_audits (submission_id, exam_id, student_id, snapshot_payload, archived_reason, archived_by)
           VALUES ($1, $2, $3, $4::jsonb, 'rescheduled', $5)`,
          [cleanId, sub.examId, sub.studentId, JSON.stringify(sub), cleanBy]
        );
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async deleteSubmissionAndArchive(
    submissionId: string,
    deletedBy: string,
    tx?: DbContext
  ): Promise<SubmissionRecord> {
    const cleanId = assertNonEmpty(submissionId, 'Submission id');
    const cleanBy = assertNonEmpty(deletedBy, 'DeletedBy user id');

    try {
      return await this.runInTx(tx, async (client) => {
        const sub = await this.findSubmissionById(cleanId, true, client);
        if (!sub || sub.deleted) {
          throw new AppDatabaseError({ code: 'NOT_FOUND', httpStatus: 404, message: 'Submission record not found' });
        }

        await this.reverseBonusPointsOnce(cleanId, client);

        await client.query(
          `INSERT INTO submission_audits (submission_id, exam_id, student_id, snapshot_payload, archived_reason, archived_by)
           VALUES ($1, $2, $3, $4::jsonb, 'deleted', $5)`,
          [cleanId, sub.examId, sub.studentId, JSON.stringify(sub), cleanBy]
        );

        await client.query(`DELETE FROM submissions WHERE id = $1`, [cleanId]);

        const otherActive = await client.query(
          `SELECT 1 FROM submissions
           WHERE exam_id = $1 AND student_id = $2 AND rescheduled = FALSE AND deleted = FALSE
           LIMIT 1`,
          [sub.examId, sub.studentId]
        );
        if (otherActive.rows.length === 0) {
          await client.query(
            `DELETE FROM exam_attempts WHERE exam_id = $1 AND student_id = $2`,
            [sub.examId, sub.studentId]
          );
          await client.query(
            `UPDATE cheating_audits
             SET superseded = TRUE
             WHERE student_id = $1 AND exam_id = $2 AND superseded = FALSE`,
            [sub.studentId, sub.examId]
          );
        }

        return sub;
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  // ---------------------------------------------------------------------------
  // Proctoring & Cheating Audits
  // ---------------------------------------------------------------------------

  public async recordCheatingAudit(audit: Record<string, unknown>, tx?: DbContext): Promise<void> {
    const id = assertNonEmpty(audit?.id, 'Cheating audit id');
    const actionTaken = assertNonEmpty(audit?.actionTaken, 'Action taken');
    try {
      await this.query(
        tx,
        `INSERT INTO cheating_audits (
           id, occurred_at, student_id, student_name, student_roll_no,
           exam_id, exam_title, violation_count, action_taken, details
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          id,
          audit.occurredAt || new Date().toISOString(),
          audit.studentId ?? null,
          audit.studentName ?? null,
          audit.studentRollNo ?? null,
          audit.examId ?? null,
          audit.examTitle ?? null,
          Math.max(0, Number(audit.violationCount ?? 1) || 0),
          actionTaken,
          audit.details ?? null,
        ]
      );
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async recordProctoringEvent(
    input: ProctoringEventInput,
    tx?: DbContext
  ): Promise<ProctoringEventResult> {
    const auditId = assertNonEmpty(input.auditId, 'Audit id');
    const examId = assertNonEmpty(input.examId, 'Exam id');
    const studentId = assertNonEmpty(input.studentId, 'Student id');

    try {
      return await this.runInTx(tx, async (client) => {
        const attempt = await this.getActiveAttempt(examId, studentId, true, client);
        if (!attempt) {
          throw new AppDatabaseError({
            code: 'NOT_FOUND',
            httpStatus: 404,
            message: 'Active exam attempt not found for proctoring event.',
          });
        }
        if (attempt.status === 'completed' || attempt.status === 'expired' || attempt.status === 'rescheduled') {
          throw new AppDatabaseError({
            code: 'ATTEMPT_CLOSED',
            httpStatus: 403,
            message: `Cannot log proctoring event on ${attempt.status} attempt.`,
          });
        }

        const cleanEventId = input.eventId ? String(input.eventId).trim() : '';
        if (cleanEventId && attempt.processedEventIds.includes(cleanEventId)) {
          const currentCount = attempt.serverViolationCount;
          const actionTaken =
            currentCount >= 3 ? 'Flagged & Force-Submitted' : currentCount === 2 ? 'Warning 2' : 'Warning 1';
          return { duplicate: true, violationCount: currentCount, actionTaken, attemptId: attempt.id };
        }

        const nextCount = Math.max(
          attempt.serverViolationCount + 1,
          Number.isFinite(Number(input.violationCount)) ? Math.floor(Number(input.violationCount)) : 1
        );
        const nextEventIds = cleanEventId
          ? [...attempt.processedEventIds, cleanEventId].slice(-100)
          : attempt.processedEventIds;

        await client.query(
          `UPDATE exam_attempts
           SET server_violation_count = $1, processed_event_ids = $2::jsonb
           WHERE id = $3`,
          [nextCount, JSON.stringify(nextEventIds), attempt.id]
        );

        const actionTaken =
          nextCount >= 3 ? 'Flagged & Force-Submitted' : nextCount === 2 ? 'Warning 2' : 'Warning 1';

        await this.recordCheatingAudit(
          {
            id: auditId,
            occurredAt: (input.now ?? new Date()).toISOString(),
            studentId,
            studentName: input.studentName ?? null,
            studentRollNo: input.studentRollNo ?? null,
            examId,
            examTitle: input.examTitle ?? null,
            violationCount: nextCount,
            actionTaken,
            details: input.reason ?? `Window blur focus switch detected (#${nextCount})`,
          },
          client
        );

        return { duplicate: false, violationCount: nextCount, actionTaken, attemptId: attempt.id };
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
}
