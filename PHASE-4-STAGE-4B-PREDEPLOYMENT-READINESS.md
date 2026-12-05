# PHASE 4 — STAGE 4B: PRE-DEPLOYMENT READINESS CHECK

**Repository:** `C:\Users\malpa\Projects\nexus-github-release`  
**Branch / Local HEAD:** `main` / `b434a2304d366c9a069599e8d59a6877111bd218`  
**Remote `origin/main`:** `b434a2304d366c9a069599e8d59a6877111bd218` (`https://github.com/NexusRanaji/NexusRanaji-Examination.git`)  
**Status:** **NOT READY TO DEPLOY YET (3 BLOCKERS IDENTIFIED)**

---

## 1. All 14 Pending Railway Changes (`nexus-ranaji-staging`)

From Railway's `"14 changes to apply"` modal (`NexusRanaji-Examination`: `6 Variables · 6 Settings` + `nexusranaji-examination-volume`):

1. **Create service `NexusRanaji-Examination`** (initial service resource creation).
2. **`Repo`** → `NexusRanaji/NexusRanaji-Examination` (links GitHub source).
3. **`Branch`** → `main` (tracks `main` branch).
4. **`Build Command`** → `npm ci && npm run build` (compiles Vite `dist/` + esbuild `server.js`).
5. **`Start Command`** → `node server.js` (runs bundled production server without startup `viteBuild()`).
6. **`Healthcheck Path`** → `/readyz` (readiness probe requiring initialized PostgreSQL).
7. **Create volume `nexusranaji-examination-volume`** (persistent disk resource).
8. **`Mount Path`** → `/app/uploads` (mounts persistent volume for uploaded images).
9. **`DATABASE_URL`** → `${{Postgres.DATABASE_URL}}` (references staging `Postgres` internal URL).
10. **`NODE_ENV`** → `production` (enables HSTS, production 500 error sanitization, strict `JWT_SECRET` check).
11. **`PG_POOL_MAX`** → `10` (bounds connection pool size).
12. **`PG_SSL`** → `false` (disables TLS for internal private network connection).
13. **`STORAGE_MODE`** → `postgres` (enforces PostgreSQL mode; fails fast if unreachable).
14. **`UPLOAD_DIR`** → `/app/uploads` (points Express upload storage to the mounted persistent volume).

---

## 2. Configured Environment Variables & References

All 6 staged variables are non-secret configuration values:
- `DATABASE_URL=${{Postgres.DATABASE_URL}}` → resolves to `Postgres` (`postgres.railway.internal:5432`).
- `NODE_ENV=production`
- `STORAGE_MODE=postgres`
- `PG_POOL_MAX=10`
- `PG_SSL=false`
- `UPLOAD_DIR=/app/uploads`

---

## 3. Missing Required & Optional Environment Variables

- **Required (BLOCKER):** `JWT_SECRET` — not set yet; must be entered personally by the user in Railway Variables (`>= 32` characters, e.g., `openssl rand -hex 32`).
- **Recommended (Post-Domain Generation):** `APP_URL` and `CLIENT_URL` — set to the generated `https://<staging-domain>.up.railway.app` URL so strict CORS allows browser requests from the staging origin.
- **Optional:** `GEMINI_API_KEY` — needed only if GyanMitra AI endpoints are tested on staging.

---

## 4. `JWT_SECRET` Requirement Verification

- Verified in [server.ts](file:///C:/Users/malpa/Projects/nexus-github-release/server.ts#L952-L955): when `NODE_ENV === 'production'`, if `JWT_SECRET` is missing or `< 32` characters after `.trim()`, the server logs `[FATAL]` and calls `process.exit(1)`.
- No secret value was generated or displayed.

---

## 5. Local Git Status vs. Remote `origin/main`

- **Local `HEAD` vs `origin/main`:** Both are at baseline commit `b434a2304d366c9a069599e8d59a6877111bd218`.
- **Local Uncommitted Changes:** All accepted Phase 1A–4 work is currently uncommitted in the local working tree (`server.ts`, `server.js`, `src/**`, `server/ops/`, `server/postgres/`, `server/storage/`, `migrations/`, `scripts/`, `railway.json`, `tests/**`, and `PHASE-*.md` / runbooks).
- **What MUST be committed & pushed before Railway can deploy:**
  - Application & build code: `server.ts`, `server.js` *(if tracked)*, `src/**`, `server/ops/**`, `server/postgres/**`, `server/storage/**`, `migrations/**`, `scripts/**`, `railway.json`, `tests/**`, and documentation/runbooks as desired.
- **What MUST NOT be committed:**
  - `data/nexus_school_db.json` (already in `.gitignore`), `.env*` (except `.env.example`), `uploads/`, `staging/`, `scratch/`, and **`backups/`** *(Note: `backups/` is not currently listed in `.gitignore` — do not stage `backups/*.dump`)*.

---

## 6. Migration Command & Target Verification

- **Command:** `node --import tsx scripts/migrate.ts`
- **Target:** Uses `process.env.DATABASE_URL`, which in `nexus-ranaji-staging` resolves to the empty staging `Postgres` service (`postgres.railway.internal:5432`).
- **Safety:** `scripts/migrate.ts` blocks `DROP`, `TRUNCATE`, and `DELETE` without `WHERE` unless `--allow-destructive` is passed, and records applied versions in `schema_migrations`. No real school data or production database is targeted.

---

## 7. `PG_SSL=false` Assessment

- **Verified:** On `Postgres` → **Settings → Networking**, **Public access** is disabled (`DATABASE_PUBLIC_URL` does not exist), and `RAILWAY_PRIVATE_DOMAIN` / `PGHOST` is `postgres.railway.internal:5432`.
- **Compatibility:**
  - `server/postgres/config.ts` (`79-85`) honors `PG_SSL=false` explicitly, disabling TLS over Railway's private internal network (`postgres.railway.internal`).
  - `scripts/migrate.ts` (`20-22`) only enables SSL if `DATABASE_URL` contains `sslmode=require` or `supabase.co`, so it also connects cleanly over Railway's private network.
  - *Note:* `Postgres` runs `postgres-ssl:18`, so if `PG_SSL=false` works over private networking it is appropriate for internal Railway traffic; if public proxy access (`DATABASE_PUBLIC_URL`) were ever enabled for external CLI migrations, `PG_SSL=true` would be required for external connections.

---

## 8. Render & Production Isolation Confirmation

- No changes were made to Render, production databases, `data/nexus_school_db.json` (SHA-256 `D1A9F51A650CA67695CE525EBAB9416AE6870207BB5CA40F9735B32ED870A2B9`), GoDaddy/Cloudflare DNS, or Railway billing (`Trial`, `$5.00` credit, no payment method on file).

---

## 9. Summary of Blockers Before Staging Deployment

1. **GitHub `main` is behind local working tree:** `origin/main` is still at `b434a2304d366c9a069599e8d59a6877111bd218` and does not yet contain `railway.json`, `/readyz`, `UPLOAD_DIR`, `server/postgres/`, or `migrations/`.
2. **`JWT_SECRET` is not set in Railway:** User must enter a >= 32-char `JWT_SECRET` personally in Railway Variables.
3. **Post-deploy domain & migrations:** After deploying, generate the Railway staging domain, set `APP_URL`/`CLIENT_URL` for CORS, and run `node --import tsx scripts/migrate.ts` against the empty staging `Postgres` DB.
