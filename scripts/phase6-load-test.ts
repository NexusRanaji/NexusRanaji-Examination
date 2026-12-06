import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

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
    persistedVerified: number;
    lost: number;
    idempotentReplaysOk: number;
    duplicateBlocked409: number;
  };
  readyzBefore: number | null;
  readyzAfter: number | null;
  opsPoolAfter?: {
    totalCount: number;
    idleCount: number;
    waitingCount: number;
    max: number | null;
  } | null;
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
  adminToken?: string;
}): Promise<TierResult> {
  const { baseUrl, tier, examId, users, answersPayload, adminToken } = options;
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
  let persistedVerified = 0;
  let idempotentReplaysOk = 0;
  let duplicateBlocked409 = 0;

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
    users.slice(0, tier).map(async (cred, idx) => {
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
      const idemKey = `p6-${tier}-${cred.username}-${crypto.randomUUID()}`;
      const submitRes = await timedFetch(`${baseUrl}/api/exams/${examId}/submit`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          answers: answersPayload,
          idempotencyKey: idemKey,
        }),
      });
      record(submitRes);
      if (submitRes.status >= 200 && submitRes.status < 300) {
        submissionsConfirmed++;
      }

      // Result / submission retrieval — verify submitted data actually persisted in DB and is visible via /api/student/exams
      const verifyFeedRes = await timedFetch(`${baseUrl}/api/student/exams`, { headers: authHeaders });
      record(verifyFeedRes);
      const examsArr = Array.isArray(verifyFeedRes.body)
        ? verifyFeedRes.body
        : verifyFeedRes.body?.exams || [];
      const matchingExam = examsArr.find((ex: any) => ex && ex.id === examId);
      if (
        verifyFeedRes.status === 200 &&
        matchingExam &&
        (matchingExam.submitted === true || matchingExam.hasSubmitted === true || matchingExam.submission || matchingExam.status === 'submitted' || matchingExam.attemptStatus === 'completed')
      ) {
        persistedVerified++;
      }

      // Sample idempotency replay & duplicate-submission protection on first 10% of users per tier
      if (idx % 10 === 0) {
        const replayRes = await timedFetch(`${baseUrl}/api/exams/${examId}/submit`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ answers: answersPayload, idempotencyKey: idemKey }),
        });
        record(replayRes);
        if (replayRes.status === 200) idempotentReplaysOk++;

        const dupRes = await timedFetch(`${baseUrl}/api/exams/${examId}/submit`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            answers: answersPayload,
            idempotencyKey: `p6-dup-${tier}-${cred.username}-${crypto.randomUUID()}`,
          }),
        });
        // 409 is the expected rejection for duplicate submission (not an application failure)
        latencies.push(dupRes.durationMs);
        totalRequests++;
        if (dupRes.status === 409) {
          duplicateBlocked409++;
          successCount++;
        } else if (dupRes.networkError || dupRes.status === 0) {
          networkErrorCount++;
        } else if (dupRes.status >= 500) {
          serverErrorCount++;
        } else {
          clientErrorCount++;
        }
      }
    })
  );

  const durationMs = Number((performance.now() - tierStart).toFixed(2));
  const readyzAfter = (await timedFetch(`${baseUrl}/readyz`)).status;
  let opsPoolAfter: TierResult['opsPoolAfter'] = null;
  if (adminToken) {
    const opsRes = await timedFetch(`${baseUrl}/api/admin/ops/metrics`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    if (opsRes.status === 200) {
      opsPoolAfter = opsRes.body?.storage?.pool ?? null;
    }
  }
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
      persistedVerified,
      lost: submissionsAttempted - Math.min(submissionsConfirmed, persistedVerified),
      idempotentReplaysOk,
      duplicateBlocked409,
    },
    readyzBefore,
    readyzAfter,
    opsPoolAfter,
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

export async function runProgressiveRamp(options: {
  baseUrl: string;
  tiers: number[];
  examId: string;
  users: LoadUserCredential[];
  answersPayload: Record<string, any>;
  adminToken?: string;
  maxErrorRatePct?: number;
}): Promise<{ haltedAtTier: number | null; results: TierResult[] }> {
  const maxErrorRatePct = options.maxErrorRatePct ?? 0.5;
  const results: TierResult[] = [];
  let haltedAtTier: number | null = null;

  for (const tier of options.tiers) {
    const res = await runSyntheticConcurrencyTier({
      baseUrl: options.baseUrl,
      tier,
      examId: options.examId,
      users: options.users,
      answersPayload: options.answersPayload,
      adminToken: options.adminToken,
    });
    results.push(res);
    if (res.readyzAfter !== 200 || res.submissionDurability.lost > 0 || res.errorRatePct > maxErrorRatePct) {
      haltedAtTier = tier;
      break;
    }
  }
  return { haltedAtTier, results };
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('phase6-load-test.ts')) {
  const args = process.argv.slice(2);
  const execute = args.includes('--execute');
  const syntheticOnly = args.includes('--synthetic-only');
  const getArg = (flag: string) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : '';
  };
  const targetUrl = getArg('--target') || 'http://127.0.0.1:3000';
  const tiersRaw = getArg('--tiers');
  const tiers = tiersRaw
    ? tiersRaw.split(',').map((n) => Number(n.trim())).filter((n) => n > 0)
    : [...PHASE6_TIERS];

  if (!execute) {
    console.log(JSON.stringify(buildPhase6DryRunPlan(targetUrl, tiers), null, 2));
    process.exit(0);
  }

  if (!syntheticOnly) {
    console.error('REFUSED: --execute requires --synthetic-only flag to prevent running against real school accounts.');
    process.exit(1);
  }

  const credsFile = getArg('--credentials-file');
  const examId = getArg('--exam-id');
  if (!credsFile || !examId) {
    console.error('Live execution requires --credentials-file <synthetic-users.json> and --exam-id <synthetic-exam-id>.');
    process.exit(1);
  }

  const absCreds = path.resolve(credsFile);
  if (!fs.existsSync(absCreds)) {
    console.error(`Credentials file not found: ${absCreds}`);
    process.exit(1);
  }
  const users: LoadUserCredential[] = JSON.parse(fs.readFileSync(absCreds, 'utf-8'));
  const answersRaw = getArg('--answers-json');
  const answersPayload = answersRaw ? JSON.parse(answersRaw) : {};

  runProgressiveRamp({
    baseUrl: targetUrl,
    tiers,
    examId,
    users,
    answersPayload,
    adminToken: process.env.NEXUS_ADMIN_TOKEN || undefined,
  })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      process.exit(report.haltedAtTier === null ? 0 : 1);
    })
    .catch((err) => {
      console.error(err?.message || err);
      process.exit(1);
    });
}
