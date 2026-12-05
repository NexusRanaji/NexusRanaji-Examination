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
  PaginatedResult,
  PaginationParams,
  QuestionBankRecord,
  QuestionBankRepo,
  QuestionScopeActor,
} from './repositories.ts';
import { withTransaction } from './transaction.ts';

const QUESTION_BANK_COLUMNS = `
  id, text, type, options, correct_answer, tolerance, explanation,
  points, subject_id, class_id, chapter_name, difficulty, teacher_id,
  image_url, created_at, updated_at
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
  const limit = Math.min(200, Math.max(1, Math.floor(Number(pagination?.limit ?? 50) || 50)));
  return { page, limit, offset: (page - 1) * limit };
}

function parseJsonbOptions(raw: unknown): Array<{ id: string; text: string }> {
  if (!Array.isArray(raw)) {
    throw new AppDatabaseError({
      code: 'CORRUPT_JSONB_DATA',
      httpStatus: 500,
      message: 'Stored question options JSONB is malformed (expected array).',
    });
  }
  return raw.map((item) => {
    if (
      !item ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      typeof (item as any).id !== 'string' ||
      typeof (item as any).text !== 'string' ||
      !(item as any).id.trim() ||
      !(item as any).text.trim()
    ) {
      throw new AppDatabaseError({
        code: 'CORRUPT_JSONB_DATA',
        httpStatus: 500,
        message: 'Stored question options JSONB contains an invalid option item.',
      });
    }
    return { id: (item as any).id, text: (item as any).text };
  });
}

function validateStoredCorrectAnswer(type: CanonicalQuestionType, raw: unknown): unknown {
  if (type === 'subjective') {
    if (raw !== null && raw !== undefined && typeof raw !== 'string') {
      throw new AppDatabaseError({
        code: 'CORRUPT_JSONB_DATA',
        httpStatus: 500,
        message: 'Stored subjective correct_answer JSONB must be null or string.',
      });
    }
    return raw ?? null;
  }
  if (type === 'numerical') {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      throw new AppDatabaseError({
        code: 'CORRUPT_JSONB_DATA',
        httpStatus: 500,
        message: 'Stored numerical correct_answer JSONB must be a finite number.',
      });
    }
    return raw;
  }
  if (type === 'multi') {
    if (!Array.isArray(raw) || raw.length === 0 || raw.some((v) => typeof v !== 'string' || !v.trim())) {
      throw new AppDatabaseError({
        code: 'CORRUPT_JSONB_DATA',
        httpStatus: 500,
        message: 'Stored multi-select correct_answer JSONB must be a non-empty string array.',
      });
    }
    return raw;
  }
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new AppDatabaseError({
      code: 'CORRUPT_JSONB_DATA',
      httpStatus: 500,
      message: `Stored ${type} correct_answer JSONB must be a non-empty string.`,
    });
  }
  return raw;
}

function mapQuestionBankRow(row: any): QuestionBankRecord {
  const canonicalType = normalizeQuestionType(row.type, null);
  if (!canonicalType) {
    throw new AppDatabaseError({
      code: 'CORRUPT_DATA',
      httpStatus: 500,
      message: `Stored question type "${String(row.type)}" is unsupported.`,
    });
  }

  const points = Number(row.points);
  if (!Number.isFinite(points) || points < 0) {
    throw new AppDatabaseError({
      code: 'CORRUPT_DATA',
      httpStatus: 500,
      message: 'Stored question points value is invalid.',
    });
  }

  const tolerance =
    row.tolerance === null || row.tolerance === undefined ? null : Number(row.tolerance);
  if (tolerance !== null && (!Number.isFinite(tolerance) || tolerance < 0)) {
    throw new AppDatabaseError({
      code: 'CORRUPT_DATA',
      httpStatus: 500,
      message: 'Stored question tolerance value is invalid.',
    });
  }

  const options = parseJsonbOptions(row.options);
  const correctAnswer = validateStoredCorrectAnswer(canonicalType, row.correct_answer);

  return {
    id: String(row.id),
    text: String(row.text),
    type: canonicalType,
    options,
    correctAnswer,
    tolerance,
    explanation: row.explanation ?? null,
    points,
    subjectId: String(row.subject_id),
    classId: String(row.class_id),
    chapterName: String(row.chapter_name ?? 'General Chapter'),
    difficulty: String(row.difficulty ?? 'medium'),
    teacherId: row.teacher_id ?? null,
    imageUrl: row.image_url ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt: row.updated_at
      ? row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : String(row.updated_at)
      : null,
  };
}

export class PostgresQuestionBankRepository implements QuestionBankRepo {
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

  private async verifyClassAndSubject(
    client: pg.PoolClient,
    classId: string,
    subjectId: string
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
  }

  private async verifyTeacherScope(
    client: pg.PoolClient,
    teacherId: string,
    classId: string,
    subjectId: string
  ): Promise<void> {
    const res = await client.query(
      `SELECT 1 FROM teacher_assignments
       WHERE teacher_id = $1 AND class_id = $2 AND subject_id = $3
       LIMIT 1`,
      [teacherId, classId, subjectId]
    );
    if (res.rows.length === 0) {
      throw new AppDatabaseError({
        code: 'FORBIDDEN_SCOPE',
        httpStatus: 403,
        message: `Teacher "${teacherId}" is not assigned to class "${classId}" and subject "${subjectId}".`,
      });
    }
  }

  private prepareNormalizedQuestion(
    raw: Partial<QuestionBankRecord> & { marks?: number },
    actor?: QuestionScopeActor
  ): QuestionBankRecord {
    const id = assertNonEmpty(raw.id, 'Question id');
    const classId = assertNonEmpty(raw.classId, 'Class id');
    const subjectId = assertNonEmpty(raw.subjectId, 'Subject id');

    if (actor?.role === 'teacher') {
      if (raw.teacherId !== undefined && raw.teacherId !== null && raw.teacherId !== actor.id) {
        throw new AppDatabaseError({
          code: 'FORBIDDEN_OWNERSHIP',
          httpStatus: 403,
          message: 'Cannot create or assign a question under another teacher identifier.',
        });
      }
    }

    const hasExplicitType = raw.type !== undefined && raw.type !== null && String(raw.type).trim() !== '';
    if (!hasExplicitType) {
      throw new AppDatabaseError({
        code: 'VALIDATION_ERROR',
        httpStatus: 400,
        message: 'Question type is required.',
      });
    }
    const canonicalType = normalizeQuestionType(raw.type, null);
    if (!canonicalType) {
      throw new AppDatabaseError({
        code: 'VALIDATION_ERROR',
        httpStatus: 400,
        message: `Unsupported question type "${String(raw.type)}".`,
      });
    }

    const validated = validateAndNormalizeQuestionInput(
      {
        text: raw.text,
        type: canonicalType,
        options: raw.options,
        correctAnswer: raw.correctAnswer,
        explanation: raw.explanation ?? '',
        points: raw.points,
        marks: raw.marks,
        tolerance: raw.tolerance,
        imageUrl: raw.imageUrl ?? '',
      },
      { defaultPoints: 10 }
    );

    if (!('question' in validated)) {
      throw new AppDatabaseError({
        code: 'VALIDATION_ERROR',
        httpStatus: 400,
        message: validated.error,
      });
    }

    const q = validated.question;
    const chapterName =
      typeof raw.chapterName === 'string' && raw.chapterName.trim()
        ? raw.chapterName.trim()
        : 'General Chapter';
    const difficulty =
      typeof raw.difficulty === 'string' && raw.difficulty.trim() ? raw.difficulty.trim() : 'medium';
    const teacherId = actor?.role === 'teacher' ? actor.id : (raw.teacherId ?? null);

    return {
      id,
      text: q.text,
      type: canonicalType,
      options: q.options,
      correctAnswer: canonicalType === 'subjective' && !q.correctAnswer ? null : q.correctAnswer,
      tolerance: canonicalType === 'numerical' ? q.tolerance : null,
      explanation: q.explanation ? String(q.explanation) : null,
      points: q.points,
      subjectId,
      classId,
      chapterName,
      difficulty,
      teacherId,
      imageUrl: q.imageUrl ? String(q.imageUrl) : null,
      createdAt: raw.createdAt || new Date().toISOString(),
      updatedAt: raw.updatedAt ?? null,
    };
  }

  public async listQuestions(
    filters: {
      classId?: string;
      subjectId?: string;
      chapterName?: string;
      teacherId?: string;
      type?: CanonicalQuestionType | string;
    } = {},
    pagination?: PaginationParams,
    tx?: DbContext
  ): Promise<PaginatedResult<QuestionBankRecord>> {
    const { page, limit, offset } = normalizePagination(pagination);
    const clauses: string[] = [];
    const params: any[] = [];

    if (filters.classId) {
      params.push(filters.classId.trim());
      clauses.push(`class_id = $${params.length}`);
    }
    if (filters.subjectId) {
      params.push(filters.subjectId.trim());
      clauses.push(`subject_id = $${params.length}`);
    }
    if (filters.chapterName) {
      params.push(filters.chapterName.trim());
      clauses.push(`chapter_name = $${params.length}`);
    }
    if (filters.teacherId) {
      params.push(filters.teacherId.trim());
      clauses.push(`teacher_id = $${params.length}`);
    }
    if (filters.type !== undefined && filters.type !== null && String(filters.type).trim() !== '') {
      const normalizedType = normalizeQuestionType(filters.type, null);
      if (!normalizedType) {
        throw new AppDatabaseError({
          code: 'VALIDATION_ERROR',
          httpStatus: 400,
          message: `Unsupported question type filter "${String(filters.type)}".`,
        });
      }
      params.push(normalizedType);
      clauses.push(`type = $${params.length}`);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM question_bank ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);

      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT ${QUESTION_BANK_COLUMNS}
         FROM question_bank ${where}
         ORDER BY created_at DESC, id ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map(mapQuestionBankRow),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async findById(questionId: string, tx?: DbContext): Promise<QuestionBankRecord | null> {
    const cleanId = assertNonEmpty(questionId, 'Question id');
    try {
      const res = await this.query(
        tx,
        `SELECT ${QUESTION_BANK_COLUMNS} FROM question_bank WHERE id = $1`,
        [cleanId]
      );
      return res.rows[0] ? mapQuestionBankRow(res.rows[0]) : null;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  private async insertQuestionRow(
    client: pg.PoolClient,
    q: QuestionBankRecord
  ): Promise<QuestionBankRecord> {
    const correctAnswerParam =
      q.correctAnswer === null || q.correctAnswer === undefined
        ? null
        : JSON.stringify(q.correctAnswer);

    const res = await client.query(
      `INSERT INTO question_bank (
         id, text, type, options, correct_answer, tolerance, explanation,
         points, subject_id, class_id, chapter_name, difficulty, teacher_id,
         image_url, created_at
       ) VALUES (
         $1, $2, $3, $4::jsonb, $5::jsonb, $6, $7,
         $8, $9, $10, $11, $12, $13, $14, $15
       )
       RETURNING ${QUESTION_BANK_COLUMNS}`,
      [
        q.id,
        q.text,
        q.type,
        JSON.stringify(q.options),
        correctAnswerParam,
        q.tolerance ?? null,
        q.explanation ?? null,
        q.points,
        q.subjectId,
        q.classId,
        q.chapterName,
        q.difficulty,
        q.teacherId ?? null,
        q.imageUrl ?? null,
        q.createdAt,
      ]
    );
    return mapQuestionBankRow(res.rows[0]);
  }

  public async createQuestion(
    question: QuestionBankRecord,
    tx?: DbContext,
    actor?: QuestionScopeActor
  ): Promise<QuestionBankRecord> {
    const normalized = this.prepareNormalizedQuestion(question, actor);
    try {
      return await this.runInTx(tx, async (client) => {
        await this.verifyClassAndSubject(client, normalized.classId, normalized.subjectId);
        if (actor?.role === 'teacher') {
          await this.verifyTeacherScope(client, actor.id, normalized.classId, normalized.subjectId);
        }
        return await this.insertQuestionRow(client, normalized);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async createQuestionsBulk(
    questions: QuestionBankRecord[],
    tx?: DbContext,
    actor?: QuestionScopeActor
  ): Promise<QuestionBankRecord[]> {
    if (!Array.isArray(questions) || questions.length === 0) {
      throw new AppDatabaseError({
        code: 'VALIDATION_ERROR',
        httpStatus: 400,
        message: 'Questions array is required and must not be empty.',
      });
    }

    const normalizedList = questions.map((q) => this.prepareNormalizedQuestion(q, actor));

    try {
      return await this.runInTx(tx, async (client) => {
        for (const item of normalizedList) {
          await this.verifyClassAndSubject(client, item.classId, item.subjectId);
          if (actor?.role === 'teacher') {
            await this.verifyTeacherScope(client, actor.id, item.classId, item.subjectId);
          }
        }

        const inserted: QuestionBankRecord[] = [];
        for (const item of normalizedList) {
          inserted.push(await this.insertQuestionRow(client, item));
        }
        return inserted;
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async updateQuestion(
    questionId: string,
    patch: Partial<QuestionBankRecord>,
    tx?: DbContext,
    actor?: QuestionScopeActor
  ): Promise<QuestionBankRecord | null> {
    const cleanId = assertNonEmpty(questionId, 'Question id');
    try {
      return await this.runInTx(tx, async (client) => {
        const curRes = await client.query(
          `SELECT ${QUESTION_BANK_COLUMNS} FROM question_bank WHERE id = $1 FOR UPDATE`,
          [cleanId]
        );
        if (curRes.rows.length === 0) return null;
        const current = mapQuestionBankRow(curRes.rows[0]);

        if (
          (patch.id !== undefined && patch.id !== current.id) ||
          (patch.teacherId !== undefined && patch.teacherId !== current.teacherId) ||
          (patch.createdAt !== undefined && patch.createdAt !== current.createdAt)
        ) {
          throw new AppDatabaseError({
            code: 'FORBIDDEN_FIELD_UPDATE',
            httpStatus: 403,
            message: 'Question identifier, teacherId, and createdAt are immutable.',
          });
        }

        if (actor?.role === 'teacher') {
          if (current.teacherId && current.teacherId !== actor.id) {
            throw new AppDatabaseError({
              code: 'FORBIDDEN_OWNERSHIP',
              httpStatus: 403,
              message: 'You can only modify your own questions.',
            });
          }
          await this.verifyTeacherScope(client, actor.id, current.classId, current.subjectId);
        }

        const nextClassId = patch.classId !== undefined ? patch.classId : current.classId;
        const nextSubjectId = patch.subjectId !== undefined ? patch.subjectId : current.subjectId;
        await this.verifyClassAndSubject(client, nextClassId, nextSubjectId);
        if (actor?.role === 'teacher') {
          await this.verifyTeacherScope(client, actor.id, nextClassId, nextSubjectId);
        }

        const candidate = this.prepareNormalizedQuestion({
          id: current.id,
          text: patch.text !== undefined ? patch.text : current.text,
          type: patch.type !== undefined ? patch.type : current.type,
          options: patch.options !== undefined ? patch.options : current.options,
          correctAnswer: patch.correctAnswer !== undefined ? patch.correctAnswer : current.correctAnswer,
          tolerance: patch.tolerance !== undefined ? patch.tolerance : current.tolerance,
          explanation: patch.explanation !== undefined ? patch.explanation : current.explanation,
          points: patch.points !== undefined ? patch.points : current.points,
          subjectId: nextSubjectId,
          classId: nextClassId,
          chapterName: patch.chapterName !== undefined ? patch.chapterName : current.chapterName,
          difficulty: patch.difficulty !== undefined ? patch.difficulty : current.difficulty,
          teacherId: current.teacherId ?? null,
          imageUrl: patch.imageUrl !== undefined ? patch.imageUrl : current.imageUrl,
          createdAt: current.createdAt,
        });

        const correctAnswerParam =
          candidate.correctAnswer === null || candidate.correctAnswer === undefined
            ? null
            : JSON.stringify(candidate.correctAnswer);

        const updRes = await client.query(
          `UPDATE question_bank
           SET text = $1,
               type = $2,
               options = $3::jsonb,
               correct_answer = $4::jsonb,
               tolerance = $5,
               explanation = $6,
               points = $7,
               subject_id = $8,
               class_id = $9,
               chapter_name = $10,
               difficulty = $11,
               image_url = $12,
               updated_at = NOW()
           WHERE id = $13
           RETURNING ${QUESTION_BANK_COLUMNS}`,
          [
            candidate.text,
            candidate.type,
            JSON.stringify(candidate.options),
            correctAnswerParam,
            candidate.tolerance ?? null,
            candidate.explanation ?? null,
            candidate.points,
            candidate.subjectId,
            candidate.classId,
            candidate.chapterName,
            candidate.difficulty,
            candidate.imageUrl ?? null,
            cleanId,
          ]
        );
        return mapQuestionBankRow(updRes.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async deleteQuestion(
    questionId: string,
    tx?: DbContext,
    actor?: QuestionScopeActor
  ): Promise<boolean> {
    const cleanId = assertNonEmpty(questionId, 'Question id');
    try {
      return await this.runInTx(tx, async (client) => {
        if (actor?.role === 'teacher') {
          const curRes = await client.query(
            `SELECT ${QUESTION_BANK_COLUMNS} FROM question_bank WHERE id = $1 FOR UPDATE`,
            [cleanId]
          );
          if (curRes.rows.length === 0) return false;
          const current = mapQuestionBankRow(curRes.rows[0]);
          if (current.teacherId && current.teacherId !== actor.id) {
            throw new AppDatabaseError({
              code: 'FORBIDDEN_OWNERSHIP',
              httpStatus: 403,
              message: 'You can only delete your own questions.',
            });
          }
          await this.verifyTeacherScope(client, actor.id, current.classId, current.subjectId);
        }

        const delRes = await client.query('DELETE FROM question_bank WHERE id = $1', [cleanId]);
        return (delRes.rowCount ?? 0) > 0;
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
}
