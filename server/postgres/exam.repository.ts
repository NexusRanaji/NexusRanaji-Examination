import pg from 'pg';
import {
  CanonicalQuestionType,
  normalizeQuestionType,
  validateAndNormalizeQuestionInput,
} from '../../src/lib/questionTypes.ts';
import { AppDatabaseError, mapPostgresError } from './errors.ts';
import { PoolLike } from './pool.ts';
import {
  DbContext,
  ExamQuestionRecord,
  ExamRecord,
  ExamRepo,
  ExamStatus,
  PaginatedResult,
  PaginationParams,
  QuestionScopeActor,
} from './repositories.ts';
import { withTransaction } from './transaction.ts';

const EXAM_COLUMNS = `
  id, title, description, subject_id, class_id, division_id, is_all_divisions,
  teacher_id, status, start_time, end_time, duration_minutes, passing_score,
  total_marks, created_at, updated_at
`;

const EXAM_QUESTION_COLUMNS = `
  id, exam_id, position, text, type, options, correct_answer,
  tolerance, explanation, points, image_url
`;

const VALID_STATUSES: ExamStatus[] = ['draft', 'published', 'completed', 'cancelled'];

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

function parseIsoTimestamp(val: unknown, field: string): string {
  const raw = typeof val === 'string' ? val.trim() : '';
  const d = new Date(raw);
  if (!raw || Number.isNaN(d.getTime())) {
    throw new AppDatabaseError({
      code: 'VALIDATION_ERROR',
      httpStatus: 400,
      message: `${field} must be a valid ISO timestamp.`,
    });
  }
  return d.toISOString();
}

function mapExamQuestionRow(row: any): ExamQuestionRecord {
  const canonicalType = normalizeQuestionType(row.type, null);
  if (!canonicalType) {
    throw new AppDatabaseError({
      code: 'CORRUPT_DATA',
      httpStatus: 500,
      message: `Stored exam question type "${String(row.type)}" is unsupported.`,
    });
  }
  if (!Array.isArray(row.options)) {
    throw new AppDatabaseError({
      code: 'CORRUPT_JSONB_DATA',
      httpStatus: 500,
      message: 'Stored exam question options JSONB is malformed.',
    });
  }
  return {
    id: String(row.id),
    examId: String(row.exam_id),
    position: Number(row.position),
    text: String(row.text),
    type: canonicalType,
    options: row.options.map((o: any) => ({ id: String(o.id), text: String(o.text) })),
    correctAnswer: row.correct_answer ?? null,
    tolerance: row.tolerance === null || row.tolerance === undefined ? null : Number(row.tolerance),
    explanation: row.explanation ?? null,
    points: Number(row.points),
    imageUrl: row.image_url ?? null,
  };
}

function mapExamRow(row: any, questions: ExamQuestionRecord[]): ExamRecord {
  const isAll = Boolean(row.is_all_divisions);
  return {
    id: String(row.id),
    title: String(row.title),
    description: String(row.description ?? ''),
    subjectId: String(row.subject_id),
    classId: String(row.class_id),
    divisionId: isAll ? null : (row.division_id ?? null),
    isAllDivisions: isAll,
    teacherId: row.teacher_id ?? null,
    status: row.status as ExamStatus,
    startTime: row.start_time instanceof Date ? row.start_time.toISOString() : String(row.start_time),
    endTime: row.end_time instanceof Date ? row.end_time.toISOString() : String(row.end_time),
    durationMinutes: Number(row.duration_minutes),
    passingScore: Number(row.passing_score),
    totalMarks: Number(row.total_marks),
    questions,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt: row.updated_at
      ? row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : String(row.updated_at)
      : null,
  };
}

export class PostgresExamRepository implements ExamRepo {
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

