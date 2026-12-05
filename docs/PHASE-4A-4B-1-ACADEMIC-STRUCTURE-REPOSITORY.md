# Nexus Ranaji Examination System — Phase 4A-4B-1 Academic Structure Repository

**Date:** 2026-12-04  
**Repository:** `C:\Users\malpa\Projects\nexus-github-release` (`main`, `b434a2304d366c9a069599e8d59a6877111bd218`)  
**Scope:** `AcademicStructureRepo` PostgreSQL implementation (`server/postgres/academic-structure.repository.ts`), isolated mock tests, and documentation. Application runtime remains JSON-backed.

---

## 1. Interface Update Note (`server/postgres/repositories.ts`)
In Phase 4A-4A, `AcademicStructureRepo` only declared `list*` and `get/updateAcademicConfig`. To fulfill Phase 4A-4B-1 CRUD and single-current-year requirements, `AcademicStructureRepo` was extended (preserving all existing signatures) with:
- Academic Years: `getAcademicYearById`, `createAcademicYear`, `updateAcademicYear`, `setCurrentAcademicYear`
- Classes: `getClassById`, `createClass`, `updateClass`, `deleteClass`
- Divisions: `getDivisionById`, `createDivision`, `updateDivision`, `deleteDivision`
- Subjects: `getSubjectById`, `createSubject`, `updateSubject`, `deleteSubject`
- Class-Subjects: `addClassSubject`, `removeClassSubject`, `replaceClassSubjects`

---

## 2. Implementation & Concurrency Design (`academic-structure.repository.ts`)
- **Parameterized SQL:** All queries use `$1..$n` bind parameters; zero string interpolation of input values.
- **Error Mapping:** All PostgreSQL errors are mapped via `mapPostgresError()` into `AppDatabaseError` (`23505` -> `409`, `23503` -> `400`, missing target -> `404`).
- **Single-Current Academic Year Invariant:** `setCurrentAcademicYear` and `isCurrent: true` creates/updates run inside `withTransaction(..., { isolationLevel: 'SERIALIZABLE', retryOnSerializationFailure: true, maxRetries: 2 })`, locking the target row (`FOR UPDATE`) and clearing any prior `is_current = TRUE` row before setting the new one, respecting `uq_academic_years_single_current`.
- **Transactional Class-Subject Replacement:** `replaceClassSubjects(classId, subjectIds)` locks the parent `classes` row (`FOR UPDATE`), deduplicates `subjectIds`, deletes old mappings, and inserts new ones atomically—rolling back completely if any `subjectId` fails FK validation.
- **Deterministic Ordering:** Explicit `ORDER BY` clauses on every list query (`is_current DESC, name DESC`, `level DESC, name ASC`, `class_id ASC, name ASC`, etc.).

---

## 3. Verification
- `npm run lint` (`tsc --noEmit`): Passed.
- `tests/phase4a4b1-academic-structure.test.ts`: 4/4 isolated tests passed using stateful in-memory mock `PoolLike` (zero persistent writes to `nexus_ranaji_dev` or `data/nexus_school_db.json`).
- Remaining limitation: Live execution against `nexus_ranaji_dev` is deferred until the runtime adapter integration checkpoint so `nexus_ranaji_dev` remains clean/empty.
