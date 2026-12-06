export interface PostgresConfig {
  connectionString: string;
  hostLabel: string;
  max: number;
  connectionTimeoutMillis: number;
  idleTimeoutMillis: number;
  ssl: boolean | { rejectUnauthorized: boolean };
}

export type PostgresConfigValidationResult =
  | { ok: true; config: PostgresConfig }
  | { ok: false; error: string };

function parseBoundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  fieldName: string
): { ok: true; value: number } | { ok: false; error: string } {
  if (raw === undefined || raw.trim() === '') {
    return { ok: true, value: fallback };
  }
  const num = Number(raw.trim());
  if (!Number.isInteger(num) || num < min || num > max) {
    return { ok: false, error: `${fieldName} must be an integer between ${min} and ${max}.` };
  }
  return { ok: true, value: num };
}

/**
 * Validates PostgreSQL configuration from environment variables without logging or exposing secrets.
 */
export function validatePostgresConfig(
  env: Record<string, string | undefined> = process.env
): PostgresConfigValidationResult {
  const rawUrl = (env.DATABASE_URL || '').trim();
  if (!rawUrl) {
    return { ok: false, error: 'DATABASE_URL is required and cannot be empty.' };
  }

  if (/\[YOUR-PASSWORD\]|\[YOUR_PASSWORD\]|<YOUR-PASSWORD>|<password>|\[password\]/i.test(rawUrl)) {
    return { ok: false, error: 'DATABASE_URL contains an unreplaced password placeholder.' };
  }

  let normalizedUrl = rawUrl;
  if (normalizedUrl.startsWith('postgres://')) {
    normalizedUrl = 'postgresql://' + normalizedUrl.substring('postgres://'.length);
  }
  if (!normalizedUrl.startsWith('postgresql://')) {
    return { ok: false, error: 'DATABASE_URL must begin with postgresql:// or postgres://.' };
  }

  let hostLabel = 'unknown-host';
  try {
    const parsed = new URL(normalizedUrl);
    if (!parsed.hostname) {
      return { ok: false, error: 'DATABASE_URL must include a valid database hostname.' };
    }
    const dbName = parsed.pathname.replace(/^\//, '').trim();
    if (!dbName) {
      return { ok: false, error: 'DATABASE_URL must specify a target database name.' };
    }
    hostLabel = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  } catch {
    return { ok: false, error: 'DATABASE_URL is not a valid PostgreSQL connection URI.' };
  }

  const maxRes = parseBoundedInt(env.PG_POOL_MAX, 20, 1, 100, 'PG_POOL_MAX');
  if (!maxRes.ok) return { ok: false, error: (maxRes as { ok: false; error: string }).error };

  const connTimeoutRes = parseBoundedInt(env.PG_CONNECTION_TIMEOUT_MS, 12000, 500, 60000, 'PG_CONNECTION_TIMEOUT_MS');
  if (!connTimeoutRes.ok) return { ok: false, error: (connTimeoutRes as { ok: false; error: string }).error };

  const idleTimeoutRes = parseBoundedInt(env.PG_IDLE_TIMEOUT_MS, 30000, 1000, 300000, 'PG_IDLE_TIMEOUT_MS');
  if (!idleTimeoutRes.ok) return { ok: false, error: (idleTimeoutRes as { ok: false; error: string }).error };

  const isLocal = hostLabel.startsWith('localhost') || hostLabel.startsWith('127.0.0.1');
  const sslMode = (env.PG_SSL || '').trim().toLowerCase();
  const ssl =
    sslMode === 'false' || sslMode === 'disable'
      ? false
      : sslMode === 'true' || !isLocal
        ? { rejectUnauthorized: env.PG_SSL_REJECT_UNAUTHORIZED !== 'false' }
        : false;

  return {
    ok: true,
    config: {
      connectionString: normalizedUrl,
      hostLabel,
      max: maxRes.value,
      connectionTimeoutMillis: connTimeoutRes.value,
      idleTimeoutMillis: idleTimeoutRes.value,
      ssl,
    },
  };
}