  private async validateAcademicReferences(
    client: pg.PoolClient,
    classId: string,
    subjectId: string,
    divisionId: string | null,
    isAllDivisions: boolean
  ): Promise<void> {
    const clsRes = await client.query('SELECT id, archived FROM classes WHERE id = $1', [classId]);
    if (clsRes.rows.length === 0 || clsRes.rows[0].archived) {
      throw new AppDatabaseError({
        code: 'INVALID_REFERENCE',
        httpStatus: 400,
        message: `Invalid or archived class "${classId}".`,
      });
    }

    const subjRes = await client.query('SELECT id FROM subjects WHERE id = $1', [subjectId]);
    if (subjRes.rows.length === 0) {
      throw new AppDatabaseError({
        code: 'INVALID_REFERENCE',
        httpStatus: 400,
        message: `Invalid or nonexistent subject "${subjectId}".`,
      });
    }

    const csRes = await client.query('SELECT subject_id FROM class_subjects WHERE class_id = $1', [classId]);
    if (csRes.rows.length > 0 && !csRes.rows.some((r: any) => r.subject_id === subjectId)) {
      throw new AppDatabaseError({
        code: 'INVALID_REFERENCE',
        httpStatus: 400,
        message: `Subject "${subjectId}" is not offered for class "${classId}".`,
      });
    }

    if (!isAllDivisions) {
      if (!divisionId) {
        throw new AppDatabaseError({
          code: 'VALIDATION_ERROR',
          httpStatus: 400,
          message: 'divisionId is required when isAllDivisions is false.',
        });
      }
      const divRes = await client.query(
        'SELECT id, class_id, archived FROM divisions WHERE id = $1',
        [divisionId]
      );
      if (divRes.rows.length === 0 || divRes.rows[0].archived || divRes.rows[0].class_id !== classId) {
        throw new AppDatabaseError({
          code: 'INVALID_REFERENCE',
          httpStatus: 400,
          message: `Invalid division "${divisionId}" for class "${classId}".`,
        });
      }
    }
  }

  private async verifyTeacherScope(
    client: pg.PoolClient,
    teacherId: string,
    classId: string,
    subjectId: string,
    divisionId: string | null
  ): Promise<void> {
    const params: any[] = [teacherId, classId, subjectId];
    let divClause = '';
    if (divisionId !== null) {
      params.push(divisionId);
      divClause = `AND (division_id IS NULL OR division_id = $4)`;
    }
    const res = await client.query(
      `SELECT 1 FROM teacher_assignments
       WHERE teacher_id = $1 AND class_id = $2 AND subject_id = $3 ${divClause}
       LIMIT 1`,
      params
    );
    if (res.rows.length === 0) {
      throw new AppDatabaseError({
        code: 'FORBIDDEN_SCOPE',
        httpStatus: 403,
        message: `Teacher "${teacherId}" is not assigned to class "${classId}" / subject "${subjectId}".`,
      });
    }
  }

