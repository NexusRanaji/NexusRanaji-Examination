# Nexus Ranaji Examination System — Controlled UAT Test Plan

**Status:** Pending Execution (Prepared in Phase 3A — do not mark Pass/Fail until executed by a UAT tester)
**Target Environment:** Local Staging (`http://localhost:3100`, isolated `staging/nexus_staging_db.json`, `DATABASE_URL=` cleared)
**Synthetic Accounts:** Read from gitignored `staging/STAGING_CREDENTIALS.local.txt`

---

## 1. Superadmin Portal Workflows

| Test ID | Preconditions | Steps | Expected Result | Actual Result | Pass/Fail | Evidence |
|---|---|---|---|---|---|---|
| **UAT-ADM-01** | Staging server running; tester has `uat.admin` credentials from `staging/STAGING_CREDENTIALS.local.txt`. | 1. Open `http://localhost:3100`.<br>2. Select Superadmin portal.<br>3. Log in with `uat.admin` and staging password.<br>4. Click Logout. | Login succeeds, Superadmin dashboard loads synthetic staging data, and Logout clears session and returns to login screen. | | | |
| **UAT-ADM-02** | Logged in as `uat.admin`. | 1. Navigate to Class / Division / Subject management.<br>2. Create a new division (e.g., `Division C` in `UAT Standard 10`).<br>3. Verify it appears in the list and persists after page refresh. | Division is created and persisted in staging DB; original `data/nexus_school_db.json` remains untouched. | | | |
| **UAT-ADM-03** | Logged in as `uat.admin`. | 1. Navigate to Teacher & Student directory.<br>2. Inspect `uat.teacher.alpha`, `uat.teacher.beta`, and students.<br>3. Create a temporary UAT student linked to `uat.parent.one`. | Directory displays users without exposing password hashes/`rawPassword`; new student links cleanly to `uat.parent.one`. | | | |
| **UAT-ADM-04** | Logged in as `uat.admin`. | 1. Create a new exam for `UAT Standard 10` (`Division A`, `UAT Physics`) with 2 questions.<br>2. Publish the exam. | Exam is saved with `published` status and becomes visible to `uat.student.one` (not `uat.student.three`). | | | |
| **UAT-ADM-05** | Published exam exists with a submitted attempt from `uat.student.one`. | 1. Reschedule `uat.student.one`'s submission.<br>2. Cancel another published exam (`status: 'cancelled'`). | Rescheduled student can retake exam; cancelled exam disappears from active student exam list and emits cancellation notification. | | | |
| **UAT-ADM-06** | Exam lifecycle actions performed above. | 1. Open Superadmin Notifications & Results/Analytics views. | Superadmin sees exam lifecycle notifications and updated submission analytics cleanly. | | | |

---

## 2. Teacher Portal Workflows

