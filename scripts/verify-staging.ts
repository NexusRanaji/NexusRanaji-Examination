import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const envPath = path.resolve('.env.staging');
if (!fs.existsSync(envPath)) {
  console.error('.env.staging not found. Run scripts/seed-staging.ts first.');
  process.exit(1);
}

const env: Record<string, string | undefined> = { ...process.env };
for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([^#=]+)=(.*)$/);
  if (m) {
    env[m[1].trim()] = m[2].trim();
  }
}

const port = env.PORT || '3100';
const child = spawn('node', ['server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });

let stdout = '';
let stderr = '';
child.stdout.on('data', (d) => { stdout += d.toString(); });
child.stderr.on('data', (d) => { stderr += d.toString(); });

async function waitForHealth() {
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 250));
    try {
      const hz = await fetch(`http://localhost:${port}/healthz`);
      const ah = await fetch(`http://localhost:${port}/api/health`);
      const root = await fetch(`http://localhost:${port}/`);
      if (hz.ok && ah.ok && root.ok) {
        console.log('HEALTHZ:', hz.status, await hz.text());
        console.log('API_HEALTH:', ah.status, await ah.text());
        console.log('ROOT_HTML_STATUS:', root.status);
        return true;
      }
    } catch {
      // retry until ready
    }
  }
  return false;
}

const ok = await waitForHealth();
child.kill();
await new Promise((r) => setTimeout(r, 200));

if (!ok) {
  console.error('Staging server failed health check.');
  if (stdout) console.error('STDOUT:', stdout);
  if (stderr) console.error('STDERR:', stderr);
  process.exit(1);
}

console.log('Staging startup, health check, and shutdown verified cleanly.');
