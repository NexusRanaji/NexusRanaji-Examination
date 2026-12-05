# Nexus Ranaji Examination System — Phase 3B Browser UAT Results

**Execution Date:** 2026-12-04  
**Environment:** Isolated Local Staging (`http://localhost:3100`, `NODE_ENV=production`, `DB_FILE=staging/nexus_staging_db.json`, `DATABASE_URL=` empty)  
**Accounts Used:** Synthetic UAT accounts from gitignored `staging/STAGING_CREDENTIALS.local.txt` (no real student data, no real passwords, no secrets exposed)

---

## Summary Counts

| Status | Count |
|---|---:|
| **PASS** | 29 |
| **FAIL** | 2 |
| **BLOCKED** | 2 |
| **NOT TESTED** | 0 |
| **Total Cases** | **33** |

> Note: Initial Student UAT was blocked by a staging seed-data defect in `scripts/seed-staging.ts` (`academicConfig` lacked `standingTiers`, `testBadges`, and `overallBadges`, causing `HTTP 500` on `/api/student/exams` and `/api/student/profile`). After fixing `scripts/seed-staging.ts` and re-seeding `staging/nexus_staging_db.json` (with zero changes to application code), Student UAT was re-executed end-to-end and is reflected below.

---

## 1. Superadmin Portal (`uat.admin`)

| Test ID | Portal | Preconditions | Test Steps | Expected Result | Actual Result | Status | Evidence Screenshot | Related API Result | Issue Severity | Notes |
|---|---|---|---|---|---|---|---|---|---|---|
| **UAT-ADM-01** | Superadmin | Staging server running on `http://localhost:3100`. | 1. Open `http://localhost:3100`.<br>2. Select Admin role, log in as `uat.admin`.<br>3. Click Logout. | Login succeeds, `#/admin` loads cleanly, and Logout returns to login screen. | Login succeeded, `#/admin` loaded (`Total Students: 3`, `Appointed Teachers: 2`, `Active Exams: 3`, `Cheating Flags: 0`), Logout returned cleanly to `http://localhost:3100/`. | **PASS** | `browser_sandbox/.../step_2_shot_1.png`, `step_4_shot_1.png`, `step_22_shot_1.png` (latest host-verified: `final_step_22.png`) | `POST /api/auth/login` -> `200`; 0 failed requests | — | 0 console errors |
| **UAT-ADM-02** | Superadmin | Logged in as `uat.admin`. | 1. Open `Classes & Divisions` (`#/admin/academic`).<br>2. Inspect classes, divisions, subjects, and faculty allocations. | Displays `UAT Standard 10` (Div A & B), `UAT Standard 9` (Div A), and 3 synthetic subjects. | All classes, divisions, 3 curriculum subjects (`UAT Physics`, `UAT Mathematics`, `UAT Computer Science`), and 4 faculty teaching allocations displayed accurately. | **PASS** | `step_8_shot_1.png` | `200 OK` | — | Non-destructive read verification |
| **UAT-ADM-03** | Superadmin | Logged in as `uat.admin`. | 1. Open `User Directory` (`#/admin/users`).<br>2. Inspect teacher, student, and parent listings. | Displays 8 synthetic accounts without exposing passwords or hashes. | Master Directory displayed all 8 accounts (`uat.teacher.alpha`, `uat.teacher.beta`, 3 students, 2 parents, `uat.admin`) with Password column showing `Protected (Hashed)`. | **PASS** | — | `200 OK` | — | Passwords/hashes never exposed |
| **UAT-ADM-04** | Superadmin | Logged in as `uat.admin`. | 1. Attempt to locate Exam Builder / Exams management in `#/admin` sidebar, Overview cards, and `#/admin/exams`. | Superadmin can create and publish an exam via UI. | No Exam Builder or Exams tab exists in Superadmin portal UI; navigating to `#/admin/exams` rendered an empty panel; clicking "Go to Examination" in Notifications stayed on `#/admin/notices`. | **BLOCKED** | — | No exam API called by UI | **Medium** | **Defect UAT-DEF-01**: Missing Exam Management UI in `AdminDashboard.tsx` (backend `/api/teacher/exams` allows `superadmin`, but UI lacks route/menu). |
| **UAT-ADM-05** | Superadmin | Depends on `UAT-ADM-04`. | 1. Update schedule and cancel an exam via Superadmin UI. | Superadmin can update schedule and cancel exam via UI. | Blocked because Superadmin portal has no Exam Management UI. | **BLOCKED** | — | N/A | **Medium** | Blocked by `UAT-DEF-01` |
| **UAT-ADM-06** | Superadmin | Logged in as `uat.admin`. | 1. Open `School Analytics` (`#/admin/stats`), `Security & Audits` (`#/admin/audits`), `Notice Board Admin` (`#/admin/notices`), and Notifications popover. | Analytics, audit queues, notices, and notifications load cleanly. | All views and Notifications tabs (`All (2)`, `Results`, `Deadlines`, `Notices`) loaded cleanly. | **PASS** | `step_14_shot_1.png` | `200 OK`, 0 failed requests | — | — |

