# PHASE 4 — STAGE 4: STAGING INFRASTRUCTURE REPORT

**Repository:** `https://github.com/NexusRanaji/NexusRanaji-Examination`  
**Local Repository:** `C:\Users\malpa\Projects\nexus-github-release` (`main`, `b434a2304d366c9a069599e8d59a6877111bd218`)  
**Status:** **PROVISIONED & STAGED (UNDEPLOYED — AWAITING USER SECRETS & GITHUB PUSH)**

---

## 1. Railway Project & Service Configuration

- **Workspace:** `nexusranaji's Projects` (`nexusranaji@gmail.com`)
- **Project:** `nexus-ranaji-staging` (`https://railway.com/project/327ef1f1-9c09-476e-b1a2-cf56e6d75e93?environmentId=4a82326d-1b99-412f-8a16-f390d6ed4f52`)
- **Application Service:** `NexusRanaji-Examination`
  - **Source:** GitHub Repo `NexusRanaji/NexusRanaji-Examination` (branch `main`)
  - **Service State:** Settings and variables staged (`Apply 14 changes` pending; **not deployed**)

---

## 2. Staging PostgreSQL Status

- **Service:** `Postgres` (dedicated Railway-managed PostgreSQL staging database)
- **Status:** **Online** (`postgres-volume` attached)
- **Private Networking:** `Postgres` exposes `DATABASE_URL` and `RAILWAY_PRIVATE_DOMAIN` in Railway's internal network. `NexusRanaji-Examination` references `${{Postgres.DATABASE_URL}}` (no separate `DATABASE_PRIVATE_URL` variable is exposed on this template).
- **Isolation:** Completely separate from `nexus_ranaji_dev`, `data/nexus_school_db.json`, Render, and any production database.

---

## 3. Persistent Volume Configuration

- **Volume Name:** `nexusranaji-examination-volume`
- **Service Attached:** `NexusRanaji-Examination`
- **Mount Path:** `/app/uploads`
- **Trial Compatibility:** Successfully created alongside `postgres-volume` within the Trial allowance (`0.5 GB` volume tier).

---

## 4. Build, Start & Health-Check Configuration

- **Build Command:** `npm ci && npm run build`
- **Start Command:** `node server.js`
- **Healthcheck Path:** `/readyz`

---

## 5. Environment-Variable Checklist (No Secret Values Included)

| Variable | Status on Staging Service | Value / Source |
|---|---|---|
| `NODE_ENV` | Staged | `production` |
| `STORAGE_MODE` | Staged | `postgres` |
| `PG_POOL_MAX` | Staged | `10` |
| `UPLOAD_DIR` | Staged | `/app/uploads` |
| `DATABASE_URL` | Staged | `${{Postgres.DATABASE_URL}}` |
| `PG_SSL` | Staged | `false` *(for Railway internal private network; set `true` if connecting over public proxy)* |
| `JWT_SECRET` | **Pending User Entry** | Must be entered personally by user (`>= 32` chars; generate via `openssl rand -hex 32`) |
| `GEMINI_API_KEY` | **Optional / Pending User Entry** | Enter personally if AI features are enabled on staging |
| `APP_URL` / `CLIENT_URL` | **Pending Domain Generation** | Set to the staging Railway `*.up.railway.app` URL once generated |

---

## 6. Migration Status

- **Current Status:** **Not executed yet** (staging `Postgres` is empty; no real school data or production backups imported).
- **Required Command (After code is pushed & deployed or via `railway run`):**
  ```bash
  node --import tsx scripts/migrate.ts
  ```

---

## 7. Trial Usage & Estimated Costs

- **Plan:** Railway **Trial** (`No payment method on file`; auto-stops deployments when `$5.00` credit is exhausted — no auto-billing).
- **Current Usage:** `$0.00` credits used (`$0.0001` project estimate, `30 days or $5.00 left`).
- **Trial Resource Limits:** `$5.00` credit, `1 GB` RAM, `2 vCPU`, `1 GB` disk.

---

## 8. Deployment Status

- **Status:** **Staged, Not Deployed** (`Deploy` was intentionally **not** clicked).
- No production project, custom domain, DNS change, or paid subscription was created.

---

## 9. Blockers & Pending Manual Actions

1. **Enter `JWT_SECRET` Personally:** Open `NexusRanaji-Examination` → **Variables** in Railway and add `JWT_SECRET` (generated locally with `openssl rand -hex 32`, minimum 32 characters).
2. **Push Approved Repository Changes to GitHub `main`:** Local Phase 1A–4 code (`railway.json`, `/readyz`, `UPLOAD_DIR`, `server/postgres/`, `migrations/`, `scripts/migrate.ts`) has not been committed or pushed to `NexusRanaji/NexusRanaji-Examination` yet due to Stage 4 preservation rules.
3. **Apply Staged Changes & Run Migrations:** After pushing to `main` and entering `JWT_SECRET`, click **Apply 14 changes / Deploy**, generate the staging Railway domain, set `APP_URL`/`CLIENT_URL`, and run `node --import tsx scripts/migrate.ts` against the empty staging PostgreSQL database.