  private prepareNormalizedExam(
    raw: ExamRecord,
    actor?: QuestionScopeActor,
    options: { validateQuestions: boolean; fallbackTotalMarks?: number } = { validateQuestions: true }
  ): ExamRecord {
    const id = assertNonEmpty(raw.id, 'Exam id');
    const title = assertNonEmpty(raw.title, 'Exam title');
    const classId = assertNonEmpty(raw.classId, 'Class id');
    const subjectId = assertNonEmpty(raw.subjectId, 'Subject id');

    if (actor?.role === 'teacher' && raw.teacherId !== undefined && raw.teacherId !== null && raw.teacherId !== actor.id) {
      throw new AppDatabaseError({
        code: 'FORBIDDEN_OWNERSHIP',
        httpStatus: 403,
        message: 'Cannot create or assign an exam under another teacher identifier.',
      });
    }

    const rawDiv = raw.divisionId;
    const isAllDivisions =
      Boolean(raw.isAllDivisions) ||
      rawDiv === null ||
      rawDiv === undefined ||
      String(rawDiv).trim() === '' ||
      String(rawDiv).trim().toLowerCase() === 'all';
    const divisionId = isAllDivisions ? null : String(rawDiv).trim();

    if (!VALID_STATUSES.includes(raw.status)) {
      throw new AppDatabaseError({
        code: 'VALIDATION_ERROR',
        httpStatus: 400,
        message: 'Invalid exam status. Must be draft, published, completed, or cancelled.',
      });
    }

    if (
      raw.durationMinutes === null ||
      raw.durationMinutes === undefined ||
      typeof raw.durationMinutes === 'boolean' ||
      !Number.isFinite(Number(raw.durationMinutes)) ||
      !Number.isInteger(Number(raw.durationMinutes)) ||
      Number(raw.durationMinutes) <= 0
    ) {
      throw new AppDatabaseError({
        code: 'VALIDATION_ERROR',
        httpStatus: 400,
        message: 'durationMinutes must be a positive integer greater than 0.',
      });
    }
    const durationMinutes = Number(raw.durationMinutes);

    if (
      raw.passingScore === null ||
      raw.passingScore === undefined ||
      typeof raw.passingScore === 'boolean' ||
      !Number.isFinite(Number(raw.passingScore)) ||
      Number(raw.passingScore) < 0 ||
      Number(raw.passingScore) > 100
    ) {
      throw new AppDatabaseError({
        code: 'VALIDATION_ERROR',
        httpStatus: 400,
        message: 'passingScore must be a number between 0 and 100.',
      });
    }
    const passingScore = Math.round(Number(raw.passingScore) * 100) / 100;

    const startTime = parseIsoTimestamp(raw.startTime, 'startTime');
    const endTime = parseIsoTimestamp(raw.endTime, 'endTime');
    if (new Date(startTime).getTime() >= new Date(endTime).getTime()) {
      throw new AppDatabaseError({
        code: 'VALIDATION_ERROR',
        httpStatus: 400,
        message: 'startTime must be strictly earlier than endTime.',
      });
    }

    let normalizedQuestions: ExamQuestionRecord[] = [];
    let totalMarks = options.fallbackTotalMarks ?? 0;

    if (options.validateQuestions) {
      if (!Array.isArray(raw.questions)) {
        throw new AppDatabaseError({
          code: 'VALIDATION_ERROR',
          httpStatus: 400,
          message: 'questions must be an array.',
        });
      }
      const seenIds = new Set<string>();
      normalizedQuestions = raw.questions.map((item, idx) => {
        const qId = assertNonEmpty(item?.id, `Question[${idx}].id`);
        if (seenIds.has(qId)) {
          throw new AppDatabaseError({
            code: 'DUPLICATE_EXAM_QUESTION',
            httpStatus: 409,
            message: `Duplicate question id "${qId}" within exam "${id}".`,
          });
        }
        seenIds.add(qId);

        const canonicalType: CanonicalQuestionType | null = normalizeQuestionType(item?.type, null);
        if (!canonicalType) {
          throw new AppDatabaseError({
            code: 'VALIDATION_ERROR',
            httpStatus: 400,
            message: `Unsupported question type "${String(item?.type)}" at index ${idx}.`,
          });
        }

        const validatedQ = validateAndNormalizeQuestionInput(
          {
            text: item?.text,
            type: canonicalType,
            options: item?.options,
            correctAnswer: item?.correctAnswer,
            explanation: item?.explanation ?? '',
            points: item?.points,
            tolerance: item?.tolerance,
            imageUrl: item?.imageUrl ?? '',
          },
          { defaultPoints: 10 }
        );
        if (!('question' in validatedQ)) {
          throw new AppDatabaseError({
            code: 'VALIDATION_ERROR',
            httpStatus: 400,
            message: `Question[${idx}]: ${validatedQ.error}`,
          });
        }

        const q = validatedQ.question;
        const pos =
          item.position !== undefined && item.position !== null
            ? Number(item.position)
            : idx;
        if (!Number.isInteger(pos) || pos < 0) {
          throw new AppDatabaseError({
            code: 'VALIDATION_ERROR',
            httpStatus: 400,
            message: `Question[${idx}].position must be a non-negative integer.`,
          });
        }

        return {
          id: qId,
          examId: id,
          position: pos,
          text: q.text,
          type: canonicalType,
          options: q.options,
          correctAnswer: canonicalType === 'subjective' && !q.correctAnswer ? null : q.correctAnswer,
          tolerance: canonicalType === 'numerical' ? q.tolerance : null,
          explanation: q.explanation ? String(q.explanation) : null,
          points: q.points,
          imageUrl: q.imageUrl ? String(q.imageUrl) : null,
        };
      });

      totalMarks =
        Math.round(normalizedQuestions.reduce((sum, q) => sum + q.points, 0) * 100) / 100;
    }

    const teacherId = actor?.role === 'teacher' ? actor.id : (raw.teacherId ?? null);

    return {
      id,
      title,
      description: typeof raw.description === 'string' ? raw.description : '',
      subjectId,
      classId,
      divisionId,
      isAllDivisions,
      teacherId,
      status: raw.status,
      startTime,
      endTime,
      durationMinutes,
      passingScore,
      totalMarks,
      questions: normalizedQuestions,
      createdAt: raw.createdAt || new Date().toISOString(),
      updatedAt: raw.updatedAt ?? null,
    };
  }

