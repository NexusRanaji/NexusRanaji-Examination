# Nexus Ranaji English School — Teacher Operating & Exam Evaluation Guide

**Scope:** Assigned Classes 4–10  

---

## 1. Login & Class Scope
- Log in via the **Teacher / Faculty** portal using your assigned username/email and password.
- Your dashboard, student roster, question bank, exams, study materials, and support tickets are scoped strictly to the **classes and subjects** assigned to you by the Superadmin.

---

## 2. Question Bank Management
1. Open **Question Bank** in the Teacher Dashboard.
2. Supported question types:
   - **`objective` (MCQ):** Options are stored as `{ id, text }` objects with `correctAnswer` matching the winning option `id` (e.g., `"a"`, `"b"`).
   - **`subjective`:** Open-ended written response graded manually by the teacher.
3. You may also upload questions in bulk via **Bulk Question Upload** or generate draft curriculum questions with the AI Quiz Generator (when configured) and review before saving.

---

## 3. Creating, Publishing & Unpublishing Exams
1. Open **Create Exam (Exam Builder)**, select your assigned **Class**, **Division** (optional), **Subject**, **Duration (minutes)**, **Start/End Time**, and **Total Marks**.
2. Add questions from the Question Bank or inline.
3. Save as **Draft** (hidden from students) or **Publish** so students in the target class/division can see and attempt it during the active window.
4. Only Draft exams or exams without active/submitted conflicts should be edited; unpublish/re-open only per school exam policy.

---

## 4. Study Materials
- Open **Study Materials** to upload notes/files for your assigned classes.
- Uploaded files are stored on the persistent `/app/uploads` volume and become downloadable by students in the target class.
- Teachers may only delete study materials they uploaded themselves.

---

## 5. Grading, Manual Evaluation & Publishing Results
1. Open **Submissions / Evaluation** for a published exam.
2. **Objective questions** are auto-graded upon student submission.
3. For **subjective questions**, enter manual marks (within question max marks) and teacher feedback/remarks, then save the evaluation.
4. Refresh the page to confirm the updated marks, remarks, and `Evaluated` status persist in PostgreSQL.
5. Toggle **Publish Results** (`resultPublished: true`) when ready for students and their linked parents to view scores and remarks.

---

## 6. Parent Support Tickets
- Parents of students in your assigned classes can send academic support tickets directly to you.
- Reply to tickets and update their status (`Open` → `In Progress` → `Resolved`) from the **Support Tickets** panel.
