# Phase 4A-4B-3: Question Bank PostgreSQL Repository

## 1. Objective

Implement `QuestionBankRepo` using the Phase 4A-4A PostgreSQL foundation while preserving the active JSON-backed runtime and leaving `data/nexus_school_db.json` and `nexus_ranaji_dev` untouched.

## 2. Files Created & Updated

- **Updated contract:** `server/postgres/repositories.ts`
  - Added `QuestionScopeActor` (`{ id: string; role: 'superadmin' | 'teacher' }`).
  - Added `type?: CanonicalQuestionType | string` filter to `QuestionBankRepo.listQuestions`.
  - Added `createQuestionsBulk(questions, tx?, actor?)` for atomic multi-row question creation.
  - Added optional `actor?: QuestionScopeActor` to `createQuestion`, `createQuestionsBulk`, `updateQuestion`, and `deleteQuestion` for repository-level ownership and class/subject scope enforcement.
- **Implemented repository:** `server/postgres/question-bank.repository.ts` (`PostgresQuestionBankRepository`).
- **Exported repository:** `server/postgres/index.ts`.
- **Isolated test suite:** `tests/phase4a4b3-question-bank.test.ts`.

## 3. Question-Type, JSONB & Marks Integrity

1. **Canonical Types & Legacy Aliases:**
   - Reuses `normalizeQuestionType` and `validateAndNormalizeQuestionInput` from `src/lib/questionTypes.ts` to support all 7 canonical types (`single`, `true_false`, `multi`, `short`, `numerical`, `fill_blank`, `subjective`) and accepted legacy aliases while rejecting unsupported types.
2. **Marks/Points & Tolerance:**
   - Preserves `0` for `points`/`marks` and `tolerance` without truthiness fallbacks; rejects negative or non-finite values.
3. **JSONB Safety:**
   - Serializes `options` and `correct_answer` cleanly into JSONB (`NULL` for empty `subjective` `correct_answer`) and validates stored JSONB shapes on read, rejecting corrupt data rather than returning malformed questions.

## 4. Ownership, Scope & Transaction Safeguards

- Verifies class existence (non-archived), subject existence, and `class_subjects` mapping before writes.
- When `actor.role === 'teacher'`, rejects spoofed `teacherId` values (`403 FORBIDDEN_OWNERSHIP`), verifies `teacher_assignments` for `(teacherId, classId, subjectId)` (`403 FORBIDDEN_SCOPE`), and prevents editing or deleting another teacher's questions.
- Rejects mutations to immutable `id`, `teacherId`, and `createdAt` fields (`403 FORBIDDEN_FIELD_UPDATE`).
- `createQuestionsBulk` validates all rows and executes inserts inside `withTransaction()` so any failure rolls back the entire batch atomically.

## 5. Verification Scope

- Verified via isolated stateful mock `PoolLike` tests in `tests/phase4a4b3-question-bank.test.ts`.
- Live PostgreSQL (`nexus_ranaji_dev`) and `data/nexus_school_db.json` remain untouched, and `server.ts` / `server.js` / `src/*` remain unchanged.