  private async fetchQuestionsForExams(
    clientOrPool: DbContext | undefined,
    examIds: string[]
  ): Promise<Map<string, ExamQuestionRecord[]>> {
    const map = new Map<string, ExamQuestionRecord[]>();
    if (examIds.length === 0) return map;

    const res = await this.query(
      clientOrPool,
      `SELECT ${EXAM_QUESTION_COLUMNS}
       FROM exam_questions
       WHERE exam_id = ANY($1::text[])
       ORDER BY exam_id ASC, position ASC, id ASC`,
      [examIds]
    );
    for (const row of res.rows) {
      const mapped = mapExamQuestionRow(row);
      const list = map.get(mapped.examId) ?? [];
      list.push(mapped);
      map.set(mapped.examId, list);
    }
    return map;
  }

  private async insertExamQuestions(
    client: pg.PoolClient,
    examId: string,
    questions: ExamQuestionRecord[]
  ): Promise<ExamQuestionRecord[]> {
    const inserted: ExamQuestionRecord[] = [];
    for (const q of questions) {
      const correctAnswerParam =
        q.correctAnswer === null || q.correctAnswer === undefined
          ? null
          : JSON.stringify(q.correctAnswer);

      const res = await client.query(
        `INSERT INTO exam_questions (
           id, exam_id, position, text, type, options, correct_answer,
           tolerance, explanation, points, image_url
         ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11)
         RETURNING ${EXAM_QUESTION_COLUMNS}`,
        [
          q.id,
          examId,
          q.position,
          q.text,
          q.type,
          JSON.stringify(q.options),
          correctAnswerParam,
          q.tolerance ?? null,
          q.explanation ?? null,
          q.points,
          q.imageUrl ?? null,
        ]
      );
      inserted.push(mapExamQuestionRow(res.rows[0]));
    }
    return inserted.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  }

  public async listExams(
    filters: {
      classId?: string;
      divisionId?: string;
      subjectId?: string;
      status?: ExamStatus;
      teacherId?: string;
      scheduledAfter?: string;
      scheduledBefore?: string;
    } = {},
    pagination?: PaginationParams,
    tx?: DbContext
  ): Promise<PaginatedResult<ExamRecord>> {
    const { page, limit, offset } = normalizePagination(pagination);
    const clauses: string[] = [];
    const params: any[] = [];

    if (filters.classId) {
      params.push(filters.classId.trim());
      clauses.push(`class_id = $${params.length}`);
    }
    if (filters.divisionId) {
      const cleanDiv = filters.divisionId.trim();
      if (cleanDiv.toLowerCase() === 'all') {
        clauses.push('is_all_divisions = TRUE');
      } else {
        params.push(cleanDiv);
        clauses.push(`(is_all_divisions = TRUE OR division_id = $${params.length})`);
      }
    }
    if (filters.subjectId) {
      params.push(filters.subjectId.trim());
      clauses.push(`subject_id = $${params.length}`);
    }
    if (filters.status) {
      if (!VALID_STATUSES.includes(filters.status)) {
        throw new AppDatabaseError({
          code: 'VALIDATION_ERROR',
          httpStatus: 400,
          message: `Invalid exam status filter "${String(filters.status)}".`,
        });
      }
      params.push(filters.status);
      clauses.push(`status = $${params.length}`);
    }
    if (filters.teacherId) {
      params.push(filters.teacherId.trim());
      clauses.push(`teacher_id = $${params.length}`);
    }
    if (filters.scheduledAfter) {
      const iso = parseIsoTimestamp(filters.scheduledAfter, 'scheduledAfter');
      params.push(iso);
      clauses.push(`start_time >= $${params.length}`);
    }
    if (filters.scheduledBefore) {
      const iso = parseIsoTimestamp(filters.scheduledBefore, 'scheduledBefore');
      params.push(iso);
      clauses.push(`end_time <= $${params.length}`);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM exams ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);

      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT ${EXAM_COLUMNS}
         FROM exams ${where}
         ORDER BY created_at DESC, id ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );

      const examIds = listRes.rows.map((r: any) => String(r.id));
      const questionsByExam = await this.fetchQuestionsForExams(tx, examIds);

