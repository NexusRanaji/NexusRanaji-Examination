export type LogLevel = 'info' | 'warn' | 'error' | 'security';

export interface StructuredLogPayload {
  event: string;
  requestId?: string | null;
  method?: string;
  path?: string;
  status?: number;
  ms?: number;
  userId?: string | null;
  role?: string | null;
  error?: string;
  [key: string]: unknown;
}

const SENSITIVE_KEY_PATTERN = /^(password|rawPassword|passwordHash|token|accessToken|refreshToken|jwt|jwtSecret|secret|authorization|cookie|connectionString|databaseUrl|pgPassword|apiKey)$/i;

/**
 * Redacts connection strings, bearer tokens, passwords, and secrets from arbitrary text.
 */
export function sanitizeLogText(input: string): string {
  if (!input) return input;
  return input
    .replace(/postgres(?:ql)?:\/\/([^:\s/@]+):([^@\s/]+)@/gi, 'postgresql://$1:***REDACTED***@')
    .replace(/Bearer\s+[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+/gi, 'Bearer ***REDACTED***')
    .replace(/Bearer\s+[^\s"']+/gi, 'Bearer ***REDACTED***')
    .replace(/(PGPASSWORD|JWT_SECRET|DATABASE_URL|API_KEY)\s*=\s*[^\s"';]+/gi, '$1=***REDACTED***')
    .replace(/(password|token|secret)\s*[:=]\s*["']?[^"'\s,}]+["']?/gi, '$1=***REDACTED***');
}

/**
 * Recursively sanitizes objects and strings before structured log serialization.
 */
export function sanitizeLogValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeLogText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) {
    return sanitizeLogText(value.message);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeLogValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = '***REDACTED***';
      } else {
        out[k] = sanitizeLogValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export function formatStructuredLog(level: LogLevel, payload: StructuredLogPayload): string {
  const safePayload = sanitizeLogValue(payload) as Record<string, unknown>;
  const record = {
    timestamp: new Date().toISOString(),
    level,
    service: 'nexus-ranaji-exam-server',
    environment: process.env.NODE_ENV || 'development',
    ...safePayload,
  };
  return JSON.stringify(record);
}

export const opsLogger = {
  info(payload: StructuredLogPayload): void {
    try {
      console.log(formatStructuredLog('info', payload));
    } catch {
      // Never allow logging failures to interrupt request processing
    }
  },
  warn(payload: StructuredLogPayload): void {
    try {
      console.warn(formatStructuredLog('warn', payload));
    } catch {
      // Never allow logging failures to interrupt request processing
    }
  },
  error(payload: StructuredLogPayload): void {
    try {
      console.error(formatStructuredLog('error', payload));
    } catch {
      // Never allow logging failures to interrupt request processing
    }
  },
  security(payload: StructuredLogPayload): void {
    try {
      console.warn(formatStructuredLog('security', payload));
    } catch {
      // Never allow logging failures to interrupt request processing
    }
  },
};
