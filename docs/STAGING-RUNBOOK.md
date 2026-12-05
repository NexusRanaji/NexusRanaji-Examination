# Nexus Ranaji — Safe Staging Runbook

## 1. Isolation Guarantees
- **Database Isolation:** Staging uses `DB_FILE=staging/nexus_staging_db.json` with `DATABASE_URL=` (explicitly empty). `scripts/seed-staging.ts` refuses to run if pointed at `data/nexus_school_db.json`.
- **Secrets Isolation:** `.env.staging` and `staging/STAGING_CREDENTIALS.local.txt` are gitignored and generated locally per reset. Never commit `.env.staging` or `staging/`.
- **Port Isolation:** Staging listens on `PORT=3100` (distinct from default `3000`).

## 2. Initialize or Reset Staging Data
Run from the repository root (`C:\Users\malpa\Projects\nexus-github-release`):

```powershell
# Seed / reset synthetic staging database and regenerate local staging credentials
npx tsx scripts/seed-staging.ts

# Optional: also rotate JWT_SECRET in .env.staging
npx tsx scripts/seed-staging.ts --reset-env
```

Generated synthetic credentials are written only to `staging/STAGING_CREDENTIALS.local.txt`.

## 3. Build & Start Staging Server
Ensure the production client bundle and `server.js` are built, then start `server.js` with `.env.staging` variables (and `DATABASE_URL` cleared):

```powershell
cmd /c "npm run build"
```

Start staging in PowerShell:
```powershell
Get-Content .env.staging | ForEach-Object {
  if ($_ -match '^([^#=]+)=(.*)$') {
    [Environment]::SetEnvironmentVariable($matches[1].Trim(), $matches[2].Trim(), 'Process')
  }
}
node server.js
```

## 4. Health Check & Open Local Application
```powershell
Invoke-RestMethod -Uri "http://localhost:3100/healthz"
Invoke-RestMethod -Uri "http://localhost:3100/api/health"
```
Open in browser: `http://localhost:3100`

## 5. Stop Staging Server
- Press `Ctrl+C` in the terminal running `node server.js`, or terminate the staging Node process by PID.

## 6. Reset Staging Data
1. Stop the staging server.
2. Re-run `npx tsx scripts/seed-staging.ts`.
3. Restart the staging server.
