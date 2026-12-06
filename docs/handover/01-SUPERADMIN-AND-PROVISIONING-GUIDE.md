# Nexus Ranaji English School — Superadmin & Account Provisioning Guide

**Application:** Nexus Ranaji Examination System  
**Classes Covered:** Classes 4–10 (200+ student capacity; no 60-account cap)  

---

## 1. Superadmin Portal Login & Security
- Open the portal URL and select the **Superadmin** login option.
- Enter your Superadmin username/email and password.
- On first login with a temporary password (`mustChangePassword: true`), change your password immediately (minimum 8 characters).
- Never share Superadmin credentials; at least one Superadmin account must remain active in the system.

---

## 2. Academic Setup (Classes 4–10, Divisions, Subjects, Teacher Assignments)
1. Navigate to **Academic Structure / Classes** in the Superadmin Dashboard.
2. Ensure **Classes 4–10** exist with their corresponding **Divisions** (e.g., `Division A`, `Division B`) and **Subjects**.
3. Assign each **Teacher** to their authorized **Class + Subject** (and optional Division) via **Teacher Assignments**. Teachers only see students, exams, question bank items, and tickets for their assigned classes.

---

## 3. Single & Bulk Account Provisioning
### Single Account Creation
- Use **Create Credential** in the Superadmin Dashboard:
  - **Students:** Require Full Name, Class, Division, and Roll Number.
  - **Teachers / Superadmins:** Require Full Name and Employee ID (auto-generated if omitted in bulk).
  - **Parents:** Require Full Name and can be linked to one or more Student accounts (`childrenIds`).

### Bulk Credential Upload (CSV / XLSX)
1. Open **Bulk Credential Upload** in the Superadmin Dashboard and download the blank CSV/XLSX template.
2. Fill in rows with supported columns:
   - `Full Name` (required)
   - `Role` (`student`, `teacher`, `parent`, or `superadmin`)
   - `Username` (auto-generated if blank; duplicates are skipped)
   - `Email` (optional; duplicates are skipped)
   - `Password` (optional; if blank, a secure temporary password is generated; custom passwords must be ≥ 8 characters)
   - `Roll Number` (required for `student`)
   - `Employee ID` (optional for `teacher`/`superadmin`; auto-generated if blank)
   - `Class Name` & `Division Name` (required for `student`, e.g., `Class 4` .. `Class 10`, `Division A`)
   - `Phone Number` (optional)
   - `Linked Student Username` / `Linked Student Roll No` (optional for `parent`; comma-separated for multiple children)
3. Upload the file, review valid vs. mismatched rows (download the mismatched error sheet if needed), and click **Submit**.
4. Export the generated credentials sheet (`nexus_generated_credentials_distribution.xlsx`) and distribute credentials securely to participants.

### CLI Roster Validation (Pre-Import Dry-Run)
- Before importing a JSON roster, validate uniqueness, Classes 4–10 coverage, and parent-student links locally:
  ```bash
  node --import tsx scripts/phase5-uat-workflow.ts --roster <roster.json>
  ```

---

## 4. Notices, Support Tickets & Audit Views
- **Notices:** Publish school-wide or class-targeted notices from **Notice Board Admin**.
- **Support Tickets:** View and oversee parent-to-teacher inquiries across Open / In Progress / Resolved states.
- **Audit Queues:** Review **Login Audits** (success/failed attempts), **Cheating/Proctoring Audits**, and **Deleted Credential Audits**.
- **Operational Metrics:** Superadmin can query `GET /api/admin/ops/metrics` for live request counts, 5xx errors, latency, PostgreSQL pool stats, submission counters, upload storage usage, and backup status.