      return {
        items: listRes.rows.map((r: any) => mapExamRow(r, questionsByExam.get(String(r.id)) ?? [])),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async findById(examId: string, tx?: DbContext): Promise<ExamRecord | null> {
    const cleanId = assertNonEmpty(examId, 'Exam id');
    try {
      const res = await this.query(tx, `SELECT ${EXAM_COLUMNS} FROM exams WHERE id = $1`, [cleanId]);
      if (res.rows.length === 0) return null;
      const questionsMap = await this.fetchQuestionsForExams(tx, [cleanId]);
      return mapExamRow(res.rows[0], questionsMap.get(cleanId) ?? []);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async createExamWithQuestions(
    exam: ExamRecord,
    tx?: DbContext,
    actor?: QuestionScopeActor
  ): Promise<ExamRecord> {
    const normalized = this.prepareNormalizedExam(exam, actor, { validateQuestions: true });
    try {
      return await this.runInTx(tx, async (client) => {
        await this.validateAcademicReferences(
          client,
          normalized.classId,
          normalized.subjectId,
          normalized.divisionId,
          normalized.isAllDivisions
        );
        if (actor?.role === 'teacher') {
          await this.verifyTeacherScope(
            client,
            actor.id,
            normalized.classId,
            normalized.subjectId,
            normalized.divisionId
          );
        }

        const examRes = await client.query(
          `INSERT INTO exams (
             id, title, description, subject_id, class_id, division_id, is_all_divisions,
             teacher_id, status, start_time, end_time, duration_minutes, passing_score,
             total_marks, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
           RETURNING ${EXAM_COLUMNS}`,
          [
            normalized.id,
            normalized.title,
            normalized.description,
            normalized.subjectId,
            normalized.classId,
            normalized.divisionId,
            normalized.isAllDivisions,
            normalized.teacherId ?? null,
            normalized.status,
            normalized.startTime,
            normalized.endTime,
            normalized.durationMinutes,
            normalized.passingScore,
            normalized.totalMarks,
            normalized.createdAt,
          ]
        );

        const insertedQuestions = await this.insertExamQuestions(
          client,
          normalized.id,
          normalized.questions
        );
        return mapExamRow(examRes.rows[0], insertedQuestions);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async updateExamWithQuestions(
    examId: string,
    exam: ExamRecord,
    replaceQuestions: boolean,
    tx?: DbContext,
    actor?: QuestionScopeActor
  ): Promise<ExamRecord | null> {
    const cleanId = assertNonEmpty(examId, 'Exam id');
    try {
      return await this.runInTx(tx, async (client) => {
        const curRes = await client.query(`SELECT ${EXAM_COLUMNS} FROM exams WHERE id = $1 FOR UPDATE`, [cleanId]);
        if (curRes.rows.length === 0) return null;
        const curRow = curRes.rows[0];

        if (
          (exam.id !== undefined && exam.id !== curRow.id) ||
          (exam.teacherId !== undefined && exam.teacherId !== curRow.teacher_id) ||
          (exam.createdAt !== undefined && exam.createdAt !== (curRow.created_at instanceof Date ? curRow.created_at.toISOString() : String(curRow.created_at)))
        ) {
          throw new AppDatabaseError({
            code: 'FORBIDDEN_FIELD_UPDATE',
            httpStatus: 403,
            message: 'Exam identifier, teacherId, and createdAt are immutable.',
          });
        }

        if (actor?.role === 'teacher') {
          if (curRow.teacher_id !== actor.id) {
            throw new AppDatabaseError({
              code: 'FORBIDDEN_OWNERSHIP',
              httpStatus: 403,
              message: 'You can only modify exams authored by you.',
            });
          }
          await this.verifyTeacherScope(
            client,
            actor.id,
            String(curRow.class_id),
            String(curRow.subject_id),
            curRow.is_all_divisions ? null : (curRow.division_id ?? null)
          );
        }

        const normalized = this.prepareNormalizedExam(
          {
            ...exam,
            id: cleanId,
            teacherId: curRow.teacher_id ?? null,
            createdAt: curRow.created_at instanceof Date ? curRow.created_at.toISOString() : String(curRow.created_at),
          },
          actor,
          {
            validateQuestions: replaceQuestions,
            fallbackTotalMarks: Number(curRow.total_marks),
          }
        );

        await this.validateAcademicReferences(
          client,
          normalized.classId,
          normalized.subjectId,
          normalized.divisionId,
          normalized.isAllDivisions
        );
        if (actor?.role === 'teacher') {
          await this.verifyTeacherScope(
            client,
            actor.id,
            normalized.classId,
            normalized.subjectId,
            normalized.divisionId
          );
        }

        const updRes = await client.query(
          `UPDATE exams
           SET title = $1,
               description = $2,
               subject_id = $3,
               class_id = $4,
               division_id = $5,
               is_all_divisions = $6,
               status = $7,
               start_time = $8,
               end_time = $9,
               duration_minutes = $10,
               passing_score = $11,
               total_marks = $12,
               updated_at = NOW()
           WHERE id = $13
           RETURNING ${EXAM_COLUMNS}`,
          [
            normalized.title,
            normalized.description,
            normalized.subjectId,
            normalized.classId,
            normalized.divisionId,
            normalized.isAllDivisions,
            normalized.status,
            normalized.startTime,
            normalized.endTime,
            normalized.durationMinutes,
            normalized.passingScore,
            normalized.totalMarks,
            cleanId,
          ]
        );

        let finalQuestions: ExamQuestionRecord[];
        if (replaceQuestions) {
          await client.query('DELETE FROM exam_questions WHERE exam_id = $1', [cleanId]);
          finalQuestions = await this.insertExamQuestions(client, cleanId, normalized.questions);
        } else {
          const qMap = await this.fetchQuestionsForExams(client, [cleanId]);
          finalQuestions = qMap.get(cleanId) ?? [];
        }

        return mapExamRow(updRes.rows[0], finalQuestions);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async updateExamStatus(
    examId: string,
    status: ExamStatus,
    tx?: DbContext,
    actor?: QuestionScopeActor
  ): Promise<ExamRecord | null> {
    const cleanId = assertNonEmpty(examId, 'Exam id');
    if (!VALID_STATUSES.includes(status)) {
      throw new AppDatabaseError({
        code: 'VALIDATION_ERROR',
        httpStatus: 400,
        message: 'Invalid exam status. Must be draft, published, completed, or cancelled.',
      });
    }

    try {
      return await this.runInTx(tx, async (client) => {
        const curRes = await client.query(`SELECT ${EXAM_COLUMNS} FROM exams WHERE id = $1 FOR UPDATE`, [cleanId]);
        if (curRes.rows.length === 0) return null;
        const curRow = curRes.rows[0];

        if (actor?.role === 'teacher') {
          if (curRow.teacher_id !== actor.id) {
            throw new AppDatabaseError({
              code: 'FORBIDDEN_OWNERSHIP',
              httpStatus: 403,
              message: 'You can only update status on exams authored by you.',
            });
          }
          await this.verifyTeacherScope(
            client,
            actor.id,
            String(curRow.class_id),
            String(curRow.subject_id),
            curRow.is_all_divisions ? null : (curRow.division_id ?? null)
          );
        }

        const updRes = await client.query(
          `UPDATE exams SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING ${EXAM_COLUMNS}`,
          [status, cleanId]
        );
        const qMap = await this.fetchQuestionsForExams(client, [cleanId]);
        return mapExamRow(updRes.rows[0], qMap.get(cleanId) ?? []);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async deleteExam(
    examId: string,
    tx?: DbContext,
    actor?: QuestionScopeActor
  ): Promise<boolean> {
    const cleanId = assertNonEmpty(examId, 'Exam id');
    try {
      return await this.runInTx(tx, async (client) => {
        if (actor?.role === 'teacher') {
          const curRes = await client.query(`SELECT ${EXAM_COLUMNS} FROM exams WHERE id = $1 FOR UPDATE`, [cleanId]);
          if (curRes.rows.length === 0) return false;
          const curRow = curRes.rows[0];
          if (curRow.teacher_id !== actor.id) {
            throw new AppDatabaseError({
              code: 'FORBIDDEN_OWNERSHIP',
              httpStatus: 403,
              message: 'You can only delete exams authored by you.',
            });
          }
          await this.verifyTeacherScope(
            client,
            actor.id,
            String(curRow.class_id),
            String(curRow.subject_id),
            curRow.is_all_divisions ? null : (curRow.division_id ?? null)
          );
        }

        const delRes = await client.query('DELETE FROM exams WHERE id = $1', [cleanId]);
        return (delRes.rowCount ?? 0) > 0;
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
}
