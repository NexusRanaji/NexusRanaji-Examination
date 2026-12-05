# Phase 4A-4B-4: Exam PostgreSQL Repository

## 1. Objective

Implement `ExamRepo` using the Phase 4A-4A PostgreSQL foundation while keeping the active runtime JSON-backed and leaving `data/nexus_school_db.json` and `nexus_ranaji_dev` untouched.

## 2. Files Created & Modified

- **Created:** `server/postgres/exam.repository.ts` (`PostgresExamRepository`).
- **Created:** `tests/phase4a4b4-exam-repository.test.ts`.
- **Modified:** `server/postgres/repositories.ts` — extended `ExamRepo.listExams` filters with optional `subjectId`, `scheduledAfter`, `scheduledBefore`, and added optional `actor?: QuestionScopeActor` to write methods for teacher ownership/scope enforcement.
- **Modified:** `server/postgres/index.ts` — exported `./exam.repository.ts`.

## 3. Validation, Lifecycle & Relationship Safeguards

1. **Academic & Division Scope:**
   - Verifies non-archived `classes`, `subjects`, `class_subjects`, and `divisions` (when `isAllDivisions === false`).
   - Normalizes `'all'` / empty / `null` `divisionId` to `{ divisionId: null, isAllDivisions: true }`.
   - `listExams({ divisionId })` matches both division-specific exams and `is_all_divisions = TRUE` exams.
2. **Schedule, Duration, Marks & Passing Score:**
   - Requires `durationMinutes` to be an integer `> 0`, `0 <= passingScore <= 100` (preserving `0`), and `startTime < endTime`.
   - Computes `totalMarks` from validated question points (preserving `0`) without truthiness defaults.
3. **Exam-Question Snapshot Integrity:**
   - Validates all questions with `validateAndNormalizeQuestionInput` (7 canonical types + legacy aliases), rejects duplicate question IDs per exam (`409 DUPLICATE_EXAM_QUESTION`), and orders deterministically by `position ASC, id ASC`.
   - Updating or replacing `exam_questions` never modifies `question_bank`.
4. **Ownership & Transactions:**
   - Enforces teacher ownership (`teacher_id === actor.id`) and `teacher_assignments` scope, rejects immutable `id`/`teacherId`/`createdAt` changes (`403 FORBIDDEN_FIELD_UPDATE`), and runs all multi-step mutations inside `withTransaction()`.

## 4. Verification Scope

- Verified via isolated stateful mock `PoolLike` tests in `tests/phase4a4b4-exam-repository.test.ts`.
- Live PostgreSQL (`nexus_ranaji_dev`) and `data/nexus_school_db.json` remain untouched, and `server.ts` / `server.js` / `src/*` remain unchanged.
