# Phase 4A-4B-2: User & Authentication PostgreSQL Repository

## 1. Objective

Implement `UserAuthRepo` using the Phase 4A-4A PostgreSQL foundation while keeping the active application runtime strictly JSON-backed and preserving `data/nexus_school_db.json` and `nexus_ranaji_dev` untouched.

## 2. Files Created & Updated

- **Updated contract:** `server/postgres/repositories.ts`
  - Added `PublicUserRecord = Omit<UserRecord, 'passwordHash'>` so ordinary user queries and mutations never expose `password_hash`.
  - Added `AuthCredentialsRecord`, `LoginAuditRecord`, and `DeletedCredentialAuditInput`.
  - Updated `UserAuthRepo` with `listUsers`, `findById`, `findByIdentifier`, `findAuthCredentialsByIdentifier`, `createUser`, `updateUser`, `updatePasswordHash`, `deleteUser`, parent-child CRUD/reconciliation (`getLinkedChildIds`, `getLinkedParentIds`, `linkParentChild`, `unlinkParentChild`, `replaceParentChildren`), teacher assignment CRUD/reconciliation (`getTeacherAssignments`, `listTeachersByClassOrSubject`, `addTeacherAssignment`, `removeTeacherAssignment`, `replaceTeacherAssignments`), `adjustStudentBonusPoints`, `recordLoginAudit`, and `listLoginAudits`.
- **Implemented repository:** `server/postgres/user-auth.repository.ts` (`PostgresUserAuthRepository`).
- **Exported repository:** `server/postgres/index.ts`.
- **Isolated test suite:** `tests/phase4a4b2-user-auth.test.ts`.

## 3. Security & Integrity Safeguards

1. **Credential Isolation:**
   - `PUBLIC_USER_COLUMNS` excludes `password_hash` across `listUsers`, `findById`, `findByIdentifier`, `createUser`, `updateUser`, and `listTeachersByClassOrSubject`.
   - `findAuthCredentialsByIdentifier(identifier, expectedRole?)` is the sole credential-lookup method and returns only `{ id, username, role, passwordHash, mustChangePassword }`.
2. **Profile-Allowlisted Updates:**
   - `updateUser` explicitly rejects `role`, `passwordHash`, or `password` with `403 FORBIDDEN_FIELD_UPDATE`.
   - Password rotation is isolated to `updatePasswordHash(userId, passwordHash, mustChangePassword)`.
3. **Deletion Audit:**
   - `deleteUser` atomically deletes the user and inserts into `deleted_credential_audits` inside a single transaction.
4. **Parent-Child Integrity:**
   - Enforces `parent_id !== student_id` (`400 INVALID_RELATIONSHIP`), validates `parent` and `student` roles (`400 INVALID_ROLE` / `404 NOT_FOUND`), maps duplicate links (`23505`) to `409`, and validates all student IDs before replacing links in `replaceParentChildren`.
5. **Teacher Assignment Integrity:**
   - Normalizes empty/`'all'` `divisionId` to `NULL` (all divisions in class).
   - Validates teacher role (`400 INVALID_TEACHER`), class/subject existence, and that any non-null `divisionId` belongs to `classId` (`400 INVALID_DIVISION_CLASS_MISMATCH`).
   - `listTeachersByClassOrSubject` matches both class-wide (`division_id IS NULL`) and division-specific assignments.
6. **Parameterized SQL:**
   - All queries use `$1`, `$2`, ... placeholders; zero raw value interpolation.

## 4. Verification Scope

- Verified via isolated stateful mock `PoolLike` unit tests in `tests/phase4a4b2-user-auth.test.ts`.
- Live PostgreSQL (`nexus_ranaji_dev`) remains untouched (0 rows), and `server.ts` / `server.js` / `src/*` remain unchanged and JSON-backed.