| Test ID | Preconditions | Steps | Expected Result | Actual Result | Pass/Fail | Evidence |
|---|---|---|---|---|---|---|
| **UAT-TCH-01** | Staging server running. | 1. Select Faculty/Teacher portal.<br>2. Log in as `uat.teacher.alpha`. | Teacher dashboard loads with `UAT Standard 10` exams and question bank. | | | |
| **UAT-TCH-02** | Logged in as `uat.teacher.alpha` (assigned `uat-cls-10` only). | 1. Attempt to view or create an exam/question for `uat-cls-9` (`UAT Computer Science`). | Server rejects cross-class operation (`403`) and UI shows clear authorization error. | | | |
| **UAT-TCH-03** | Logged in as `uat.teacher.alpha`. | 1. Open Student Management.<br>2. View `uat.student.one` (`10-A`).<br>3. Verify `uat.student.three` (`9-A`) is not manageable by `uat.teacher.alpha`. | Only assigned-class students are manageable; cross-class student edit is blocked (`403`/`404`). | | | |
| **UAT-TCH-04** | Logged in as `uat.teacher.alpha`. | 1. Open Question Bank Manager.<br>2. Create a `numerical` question (`tolerance: 0.02`).<br>3. Click Edit (pencil) and update text, points, and answer. | Question is created and updated; changes persist across page refresh. | | | |
| **UAT-TCH-05** | Draft exam `UAT Draft Physics Exam (Unpublished)` exists. | 1. Locate draft exam in Teacher Dashboard.<br>2. Publish exam. | Exam status changes to `published` and `New Exam Published` notification is emitted to `uat-cls-10` / `uat-div-10a` recipients. | | | |
| **UAT-TCH-06** | `uat.student.one` has submitted `UAT Physics Mixed Assessment (10-A)`. | 1. Open Submission Management.<br>2. Locate `uat.student.one`'s submission. | Submission shows `Pending Eval` badge and objective auto-graded score (`15 / 20`). | | | |
| **UAT-TCH-07** | Inspecting `uat.student.one`'s `Pending Eval` submission. | 1. Enter manual mark (`4` out of `5`) for subjective question `uat-q4` and feedback.<br>2. Attempt entering out-of-bounds mark (`6`) first to verify validation, then save `4`. | Out-of-bounds mark is rejected (`400`); valid mark saves, updates total score to `19 / 20` (`95%`), and sets status to `Evaluated`. | | | |
| **UAT-TCH-08** | Subjective evaluation completed in `UAT-TCH-07`. | 1. Verify student/parent portals reflect finalized score and `Results Available` notification. | Evaluated score, percentage, and `Results Available` notification appear for `uat.student.one` and `uat.parent.one`. | | | |

---

## 3. Student Portal Workflows

| Test ID | Preconditions | Steps | Expected Result | Actual Result | Pass/Fail | Evidence |
|---|---|---|---|---|---|---|
| **UAT-STU-01** | Staging server running. | 1. Select Student portal.<br>2. Log in as `uat.student.one` (`uat-cls-10` / `uat-div-10a`). | Student dashboard loads cleanly with `UAT Standard 10 - Division A` context. | | | |
| **UAT-STU-02** | Logged in as `uat.student.one`. | 1. Inspect Examinations list. | Sees `UAT Physics Mixed Assessment (10-A)` and `UAT Combined Class 10 Quiz (All Divisions)`. Does NOT see `UAT Class 9 Computer Science Quiz` or `UAT Draft Physics Exam`. | | | |
| **UAT-STU-03** | Log in as `uat.student.two` (`uat-cls-10` / `uat-div-10b`). | 1. Inspect Examinations list. | Sees `UAT Combined Class 10 Quiz (All Divisions)` but does NOT see `UAT Physics Mixed Assessment (10-A)`. | | | |
| **UAT-STU-04** | Logged in as `uat.student.one`. | 1. Start `UAT Physics Mixed Assessment (10-A)`.<br>2. Observe countdown timer.<br>3. Refresh browser tab and reopen exam. | Countdown timer is server-authoritative and continues from remaining server time rather than resetting. | | | |
| **UAT-STU-05** | Inside active exam `UAT Physics Mixed Assessment (10-A)`. | 1. Answer `single`, `multi`, `numerical`, and `subjective` questions.<br>2. Wait for autosave or click Next. | Answers autosave to server and restore after reload. | | | |
| **UAT-STU-06** | Inside active exam with answers entered. | 1. Click `Finish & Submit` and confirm.<br>2. Verify submit button is disabled during request. | Submission succeeds once (`201`), shows `Pending Manual Evaluation` notice, and blocks duplicate submission (`409`). | | | |
| **UAT-STU-07** | Submission evaluated by `uat.teacher.alpha`. | 1. Refresh Student Dashboard.<br>2. Open Exam Review modal. | Displays finalized score (`19 / 20`, `95%`), per-question breakdown, and teacher feedback. | | | |

---

## 4. Parent Portal Workflows

