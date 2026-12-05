# PHASE 4E — ROUTE PARITY MAPPING

**Repository**: `C:\Users\malpa\Projects\nexus-github-release`  
**Branch**: `main`  
**Baseline HEAD**: `b434a2304d366c9a069599e8d59a6877111bd218`  
**Total Route Declarations in `server.ts`**: `103` (`52` already wired in Phase 4B/4C, `51` remaining inspected below)

---

## 1. Persistent Secondary Routes to Integrate (37 Route Declarations)

| Line | Method & Path | Current Implementation | Target PG Repository & Method(s) | PG Table(s) | Auth & Ownership | Tx Needed | Phase 4E Status |
|---|---|---|---|---|---|---|---|
| 2392 | `POST /api/storage/upload` | Writes file + `uploadedFiles` in-memory | `storageMetadata.upsertMetadata` | `uploaded_files` | `requireAuth`, `teacher`/`superadmin` | No | Planned |
| 3802 | `GET /api/auth/public-users`, `/api/users/public` | In-memory `users` summary | `userAuth.listUsers`, `academicStructure.listClasses/Divisions` | `users`, `classes`, `divisions` | Public non-sensitive directory | No | Planned |
| 3856 | `GET /api/auth/users` | In-memory `users` (redacted) | `userAuth.listUsers` + `hydratePgUserForAuth` | `users`, `parent_children`, `teacher_assignments` | `requireAuth`, `superadmin` | No | Planned |
| 3863 | `GET /api/admin/credentials` | In-memory `users` (redacted) | `userAuth.listUsers` + `hydratePgUserForAuth` | `users`, `parent_children`, `teacher_assignments` | `requireAuth`, `superadmin` | No | Planned |
| 3888 | `GET /api/admin/audits`, `/api/admin/audit` | In-memory `loginAudits` + `cheatingAudits` + `deletedCredentialAudits` | `audits.listLoginAudits`, `listCheatingAudits`, `listDeletedCredentialAudits` | `login_audits`, `cheating_audits`, `deleted_credential_audits` | `requireAuth`, `superadmin` | No | Planned |
| 3981 | `POST /api/admin/create-credential`, `/api/auth/users`, `/api/admin/credentials` | In-memory `users` | `userAuth.createUser`, `replaceParentChildren`, `replaceTeacherAssignments` | `users`, `parent_children`, `teacher_assignments` | `requireAuth`, `superadmin` | Yes (`withTransaction`) | Planned |
| 4173 | `POST /api/admin/credentials/bulk` | In-memory `users` bulk loop | `userAuth.createUser`, `academicStructure.listClasses/Divisions` | `users`, `classes`, `divisions` | `requireAuth`, `superadmin` | Yes (per-row or batch) | Planned |
| 4376 | `PUT /api/admin/credentials/:id`, `/api/auth/users/:id` | In-memory `users` update | `userAuth.updateUser`, `replaceParentChildren`, `replaceTeacherAssignments` | `users`, `parent_children`, `teacher_assignments` | `requireAuth`, `superadmin` | Yes (`withTransaction`) | Planned |
| 4502 | `POST /api/admin/credentials/:id/reset-password`, `/api/auth/users/:id/reset-password` | In-memory `users` password update | `userAuth.updatePasswordHash` | `users` | `requireAuth`, `superadmin` | No | Planned |
| 4665 | `PUT /api/admin/classes/:id` | In-memory `classes` | `academicStructure.updateClass` | `classes` | `requireAuth`, `superadmin` | No | Planned |
| 4692 | `DELETE /api/admin/classes/:id` | In-memory `classes` | `academicStructure.deleteClass` | `classes` | `requireAuth`, `superadmin` | No | Planned |
| 4780 | `PUT /api/admin/divisions/:id` | In-memory `divisions` | `academicStructure.updateDivision` | `divisions` | `requireAuth`, `superadmin` | No | Planned |
| 4802 | `DELETE /api/admin/divisions/:id` | In-memory `divisions` | `academicStructure.deleteDivision` | `divisions` | `requireAuth`, `superadmin` | No | Planned |
| 4875 | `DELETE /api/admin/subjects/:id` | In-memory `subjects` | `academicStructure.deleteSubject` | `subjects` | `requireAuth`, `superadmin` | No | Planned |
| 4897 | `POST /api/admin/teachers/assign` | In-memory `users.assignedSubjects` | `userAuth.replaceTeacherAssignments` | `teacher_assignments` | `requireAuth`, `superadmin` | Yes | Planned |
| 4951 | `GET /api/admin/stats` | In-memory counts | `userAuth`, `academicStructure`, `exams`, `attemptsAndSubmissions`, `questionBank`, `communications` | `users`, `classes`, `exams`, `submissions`, `question_bank`, `support_tickets` | `requireAuth`, `superadmin` | No | Planned |
| 5129 | `PUT /api/teacher/exams/:id` | In-memory `exams` + notifications | `exams.updateExam`, `notifications.createIfNotExists` | `exams`, `exam_questions`, `notifications` | `requireAuth`, `teacher` (owner)/`superadmin` | Yes | Planned |
| 5474 | `PUT /api/teacher/question-bank/:id` | In-memory `questionBank` | `questionBank.updateQuestion` | `question_bank` | `requireAuth`, `teacher` (owner/scope)/`superadmin` | No | Planned |
| 5565 | `POST /api/teacher/bulk-questions` | In-memory `questionBank` | `questionBank.createQuestionsBulk` | `question_bank` | `requireAuth`, `teacher`/`superadmin` | Yes | Planned |
| 5768 | `DELETE /api/teacher/submissions/:submissionId` | In-memory `submissions`, `submissionAudits`, `examAttempts`, `cheatingAudits` | `attemptsAndSubmissions.deleteSubmissionAndArchive` (new) | `submissions`, `submission_audits`, `exam_attempts`, `cheating_audits`, `users` | `requireAuth`, `teacher` (class/exam owner)/`superadmin` | Yes (`withTransaction`) | Planned |
| 6053 | `POST /api/teacher/reschedule` | In-memory `submissions`, `examAttempts`, `cheatingAudits`, `notifications` | `attemptsAndSubmissions.markSubmissionRescheduled`, `reverseBonusPointsOnce`, `notifications.createIfNotExists` | `submissions`, `submission_audits`, `exam_attempts`, `cheating_audits`, `users`, `notifications` | `requireAuth`, `teacher` (class/exam owner)/`superadmin` | Yes (`withTransaction`) | Planned |
| 6134 | `GET /api/teacher/academic-rules` | In-memory `academicConfig` | `academicStructure.getAcademicConfig` | `academic_config` | `requireAuth`, `teacher`/`superadmin` | No | Planned |
| 6138 | `PUT /api/teacher/academic-rules` | In-memory `academicConfig` | `academicStructure.updateAcademicConfig` | `academic_config` | `requireAuth`, `superadmin` | No | Planned |
| 6149 | `GET /api/teacher/student-standings` | In-memory `users` + `submissions` | `userAuth.listUsers({ role: 'student' })`, `attemptsAndSubmissions.listSubmissions`, `academicStructure.listClasses/Divisions` | `users`, `submissions`, `classes`, `divisions` | `requireAuth`, `teacher` (assigned classes)/`superadmin` | No | Planned |
| 6658 | `GET /api/student/profile` | In-memory `users`, `classes`, `divisions`, `submissions` | `userAuth.findById`, `academicStructure.listClasses/Divisions`, `attemptsAndSubmissions.listSubmissions`, `userAuth.getLinkedParentIds` | `users`, `classes`, `divisions`, `submissions`, `parent_children` | `requireAuth`, `student` | No | Planned |
| 7834 | `GET /api/parent/children/:studentId/details` | In-memory `users`, `submissions`, `exams`, `cheatingAudits` | `userAuth.findById`, `userAuth.getLinkedChildIds`, `attemptsAndSubmissions.listSubmissions`, `audits.listCheatingAudits` | `users`, `parent_children`, `submissions`, `cheating_audits`, `classes`, `divisions` | `requireAuth`, `parent` (linked child)/`superadmin` | No | Planned |
| 7973 | `GET /api/parent/recipients` | In-memory `users`, `subjects`, `classes` | `userAuth.findById`, `userAuth.getLinkedChildIds`, `userAuth.listTeachersByClassOrSubject`, `academicStructure.listSubjects` | `users`, `parent_children`, `teacher_assignments`, `subjects` | `requireAuth`, `parent` (linked child)/`superadmin` | No | Planned |
| 8049 | `GET /api/teacher/roster` | In-memory `users`, `classes`, `divisions` | `userAuth.listUsers`, `academicStructure.listClasses/Divisions` | `users`, `parent_children`, `classes`, `divisions` | `requireAuth`, `teacher` (assigned classes)/`superadmin` | No | Planned |
| 8155 | `POST /api/teacher/students` | In-memory `users` | `userAuth.createUser`, `userAuth.linkParentChild` | `users`, `parent_children` | `requireAuth`, `teacher` (assigned class)/`superadmin` | Yes | Planned |
| 8327 | `POST /api/teacher/parents` | In-memory `users` | `userAuth.createUser`, `userAuth.replaceParentChildren` | `users`, `parent_children` | `requireAuth`, `teacher` (assigned student class)/`superadmin` | Yes | Planned |
| 8420 | `PUT /api/teacher/users/:id` | In-memory `users` | `userAuth.updateUser`, `userAuth.replaceParentChildren` | `users`, `parent_children` | `requireAuth`, `teacher` (assigned class)/`superadmin` | Yes | Planned |
| 8613 | `DELETE /api/teacher/users/:id` | In-memory `users` + `deletedCredentialAudits` | `userAuth.deleteUser` | `users`, `deleted_credential_audits` | `requireAuth`, `teacher` (assigned class)/`superadmin` | Yes | Planned |
| 9000 | `GET /api/admin/reports/school-analytics` | In-memory `classes`, `subjects`, `exams`, `submissions`, `users` | `academicStructure`, `exams`, `attemptsAndSubmissions`, `userAuth` | `classes`, `subjects`, `exams`, `submissions`, `users` | `requireAuth`, `superadmin` | No | Planned |
| 9444 | `POST /api/notifications` | In-memory `appNotifications` | `notifications.createIfNotExists` | `notifications` | `requireAuth`, `teacher` (assigned student)/`superadmin` | No | Planned |
| 9482 | `POST /api/student/cheating-event` | In-memory `cheatingAudits`, `examAttempts` | `attemptsAndSubmissions.recordProctoringEvent`, `exams.findById` | `cheating_audits`, `exam_attempts` | `requireAuth`, `student` | Yes | Planned |
| 9767 | `DELETE /api/tickets/:id` | In-memory `supportTickets` | `communications.supportTickets.deleteSupportTicket` (new) | `support_tickets`, `ticket_replies` | `requireAuth`, `parent` (owner)/`superadmin` | Yes | Planned |
| 9906 | `POST /api/system/reset-demo` | Resets in-memory JSON state | Guarded in PostgreSQL mode (`400` refusing demo reset on PG) | N/A | `requireAuth`, `superadmin` | No | Planned |

---

## 2. Intentionally Runtime-Only / Infrastructure / Already-Wired Routes (14 Declarations)

- `2455`: `GET /api/storage/files/:filename` — already authenticates via PG-backed `authenticateBearerRequest`; serves binary file from `UPLOADS_DIR`.
- `3973`: `GET /api/admin/audits/key-health` — runtime Gemini multi-key pool health (in-memory service state, non-DB).
- `8681, 8706, 8745, 8840, 8870, 8879, 8899, 8912, 8983` (`9` routes): `/api/ai/*` — ephemeral AI tutor threads and Gemini runtime services (explicitly excluded from persistent PostgreSQL schema in Phase 4A–4D).
- `9936, 9942, 9962` (`3` routes): `/api/database/connect`, `/api/database/sync`, `/api/database/run-migrations` — already wired to `runtimeStorage` / PostgreSQL control plane.
- `9988, 10089` (`2` routes): `ALL /api/*` 404 handler and `GET *` SPA catch-all.
