# Phase 4A-4B-6: Notification, Study Materials, Support Tickets & Audit Repositories

## 1. Objective

Implement the remaining PostgreSQL domain repositories (`NotificationRepo`, `StudyMaterial`, `SupportTicket`, and `AuditRepo`) using the Phase 4A-4A foundation while preserving JSON runtime persistence and leaving `data/nexus_school_db.json` and `nexus_ranaji_dev` untouched.

## 2. Files Created & Modified

- **Created:**
  - `server/postgres/notification.repository.ts` (`PostgresNotificationRepository`, `isNotificationVisibleToActor`)
  - `server/postgres/study-material.repository.ts` (`PostgresStudyMaterialRepository`)
  - `server/postgres/support-ticket.repository.ts` (`PostgresSupportTicketRepository`)
  - `server/postgres/audit.repository.ts` (`PostgresAuditRepository`)
  - `tests/phase4a4b6-remaining-repositories.test.ts`
- **Modified:**
  - `server/postgres/repositories.ts` — added `unreadOnly`, `findById`, `visibility` support to `NotificationRepo`; added `divisionId`/`teacherId`/`actor` filters to `CommunicationRepo`; added `AuditRepo`.
  - `server/postgres/index.ts` — exported all 4 new repositories.

## 3. Domain Safeguards

1. **Notifications:** Enforces recipient isolation and linked-parent visibility (`isNotificationVisibleToActor` + SQL `WHERE` visibility), atomic `ON CONFLICT ... DO NOTHING` deduplication on `(event_key, target_role, COALESCE(target_user_id, ''))`, and normalized `notification_reads` state.
2. **Study Materials:** Enforces teacher assignment/ownership (`teacher_assignments`), validates non-archived class/division/subject references, and rejects inline binary `data:` URIs (keeping file content outside PostgreSQL).
3. **Support Tickets:** Enforces linked-child parent scope (`parent_children`), duplicate open ticket prevention (`409`), chronological `ticket_replies`, and transactional `Open -> In Progress` advancement on faculty/superadmin replies.
4. **Audits:** Provides immutable read/pagination across `login_audits`, `cheating_audits`, `submission_audits`, and `deleted_credential_audits`, enforces superadmin/scoped access, and strips sensitive fields (`passwordHash`, `token`, `jwt`) from snapshot payloads.

## 4. Verification Scope

- Verified via isolated stateful mock `PoolLike` tests in `tests/phase4a4b6-remaining-repositories.test.ts`.
- Live PostgreSQL (`nexus_ranaji_dev`) and `data/nexus_school_db.json` remain untouched, and `server.ts` / `server.js` / `src/*` remain unchanged.
