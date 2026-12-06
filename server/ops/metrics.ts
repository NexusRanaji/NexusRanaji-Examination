export interface PoolStatsSnapshot {
  totalCount: number;
  idleCount: number;
  waitingCount: number;
  max: number | null;
}

export interface OpsMetricsSnapshot {
  note: string;
  startedAt: string;
  uptimeSeconds: number;
  requests: {
    total: number;
    status2xx3xx: number;
    status4xx: number;
    status5xx: number;
    avgLatencyMs: number;
    maxLatencyMs: number;
  };
  securityEvents: {
    authFailures401: number;
    forbidden403: number;
    rateLimited429: number;
    adminActions: number;
  };
  storage: {
    mode: string;
    initialized: boolean;
    healthy: boolean;
    latencyMs: number;
    pool: PoolStatsSnapshot | null;
  };
  submissions: {
    attempted: number;
    succeeded: number;
    failed: number;
  };
  uploadStorage?: {
    fileCount: number;
    totalBytes: number;
  };
  backupStatus?: {
    configured: boolean;
    lastBackupAt: string | null;
    status: string;
    sizeBytes?: number | null;
    sha256Prefix?: string | null;
  };
  processMemory: {
    rssMb: number;
    heapUsedMb: number;
  };
  alerts: Array<{
    code: string;
    severity: 'SEV-1' | 'SEV-2';
    message: string;
  }>;
}

class OpsMetricsCollector {
  private readonly startedAt = new Date().toISOString();
  private totalRequests = 0;
  private status2xx3xx = 0;
  private status4xx = 0;
  private status5xx = 0;
  private totalLatencyMs = 0;
  private maxLatencyMs = 0;
  private authFailures401 = 0;
  private forbidden403 = 0;
  private rateLimited429 = 0;
  private adminActions = 0;
  private submissionsAttempted = 0;
  private submissionsSucceeded = 0;
  private submissionsFailed = 0;

  public recordRequest(statusCode: number, latencyMs: number): void {
    this.totalRequests += 1;
    const safeLatency = Number.isFinite(latencyMs) && latencyMs >= 0 ? latencyMs : 0;
    this.totalLatencyMs += safeLatency;
    if (safeLatency > this.maxLatencyMs) {
      this.maxLatencyMs = safeLatency;
    }

    if (statusCode >= 500) {
      this.status5xx += 1;
    } else if (statusCode >= 400) {
      this.status4xx += 1;
    } else {
      this.status2xx3xx += 1;
    }
  }

  public recordSecurityEvent(kind: 'auth_401' | 'forbidden_403' | 'rate_limit_429' | 'admin_action'): void {
    if (kind === 'auth_401') this.authFailures401 += 1;
    else if (kind === 'forbidden_403') this.forbidden403 += 1;
    else if (kind === 'rate_limit_429') this.rateLimited429 += 1;
    else if (kind === 'admin_action') this.adminActions += 1;
  }

  public recordSubmission(statusCode: number): void {
    this.submissionsAttempted += 1;
    if (statusCode >= 200 && statusCode < 400) {
      this.submissionsSucceeded += 1;
    } else if (statusCode >= 500 || statusCode === 400 || statusCode === 403 || statusCode === 404 || statusCode === 409) {
      this.submissionsFailed += 1;
    }
  }

  public getSnapshot(
    storage: OpsMetricsSnapshot['storage'],
    extras?: {
      uploadStorage?: OpsMetricsSnapshot['uploadStorage'];
      backupStatus?: OpsMetricsSnapshot['backupStatus'];
    }
  ): OpsMetricsSnapshot {
    const avgLatencyMs =
      this.totalRequests > 0 ? Math.round((this.totalLatencyMs / this.totalRequests) * 100) / 100 : 0;
    const mem = process.memoryUsage();
    const alerts: OpsMetricsSnapshot['alerts'] = [];

    if (!storage.healthy) {
      alerts.push({
        code: 'STORAGE_UNHEALTHY',
        severity: 'SEV-1',
        message: `Storage health check failed in ${storage.mode} mode.`,
      });
    }
    if (storage.pool && storage.pool.waitingCount > 0) {
      alerts.push({
        code: 'PG_POOL_SATURATION',
        severity: 'SEV-2',
        message: `PostgreSQL pool has ${storage.pool.waitingCount} waiting request(s).`,
      });
    }
    if (this.status5xx > 0) {
      alerts.push({
        code: 'HTTP_5XX_ERRORS',
        severity: 'SEV-2',
        message: `Recorded ${this.status5xx} HTTP 5xx server error(s) since process start.`,
      });
    }
    if (this.submissionsFailed > 0) {
      alerts.push({
        code: 'SUBMISSION_FAILURES_DETECTED',
        severity: 'SEV-2',
        message: `Recorded ${this.submissionsFailed} failed exam submission request(s) since process start.`,
      });
    }
    if (this.rateLimited429 >= 5) {
      alerts.push({
        code: 'LOGIN_RATE_LIMIT_SPIKE',
        severity: 'SEV-2',
        message: `Recorded ${this.rateLimited429} rate-limited login attempt(s).`,
      });
    }
    if (extras?.backupStatus?.status === 'failed') {
      alerts.push({
        code: 'BACKUP_FAILED',
        severity: 'SEV-2',
        message: 'Latest recorded database backup verification failed.',
      });
    }

    return {
      note: 'In-memory aggregate metrics; counters reset on process restart.',
      startedAt: this.startedAt,
      uptimeSeconds: Math.round(process.uptime()),
      requests: {
        total: this.totalRequests,
        status2xx3xx: this.status2xx3xx,
        status4xx: this.status4xx,
        status5xx: this.status5xx,
        avgLatencyMs,
        maxLatencyMs: this.maxLatencyMs,
      },
      securityEvents: {
        authFailures401: this.authFailures401,
        forbidden403: this.forbidden403,
        rateLimited429: this.rateLimited429,
        adminActions: this.adminActions,
      },
      submissions: {
        attempted: this.submissionsAttempted,
        succeeded: this.submissionsSucceeded,
        failed: this.submissionsFailed,
      },
      storage,
      ...(extras?.uploadStorage ? { uploadStorage: extras.uploadStorage } : {}),
      ...(extras?.backupStatus ? { backupStatus: extras.backupStatus } : {}),
      processMemory: {
        rssMb: Math.round((mem.rss / (1024 * 1024)) * 100) / 100,
        heapUsedMb: Math.round((mem.heapUsed / (1024 * 1024)) * 100) / 100,
      },
      alerts,
    };
  }
}

export const opsMetrics = new OpsMetricsCollector();
