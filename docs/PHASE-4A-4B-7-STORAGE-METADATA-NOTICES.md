# Phase 4A-4B-7: Storage Metadata & School Notices PostgreSQL Repositories

## 1. Objective

Complete the remaining PostgreSQL repository contracts (`StorageMetadataRepo` and `school_notices`) using the Phase 4A-4A foundation while preserving the active JSON-backed runtime and leaving `data/nexus_school_db.json` and `nexus_ranaji_dev` untouched.

## 2. Files Created & Modified

- **Created:**
  - `server/postgres/storage-metadata.repository.ts` (`PostgresStorageMetadataRepository`)
  - `server/postgres/school-notice.repository.ts` (`PostgresSchoolNoticeRepository`, `isNoticeVisibleToActor`)
  - `tests/phase4a4b7-storage-notices.test.ts`
- **Modified:**
  - `server/postgres/repositories.ts` — added `SchoolNoticeRecord` and `listFileMetadata` / optional `actor` parameters on `StorageMetadataRepo`.
  - `server/postgres/index.ts` — exported `./storage-metadata.repository.ts` and `./school-notice.repository.ts`.

## 3. Safeguards Implemented

1. **Storage Metadata (`uploaded_files`):**
   - Rejects path-traversal filenames (`/`, `\`, `..`, `\0`).
   - Enforces private file access (`is_private = TRUE` or `private_` / `private-` prefix) to the owner or `superadmin`.
   - Prevents non-superadmin users from claiming or overwriting another user's ownership.
   - `deleteFileMetadata` removes only the PostgreSQL metadata row and never touches physical files on disk.
2. **School Notices (`school_notices`):**
   - Enforces `isNoticeVisibleToActor` role/audience visibility (`superadmin` sees all, `teacher` sees authored + faculty/teacher/staff, `student` sees student/all, `parent` sees parent/all).
   - Restricts notice creation and deletion to `teacher` and `superadmin`, and prevents teachers from deleting notices authored by others.

## 4. Verification Scope

- Verified via isolated stateful mock `PoolLike` tests in `tests/phase4a4b7-storage-notices.test.ts`.
- Live PostgreSQL (`nexus_ranaji_dev`) and `data/nexus_school_db.json` remain untouched, and `server.ts` / `server.js` / `src/*` remain unchanged.