| Test ID | Preconditions | Steps | Expected Result | Actual Result | Pass/Fail | Evidence |
|---|---|---|---|---|---|---|
| **UAT-PAR-01** | Staging server running. | 1. Select Parent portal.<br>2. Log in as `uat.parent.one`. | Parent dashboard loads cleanly. | | | |
| **UAT-PAR-02** | Logged in as `uat.parent.one`. | 1. Inspect linked children selector. | Shows both `UAT Student One` (`10-A`) and `UAT Student Two` (`10-B`); does NOT show `UAT Student Three` (`9-A`). | | | |
| **UAT-PAR-03** | `uat.student.one` and `uat.student.two` have both submitted `UAT Combined Class 10 Quiz`. | 1. View `UAT Student One`'s results.<br>2. Switch child selector to `UAT Student Two`. | Review modal/state resets on child switch and loads `UAT Student Two`'s own submission (`?studentId=`). | | | |
| **UAT-PAR-04** | Logged in as `uat.parent.one`. | 1. Open Test Records & Marks and click Review on a submitted exam. | Shows selected child's exact answers, marks, and evaluation status. | | | |
| **UAT-PAR-05** | Logged in as `uat.parent.one`. | 1. Open Notification Center.<br>2. Mark one notification as read. | Sees exam notifications for `uat.student.one` and `uat.student.two`; read state updates for `uat.parent.one` without affecting `uat.student.one`. | | | |
| **UAT-PAR-06** | Logged in as `uat.parent.two` (linked only to `uat.student.three`). | 1. Open Notification Center and Ward Overview.<br>2. Attempt API call `/api/parent/children/uat-usr-student-one/details` or `/api/exams/uat-exam-10a-mixed/review?studentId=uat-usr-student-one`. | Blocked with `403`; zero Class 10 student data or notifications visible to `uat.parent.two`. | | | |

---

## 5. Cross-Portal & Security Checks

| Test ID | Preconditions | Steps | Expected Result | Actual Result | Pass/Fail | Evidence |
|---|---|---|---|---|---|---|
| **UAT-XPL-01** | Unauthenticated browser/API client, or student token calling teacher/admin endpoints. | 1. Call `/api/admin/users` without token.<br>2. Call `/api/teacher/exams` with student token. | Unauthenticated returns `401`; wrong-role returns `403`. | | | |
| **UAT-XPL-02** | Active logged-in session. | 1. Clear/expire JWT token in browser storage and trigger a dashboard refresh or API action. | Session expires cleanly (`401`), redirects/prompts login, and displays no stale privileged data. | | | |
| **UAT-XPL-03** | Log in as `uat.student.one`, open Exam Review, then log out and log in as `uat.student.two` (or `uat.parent.two`). | 1. Inspect dashboard, active modals, and exam list after switching accounts. | Zero stale exams, modals, or notifications from the previous user remain visible. | | | |
| **UAT-XPL-04** | `uat.teacher.alpha` publishes a `div-10a`-only exam. | 1. Check notifications across `uat.student.one`, `uat.student.two`, `uat.parent.one`, `uat.parent.two`, `uat.teacher.beta`. | Only `uat.student.one`, `uat.parent.one`, `uat.teacher.alpha`, and `uat.admin` receive the notification. | | | |
| **UAT-XPL-05** | Perform exam submission, evaluation, and notification read in staging. | 1. Stop staging server and restart it against `staging/nexus_staging_db.json`.<br>2. Re-check submissions, marks, and notification read state. | All staging changes persist across restart; `data/nexus_school_db.json` SHA-256 remains unchanged. | | | |

---

## 6. Manual Browser Testing Procedure (No External Browser Framework Installed)

Because no Playwright/Puppeteer/Cypress dependency is installed in `package.json`:
1. Start staging via the commands in `docs/STAGING-RUNBOOK.md`.
2. Open `http://localhost:3100` in a clean browser profile (or Incognito/Private window per portal role to avoid shared `localStorage` tokens).
3. Use `staging/STAGING_CREDENTIALS.local.txt` to test each role (`uat.admin`, `uat.teacher.alpha`, `uat.teacher.beta`, `uat.student.one`, `uat.student.two`, `uat.parent.one`, `uat.parent.two`).
4. Record Actual Result, Pass/Fail, and screenshot/HTTP evidence in the tables above.