---

## 2. Teacher Portal (`uat.teacher.alpha`, `uat.teacher.beta`)

| Test ID | Portal | Preconditions | Test Steps | Expected Result | Actual Result | Status | Evidence Screenshot | Related API Result | Issue Severity | Notes |
|---|---|---|---|---|---|---|---|---|---|---|
| **UAT-TCH-01** | Teacher | Staging server running. | 1. Select Faculty role, log in as `uat.teacher.alpha`.<br>2. Inspect dashboard and logout. | Teacher dashboard (`#/teacher`) loads cleanly; logout returns to login. | Loaded cleanly (`Welcome, UAT Teacher Alpha`, Created Exams: 3, Question Repository: 2); logout returned to `http://localhost:3100/`. | **PASS** | `step_4_shot_1_teacher_alpha_dashboard.png` | `200 OK`, 0 console errors | — | — |
| **UAT-TCH-02** | Teacher | Logged in as `uat.teacher.alpha` (`uat-cls-10`). | 1. Open Students (`#/teacher/students`).<br>2. Verify class & student scope. | Only `UAT Standard 10` and its 2 students (`10-A`, `10-B`) visible; Class 9 student hidden. | Listed `UAT Standard 10` with `uat.student.one` and `uat.student.two`; `uat.student.three` (`9-A`) was not visible. | **PASS** | — | `200 OK` | — | — |
| **UAT-TCH-03** | Teacher | Logged in as `uat.teacher.alpha`. | 1. Open Question Bank Manager.<br>2. Verify all 7 question types.<br>3. Create a `numerical` question (`42`, tol `0.01`, 5 pts) and edit it to 10 pts. | All 7 types selectable; create and pencil Edit persist. | All 7 types (`single`, `true_false`, `multi`, `short`, `numerical`, `fill_blank`, `subjective`) present; created numerical question and edited marks from 5 to 10 (`Numerical / Integer · 10 Marks`). | **PASS** | — | `POST` `201`, `PUT` `200` | — | — |
| **UAT-TCH-04** | Teacher | Logged in as `uat.teacher.alpha`. | 1. Open Exam Builder.<br>2. Create & publish `"UAT Alpha Browser Quiz"` (`10-A`, single + subjective, 10 marks). | Exam created and published; visible in Alpha's exam list. | Exam created & published cleanly (`POST /api/teacher/exams` -> `201`) and visible in Alpha's Exams list; Class 9 exam not visible. | **PASS** | `step_22_shot_1_teacher_exams_management.png`, `step_22_shot_2_teacher_exam_builder_modal.png`, `step_41_shot_1_exam_builder_filled.png` | `POST /api/teacher/exams` -> `201` | **Low** (UI usability) | **Note UAT-DEF-04**: Clearing an existing MCQ option text to empty string during edit removes the option row; overwriting via select-all works. |
| **UAT-TCH-05** | Teacher | Logged in as `uat.teacher.alpha` (`10`) and `uat.teacher.beta` (`9`). | 1. Alpha attempts `POST /api/teacher/exams` for `uat-cls-9`.<br>2. Beta checks Exams list and attempts `POST /api/teacher/exams` for `uat-cls-10`. | Both cross-class creations return `403`; Beta sees only Class 9 exam. | Alpha received `403 Forbidden` with inline error banner; Beta saw only `UAT Class 9 Computer Science Quiz` and received `403 Forbidden` for `uat-cls-10`. | **PASS** | `step_55.png` | `POST /api/teacher/exams` -> `403` (both) | — | — |
| **UAT-TCH-06** | Teacher | Logged in as `uat.teacher.alpha`. | 1. Open Notifications popover. | Exam notifications visible. | Popover displayed portal and schedule notifications cleanly. | **PASS** | `step_43.png` | `GET /api/notifications` -> `200` | — | — |
| **UAT-TCH-07** | Teacher | `uat.student.one` submitted `UAT Physics Mixed Assessment (10-A)`. | 1. Open `#/teacher/submissions`.<br>2. Verify `Pending Eval` (`15 / 20`, `75%`) and both Class 10 Quiz submissions (`10/10` and `0/10`).<br>3. Test out-of-bounds mark (`6/5`), then save `4/5` + feedback. | Out-of-bounds blocked; valid evaluation updates score to `19 / 20 (95%)` `Evaluated` and emits results. | Out-of-bounds `6` blocked by `min=0 max=5` UI constraint; saving `4` + feedback returned `PATCH` `200 OK`, updating score to `19 / 20 (95% Passed, +95 pts)` and status `Evaluated`. | **PASS** | `step_20_shot_1.png`, `step_20_shot_2.png` (latest host-verified: `final_step_22.png`) | `PATCH /api/teacher/submissions/:id/evaluate` -> `200` | — | — |
| **UAT-TCH-08** | Teacher | `uat.student.two` submitted `UAT Combined Class 10 Quiz`. | 1. Trigger `POST /api/teacher/reschedule` as `uat.teacher.alpha` for `uat.student.two` on `uat-exam-10-all`. | Reschedule succeeds (`200 OK`). | `POST /api/teacher/reschedule` returned HTTP `200 OK`. | **PASS** | — | `POST /api/teacher/reschedule` -> `200` | — | Verified via staging API check after Parent UAT |

