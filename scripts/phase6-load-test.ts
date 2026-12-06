import crypto from 'node:crypto';

export interface TierResult {
  tier: number;
  durationMs: number;
  totalRequests: number;
  successCount: number;
  clientErrorCount: number;
  serverErrorCount: number;
  networkErrorCount: number;
  errorRatePct: number;
  latencyMs: {
    p50: number;
    p95: number;
    p99: number;
    max: number;
  };
  submissionDurability: {
    attempted: number;
    confirmed: number;
    lost: number;
  };
  readyzBefore: number | null;
  readyzAfter: number | null;
}

export const PHASE6_TIERS = [100, 200, 500, 1000] as const;

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

export function summarizeLatencies(samples: number[]): TierResult['latencyMs'] {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted.length > 0 ? Number(sorted[sorted.length - 1].toFixed(2)) : 0,
  };
}

export interface LoadUserCredential {
  username: string;
  password: string;
}

async function timedFetch(
  url: string,
  init?: RequestInit
): Promise<{ status: number; durationMs: number; body: any; networkError: boolean }> {
  const start = performance.now();
  try {
    const res = await fetch(url, init);
    const text = await res.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: res.status, durationMs: performance.now() - start, body, networkError: false };
  } catch {
    return { status: 0, durationMs: performance.now() - start, body: null, networkError: true };
  }
}

/**
 * Runs one synthetic concurrency tier against a target baseUrl.
 * Workflow per virtual user: login -> list exams -> take exam -> autosave -> idempotent submit.
 */
export async function runSyntheticConcurrencyTier(options: {
  baseUrl: string;
  tier: number;
  examId: string;
  users: LoadUserCredential[];
  answersPayload: Record<string, any>;
}): Promise<TierResult> {
  const { baseUrl, tier, examId, users, answersPayload } = options;
  if (users.length < tier) {
    throw new Error(`Tier ${tier} requires at least ${tier} synthetic users (received ${users.length}).`);
  }

  const readyzBefore = (await timedFetch(`${baseUrl}/readyz`)).status;
  const latencies: number[] = [];
  let totalRequests = 0;
  let successCount = 0;
  let clientErrorCount = 0;
  let serverErrorCount = 0;
  let networkErrorCount = 0;
  let submissionsAttempted = 0;
  let submissionsConfirmed = 0;

  const record = (res: { status: number; durationMs: number; networkError: boolean }) => {
    totalRequests++;
    latencies.push(res.durationMs);
    if (res.networkError || res.status === 0) networkErrorCount++;
    else if (res.status >= 500) serverErrorCount++;
    else if (res.status >= 400) clientErrorCount++;
    else successCount++;
  };

  const tierStart = performance.now();
  await Promise.all(
    users.slice(0, tier).map(async (cred) => {
      const loginRes = await timedFetch(`${baseUrl}/api/auth/student/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: cred.username, password: cred.password }),
      });
      record(loginRes);
      const token = loginRes.body?.token;
      if (!token) return;

      const authHeaders = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      };

      const feedRes = await timedFetch(`${baseUrl}/api/student/exams`, { headers: authHeaders });
      record(feedRes);

      const takeRes = await timedFetch(`${baseUrl}/api/exams/${examId}/take`, { headers: authHeaders });
      record(takeRes);

      const saveRes = await timedFetch(`${baseUrl}/api/exams/${examId}/attempt/answers`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ answers: answersPayload }),
      });
      record(saveRes);

      submissionsAttempted++;
      const submitRes = await timedFetch(`${baseUrl}/api/exams/${examId}/submit`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          answers: answersPayload,
          idempotencyKey: `p6-${tier}-${cred.username}-${crypto.randomUUID()}`,
        }),
      });
      record(submitRes);
      if (submitRes.status >= 200 && submitRes.status < 300) {
        submissionsConfirmed++;
      }
    })
  );

  const durationMs = Number((performance.now() - tierStart).toFixed(2));
  const readyzAfter = (await timedFetch(`${baseUrl}/readyz`)).status;
  const failures = serverErrorCount + networkErrorCount;

  return {
    tier,
    durationMs,
    totalRequests,
    successCount,
    clientErrorCount,
    serverErrorCount,
    networkErrorCount,
    errorRatePct: totalRequests > 0 ? Number(((failures / totalRequests) * 100).toFixed(2)) : 0,
    latencyMs: summarizeLatencies(latencies),
    submissionDurability: {
      attempted: submissionsAttempted,
      confirmed: submissionsConfirmed,
      lost: submissionsAttempted - submissionsConfirmed,
    },
    readyzBefore,
    readyzAfter,
  };
}

export function buildPhase6DryRunPlan(targetUrl: string, tiers: number[] = [...PHASE6_TIERS]) {
  return {
    mode: 'DRY_RUN (No load traffic sent)',
    targetUrl,
    syntheticOnly: true,
    tiers,
    workflowPerVirtualUser: [
      'POST /api/auth/student/login',
      'GET /api/student/exams',
      'GET /api/exams/:id/take',
      'PUT /api/exams/:id/attempt/answers',
      'POST /api/exams/:id/submit (unique idempotencyKey)',
    ],
    metricsCaptured: [
      'p50 / p95 / p99 / max latency (ms)',
      'HTTP 2xx / 4xx / 5xx and network error rates',
      '/readyz and DB pool health before & after each tier',
      'Submission durability (attempted vs. confirmed vs. lost)',
    ],
    acceptanceThresholds: {
      maxServerErrorRatePct: 0.5,
      maxLostSubmissions: 0,
      requireReadyz200AfterTier: true,
    },
  };
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('phase6-load-test.ts')) {
  const args = process.argv.slice(2);
  const execute = args.includes('--execute');
  const syntheticOnly = args.includes('--synthetic-only');
  const targetIdx = args.indexOf('--target');
  const targetUrl = targetIdx >= 0 && args[targetIdx + 1] ? args[targetIdx + 1] : 'http://127.0.0.1:3000';
  const tiersIdx = args.indexOf('--tiers');
  const tiers =
    tiersIdx >= 0 && args[tiersIdx + 1]
      ? args[tiersIdx + 1].split(',').map((n) => Number(n.trim())).filter((n) => n > 0)
      : [...PHASE6_TIERS];

  if (!execute) {
    console.log(JSON.stringify(buildPhase6DryRunPlan(targetUrl, tiers), null, 2));
    process.exit(0);
  }

  if (!syntheticOnly) {
    console.error('REFUSED: --execute requires --synthetic-only flag to prevent running against real school accounts.');
    process.exit(1);
  }

  console.error('Live execution requires --credentials-file <synthetic-users.json> and --exam-id <synthetic-exam-id>.');
  process.exit(1);
}
