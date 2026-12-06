import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, TestServer } from './helpers/harness.ts';
import {
  buildPhase6DryRunPlan,
  PHASE6_TIERS,
  summarizeLatencies,
} from '../scripts/phase6-load-test.ts';
import {
  buildPhase7DryRunChecklist,
  checkOpsHealth,
} from '../scripts/phase7-ops-check.ts';

describe('Phase 6 & Phase 7 — Load-Test & Ops Readiness Tooling', () => {
  let server: TestServer;
  let adminToken: string;

  before(async () => {
    server = await startTestServer();
    const adminLogin = await server.login('admin', 'Admin@Nexus2026', 'superadmin');
    adminToken = adminLogin.token;
  });

  after(async () => {
    if (server) await server.stop();
  });

  test('Phase 6 dry-run plan covers 100, 200, 500, and 1000 concurrent tiers and percentile math', () => {
    assert.deepEqual([...PHASE6_TIERS], [100, 200, 500, 1000]);
    const plan = buildPhase6DryRunPlan('http://127.0.0.1:3000');
    assert.equal(plan.syntheticOnly, true);
    assert.deepEqual(plan.tiers, [100, 200, 500, 1000]);

    const summary = summarizeLatencies([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
    assert.equal(summary.p50, 50);
    assert.equal(summary.p95, 100);
    assert.equal(summary.p99, 100);
    assert.equal(summary.max, 100);
  });

  test('Phase 7 dry-run checklist and live ops health check succeed against test server', async () => {
    const checklist = buildPhase7DryRunChecklist(server.baseUrl);
    assert.equal(checklist.runbooks.length, 2);

    const health = await checkOpsHealth(server.baseUrl, adminToken);
    assert.equal(health.ok, true);
    assert.equal(health.livezStatus, 200);
    assert.equal(health.readyzStatus, 200);
    assert.equal(health.opsMetricsStatus, 200);

    const opsRes = await server.request('/api/admin/ops/metrics', {
      headers: server.authHeaders(adminToken),
    });
    assert.equal(opsRes.status, 200);
    assert.ok(opsRes.body.submissions && typeof opsRes.body.submissions.attempted === 'number');
    assert.ok(opsRes.body.uploadStorage && typeof opsRes.body.uploadStorage.fileCount === 'number');
    assert.ok(opsRes.body.backupStatus && typeof opsRes.body.backupStatus.status === 'string');
  });
});