---

## 3. Student Portal (`uat.student.one`, `uat.student.two`, `uat.student.three`)

| Test ID | Portal | Preconditions | Test Steps | Expected Result | Actual Result | Status | Evidence Screenshot | Related API Result | Issue Severity | Notes |
|---|---|---|---|---|---|---|---|---|---|---|
| **UAT-STU-01** | Student | Staging server running (re-seeded with full `academicConfig`). | 1. Log in as `uat.student.one` (`10-A`).<br>2. Inspect dashboard, profile, and logout. | Dashboard & profile load with `0` HTTP errors. | Dashboard loaded cleanly (`UAT Student One`, `Standard 10 · Division A`, `Live Tests: 2`); logout returned to `/`. | **PASS** | `step_6_shot_1.png` | `200 OK` | **Low** (CSP log) | **Defect UAT-DEF-03**: Recurring CSP console warning for `blob:` worker (`worker-src` not set). |
| **UAT-STU-02** | Student | Logged in as `uat.student.one` (`10-A`). | 1. Inspect Examinations list. | Sees `10-A` and `All Divisions` published exams; Class 9 & Draft hidden. | Saw `UAT Physics Mixed Assessment (10-A)` and `UAT Combined Class 10 Quiz (All Divisions)` (plus Alpha's quiz); Class 9 & Draft hidden. | **PASS** | — | `GET /api/student/exams` -> `200` | — | — |
| **UAT-STU-03** | Student | Logged in as `uat.student.two` (`10-B`) and `uat.student.three` (`9-A`). | 1. Inspect dashboard & Examinations list for Student Two and Student Three. | Student Two sees only `All Divisions` quiz (not `10-A`); Student Three sees only Class 9 quiz; profile headers show correct class/division. | Exam filtering worked accurately (`10-B` excluded `10-A`; `9-A` saw only Class 9). **However**, profile header card rendered fallback `Standard 10 · Division A` for both `10-B` and `9-A` students. | **FAIL** | `step_45.png`, `step_47.png`, `step_55.png` | `GET /api/student/exams` -> `200` | **Medium** | **Defect UAT-DEF-02**: Student dashboard profile header displays hardcoded/fallback `Standard 10 · Division A` instead of `student.className` / `student.divisionName` for non-10A students. |
| **UAT-STU-04** | Student | Logged in as `uat.student.one`. | 1. Start `UAT Physics Mixed Assessment (10-A)`.<br>2. Verify briefing modal, live timer, answer `single`/`multi`/`numerical`/`subjective`, wait for autosave, reload page, and reopen exam. | Instructions & timer display; answers and timer persist across reload. | Briefing modal appeared; timer (`30:00`) counted down; autosave (`PUT .../attempt/answers` `200`) saved all 4 answers; after reload timer continued (`29:24` -> `29:12`) and all 4 answers persisted. | **PASS** | `step_12_shot_1.png` | `GET /take` `200`, `PUT /attempt/answers` `200` | — | — |
| **UAT-STU-05** | Student | Active `UAT Physics Mixed Assessment (10-A)` attempt. | 1. Click `Finish & Submit` -> `Confirm Submission`. | Confirmation screen shows `Pending Manual Evaluation` and objective score `15 / 20`. | Confirmation displayed `Pending Manual Evaluation` and `15 / 20 (75%, +150 pts)`. | **PASS** | `step_26_shot_1.png` | `POST /submit` `201` | — | — |
| **UAT-STU-06** | Student | Logged in as `uat.student.one` and `uat.student.two`. | 1. Student One submits `UAT Combined Class 10 Quiz` (`True`, `Joule`).<br>2. Student Two submits `UAT Combined Class 10 Quiz` (`False`, `Watt`). | Student One gets `10 / 10 (100%)`; Student Two gets `0 / 10 (0%)`. | Student One: `10 / 10 (100%, +100 pts)`; Student Two: `0 / 10 (0%, +0 pts)`. | **PASS** | `step_34.png`, `step_51.png` | `POST /submit` `201` | — | — |
| **UAT-STU-07** | Student | Logged in as `uat.student.one`. | 1. Open Notifications popover. | Submission & result notifications visible. | Displayed 3 notifications (`Results Available`, `Exam Submitted` for both exams). | **PASS** | `step_39.png` | `GET /api/notifications` `200` | — | — |
| **UAT-STU-08** | Student | Logged in as `uat.student.three` (`9-A`). | 1. Verify direct API `GET /api/exams/uat-exam-10a-mixed/take` with Student Three's token returns `403`. | `403 Forbidden`. | Verified via direct HTTP check against staging: `GET /api/exams/uat-exam-10a-mixed/take` returned `403`. | **PASS** | — | `403 Forbidden` | — | Browser sandbox lacks `page.evaluate()`, verified via Node `fetch` |

---

## 4. Parent Portal (`uat.parent.one`, `uat.parent.two`)

| Test ID | Portal | Preconditions | Test Steps | Expected Result | Actual Result | Status | Evidence Screenshot | Related API Result | Issue Severity | Notes |
|---|---|---|---|---|---|---|---|---|---|---|
| **UAT-PAR-01** | Parent | Staging server running. | 1. Log in as `uat.parent.one`.<br>2. Verify dashboard, refresh page, and log out. | Dashboard loads cleanly, refreshes cleanly, and logs out to `/`. | Loaded cleanly (`Welcome, UAT Parent One`), reloaded cleanly with 0 errors, and signed out cleanly. | **PASS** | — | `200 OK`, 0 console/network errors | — | — |
| **UAT-PAR-02** | Parent | Logged in as `uat.parent.one`. | 1. Inspect linked children selector. | Shows `UAT Student One` (`10-A`) and `UAT Student Two` (`10-B`); hides `UAT Student Three` (`9-A`). | Listed exactly `Enrolled Children (2)`: `UAT Student One` and `UAT Student Two`. | **PASS** | `step_8_shot_1.png` | `GET /api/parent/children` `200` | — | — |
| **UAT-PAR-03** | Parent | `uat.parent.one` viewing `UAT Student One`. | 1. Open `Test Records` (`#/parent/submissions`) and verify `19/20 (95%)` & `10/10 (100%)`.<br>2. Open Exam Review modal. | Shows finalized `19/20` and `10/10`; Review modal enforces answer-key seal while exam window is open. | Displayed `19 / 20 (95%)` and `10 / 10 (100%)`; Review modal showed `Score Recorded: 19 / 20`, `Bonus Awarded: +95 pts`, and `Answer Key Sealed` until `8:00 PM`. | **PASS** | `step_12_shot_1.png` | `GET /api/exams/:id/review?studentId=...` `200` | — | Sealed answer key during active window is intended Phase 2B security behavior |
| **UAT-PAR-04** | Parent | `uat.parent.one` switching ward. | 1. Switch child selector to `UAT Student Two`.<br>2. Open Exam Review modal for `UAT Combined Class 10 Quiz`. | Clears Student One data; displays only Student Two's `0 / 10 (0%)` record. | Switched cleanly to `1` record (`0 / 10 (0%)`, `UAT Physics Mixed Assessment` absent); Review modal showed `0 / 10`. | **PASS** | `step_18_shot_1.png` | `200 OK` | — | Zero stale data on child switch |
| **UAT-PAR-05** | Parent | Logged in as `uat.parent.one`. | 1. Open Notifications popover. | Linked children's exam & result alerts visible. | Showed 6 unread notifications for linked Class 10 children (`Results Available` & `Exam Submitted`). | **PASS** | `step_20_shot_1.png` | `GET /api/notifications` `200` | — | — |
| **UAT-PAR-06** | Parent | Logged in as `uat.parent.two` (`9-A`). | 1. Verify linked children and notifications.<br>2. Verify API isolation against `uat-usr-student-one`. | Sees only `UAT Student Three` (`9-A`), zero Class 10 notifications, and `403` on Student One endpoints. | Saw only `UAT Student Three`, 0 Class 10 notifications; `GET /api/parent/children/uat-usr-student-one/details` and `GET /api/exams/uat-exam-10a-mixed/review?studentId=uat-usr-student-one` both returned `403`. | **PASS** | `step_28_shot_1.png`, `step_30_shot_1.png` (latest host-verified: `final_step_32.png`) | `403 Forbidden` on cross-child APIs | — | — |

---

## 5. Cross-Portal & Security Checks

| Test ID | Portal | Preconditions | Test Steps | Expected Result | Actual Result | Status | Evidence Screenshot | Related API Result | Issue Severity | Notes |
|---|---|---|---|---|---|---|---|---|---|---|
| **UAT-XPL-01** | Cross-Portal | Staging server running. | 1. Call `GET /api/admin/credentials` without token.<br>2. Call `GET /api/student/exams` with invalid JWT. | Both return `401 Unauthorized`. | Both returned `401`. | **PASS** | — | `401`, `401` | — | — |
| **UAT-XPL-02** | Cross-Portal | `uat.student.one` already submitted `uat-exam-10a-mixed`. | 1. Attempt duplicate `POST /api/exams/uat-exam-10a-mixed/submit` without reschedule. | Rejected with `409 Conflict`. | Returned `409 Conflict`. | **PASS** | — | `409` | — | — |
| **UAT-XPL-03** | Cross-Portal | All 4 portals tested sequentially in same browser origin. | 1. Log in/out across Admin, Teacher, Student, Parent roles. | Logout clears session; no stale cross-account UI state remains. | Every logout returned cleanly to `http://localhost:3100/`; subsequent role logins loaded only that role's data. | **PASS** | — | `200 OK` | — | — |
| **UAT-XPL-04** | Cross-Portal | `uat.student.one`'s submission graded (`19/20`, `95%`). | 1. Compare scores across Teacher Submissions, Student Result/Notifications, and Parent Test Records. | All three portals display `19 / 20` (`95%`) consistently. | Teacher, Student, and Parent portals all reflected `19 / 20` (`95%`, `+95 pts`) and `10 / 10` (`100%`) consistently. | **PASS** | — | `200 OK` | — | — |
| **UAT-XPL-05** | Cross-Portal | Student UAT profile header check (re-tracked alongside `UAT-STU-03`). | 1. Verify profile card class/division text for `10-B` and `9-A` students. | Displays `Division B` and `Standard 9 · Division A`. | Displayed fallback `Standard 10 · Division A` in header card (same root cause as `UAT-DEF-02`). | **FAIL** | `step_45.png`, `step_55.png` | `200 OK` | **Medium** | Duplicate of `UAT-DEF-02` |

---

## Defect Summary

1. **UAT-DEF-01 (Medium — Missing Feature UI):** `AdminDashboard.tsx` has no Exam Management / Exam Builder tab or `#/admin/exams` route, blocking Superadmin exam creation/publication/cancellation in the UI despite backend support.
2. **UAT-DEF-02 (Medium — UI Display Bug):** Student Dashboard profile header card displays `Standard 10 · Division A` fallback for Class 10 Division B (`uat.student.two`) and Class 9 Division A (`uat.student.three`), even though backend exam filtering enforces `10-B` and `9-A` accurately.
3. **UAT-DEF-03 (Low — CSP Console Warning):** `Creating a worker from 'blob:...' violates Content Security Policy directive: "script-src 'self' 'unsafe-inline' 'unsafe-eval'"` (`worker-src` not explicitly set) logged on Student dashboard/exam view.
4. **UAT-DEF-04 (Low — UI Usability):** In `ExamBuilderModal.tsx`, clearing an existing MCQ option input to an empty string deletes that option row immediately instead of allowing empty-during-edit before validation.

---

## Phase 3C Remediation Verification (2026-12-04)

All 4 Phase 3B UAT defects were remediated and re-verified on isolated local staging (`http://localhost:3100`, `NODE_ENV=production`, `DB_FILE=staging/nexus_staging_db.json`, `DATABASE_URL=` empty):

| Defect ID | Original Status | Remediation & Browser Verification Result | Phase 3C Status | Evidence |
|---|---|---|---|---|
| **UAT-DEF-01** (`UAT-ADM-04`, `UAT-ADM-05`) | BLOCKED | Added **Exams & Scheduling** (`#/admin/exams`) to `Sidebar.tsx`, `App.tsx`, and `AdminDashboard.tsx` reusing `ExamBuilderModal` and existing `superadmin`-authorized endpoints. Verified in browser as `uat.admin`: listed all 4 staging exams, created draft `"UAT Admin 3C Exam"`, published (`published`), and cancelled (`cancelled`). | **PASS (Resolved)** | `step_8_shot_1.png` (`8fdcbf55-...`) |
| **UAT-DEF-02** (`UAT-STU-03`, `UAT-XPL-05`) | FAIL | Resolved authoritative `className` and `divisionName` in `/api/student/profile` (`server.ts`) and updated `StudentDashboard.tsx` to render `studentProfile?.student?.className` / `divisionName`. Verified in browser: `uat.student.one` -> `UAT Standard 10 · Division A`, `uat.student.two` -> `UAT Standard 10 · Division B`, `uat.student.three` -> `UAT Standard 9 · Division A`. | **PASS (Resolved)** | `step_22_shot_1.png`, `step_24_shot_1.png` (`8fdcbf55-...`) |
| **UAT-DEF-03** (`UAT-STU-01` CSP log) | PASS (Low warning) | Added narrow `worker-src 'self' blob:;` to `Content-Security-Policy` in `server.ts`. Verified `0` console errors across Student, Admin, and Teacher sessions (`blob:` worker CSP error resolved). | **PASS (Resolved)** | `final_step_41.png` (`8fdcbf55-...`) |
| **UAT-DEF-04** (`UAT-TCH-04` usability) | PASS (Low note) | Updated `ExamBuilderModal.tsx` to preserve empty-text options during editing and validate non-empty options on save. Verified in browser as `uat.teacher.alpha`: cleared option row remained visible, save blocked with `"Question #1 contains an empty option..."` (0 network requests), and typing replacement `"Replaced Option A"` succeeded. | **PASS (Resolved)** | `step_30_shot_1.png` (`8fdcbf55-...`) |
