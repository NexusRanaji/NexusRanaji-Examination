# Phase 4A-4B-5: Attempt & Submission PostgreSQL Repository

## 1. Objective

Implement `AttemptSubmissionRepo` using the Phase 4A-4A PostgreSQL foundation while preserving the active JSON-backed runtime and leaving `data/nexus_school_db.json` and `nexus_ranaji_dev` untouched.

## 2. Files Created & Modified

- **Created:** `server/postgres/attempt-submission.repository.ts` (`PostgresAttemptSubmissionRepository`, `computeServerAttemptTiming`, `EXAM_SUBMIT_GRACE_MS`).
- **Created:** `tests/phase4a4b5-attempt-submission.test.ts`.
- **Modified:** `server/postgres/repositories.ts` — added `AttemptScopeActor`, `ProctoringEventInput`, `ProctoringEventResult`, and `AttemptSubmissionRepo` methods (`findAttemptById`, `listAttempts`, `markAttemptExpired`, `listSubmissions`, `recordProctoringEvent`, plus optional `opts`/`actor` parameters on existing methods).
- **Modified:** `server/postgres/index.ts` — exported `./attempt-submission.repository.ts`.

## 3. Core Safeguards

1. **Server-Enforced Timer & Deadlines:**
   - Computes personal deadline as `Math.min(startedAt + durationMinutes, exam.endTime)`.
   - Rejects answer saves after expiry (transitioning attempt status to `expired`), and enforces the 60-second `EXAM_SUBMIT_GRACE_MS` window on submissions.
2. **Answer-Saving & Attempt Lifecycle:**
   - Validates `answersPatch` keys against `exam_questions` for the attempt's `examId`, merges answers without clobbering existing entries, and rejects writes to `completed`, `expired`, or `rescheduled` attempts.
3. **Submission Idempotency & Grading:**
   - Replays matching `(examId, studentId, idempotencyKey)` submissions without re-inserting or double-awarding bonus points; enforces active submission uniqueness (`409 DUPLICATE_SUBMISSION`).
   - Grades answers server-side via `gradeQuestionResponse` (`src/lib/questionTypes.ts`), keeping `subjective` submissions `pending_manual` (`passed = null`, `bonusPointsAwarded = 0`).
   - `updateSubmissionEvaluation` enforces `0 <= mark <= maxPoints` for subjective questions, recomputes totals/percentage/pass, and adjusts student `bonus_points` atomically.
4. **Reschedule, Bonus Reversal & Proctoring:**
   - `markSubmissionRescheduled` reverses bonus points once (`reverseBonusPointsOnce`), archives a snapshot to `submission_audits`, and marks active `exam_attempts` as `rescheduled` so retakes preserve historical records.
   - `recordProctoringEvent` deduplicates via `processed_event_ids` and records `cheating_audits`.

## 4. Verification Scope

- Verified via isolated stateful mock `PoolLike` tests in `tests/phase4a4b5-attempt-submission.test.ts`.
- Live PostgreSQL (`nexus_ranaji_dev`) and `data/nexus_school_db.json` remain untouched, and `server.ts` / `server.js` / `src/*` remain unchanged.
