import { PostgresConfig, validatePostgresConfig } from '../postgres/config.ts';

export type StorageMode = 'json' | 'postgres';

export type StorageConfigResult =
  | { ok: true; mode: 'json' }
  | { ok: true; mode: 'postgres'; postgres: PostgresConfig }
  | { ok: false; error: string };

/**
 * Resolves and validates the active storage mode deterministically.
 * Defaults to 'json' only when STORAGE_MODE/PERSISTENCE_MODE is unset.
 * Fails closed on any unrecognized mode or invalid PostgreSQL config.
 */
export function resolveStorageConfig(
  env: Record<string, string | undefined> = process.env
): StorageConfigResult {
  const rawMode = (env.STORAGE_MODE ?? env.PERSISTENCE_MODE ?? '').trim().toLowerCase();
  if (env.NODE_ENV === 'production' && env.DATABASE_URL?.trim() && (!rawMode || rawMode === 'json')) {
    return {
      ok: false,
      error: 'STORAGE_MODE=postgres is required in production when DATABASE_URL is configured; refusing silent JSON fallback.',
    };
  }
  if (!rawMode || rawMode === 'json') {
    return { ok: true, mode: 'json' };
  }

  if (rawMode !== 'postgres') {
    return {
      ok: false,
      error: `Invalid STORAGE_MODE "${rawMode}". Expected "json" or "postgres".`,
    };
  }

  const pgValidation = validatePostgresConfig(env);
  if (!pgValidation.ok) {
    return {
      ok: false,
      error: `Invalid PostgreSQL configuration for STORAGE_MODE=postgres: ${(pgValidation as { ok: false; error: string }).error}`,
    };
  }

  return {
    ok: true,
    mode: 'postgres',
    postgres: pgValidation.config,
  };
}
