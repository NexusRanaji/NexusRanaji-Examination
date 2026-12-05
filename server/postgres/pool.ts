import pg from 'pg';
import { PoolStatsSnapshot } from '../ops/metrics.ts';
import { PostgresConfig, validatePostgresConfig } from './config.ts';
import { mapPostgresError } from './errors.ts';

const { Pool } = pg;

export interface PoolLike {
  connect(): Promise<pg.PoolClient>;
  query<R extends pg.QueryResultRow = any>(text: string, values?: any[]): Promise<pg.QueryResult<R>>;
  end(): Promise<void>;
  on(event: 'error', listener: (err: Error) => void): any;
  totalCount?: number;
  idleCount?: number;
  waitingCount?: number;
}

export type PoolFactory = (config: PostgresConfig) => PoolLike;

export interface PoolHealthResult {
  ok: boolean;
  host: string | null;
  latencyMs: number;
  error?: string;
}

/**
 * Explicit-lifecycle PostgreSQL pool manager.
 * Does NOT auto-initialize on import.
 */
export class PostgresPoolManager {
  private pool: PoolLike | null = null;
  private config: PostgresConfig | null = null;
  private shuttingDown = false;
  private signalsRegistered = false;

  constructor(private readonly poolFactory: PoolFactory = defaultPoolFactory) {}

  public isInitialized(): boolean {
    return this.pool !== null && !this.shuttingDown;
  }

  public getPool(): PoolLike {
    if (!this.pool || this.shuttingDown) {
      throw new Error('PostgreSQL pool is not initialized.');
    }
    return this.pool;
  }

  public getHostLabel(): string | null {
    return this.config?.hostLabel || null;
  }

  public getPoolStats(): PoolStatsSnapshot | null {
    if (!this.pool || this.shuttingDown) {
      return null;
    }
    return {
      totalCount: typeof this.pool.totalCount === 'number' ? this.pool.totalCount : 0,
      idleCount: typeof this.pool.idleCount === 'number' ? this.pool.idleCount : 0,
      waitingCount: typeof this.pool.waitingCount === 'number' ? this.pool.waitingCount : 0,
      max: this.config?.max ?? null,
    };
  }

  public async initialize(
    env: Record<string, string | undefined> = process.env
  ): Promise<void> {
    if (this.pool && !this.shuttingDown) {
      return;
    }

    const validation = validatePostgresConfig(env);
    if ('error' in validation) {
      throw new Error(validation.error);
    }

    this.shuttingDown = false;
    const nextPool = this.poolFactory(validation.config);
    nextPool.on('error', (err: Error) => {
      const mapped = mapPostgresError(err);
      console.error(JSON.stringify({ event: 'PG_IDLE_CLIENT_ERROR', code: mapped.code, pgCode: mapped.pgCode }));
    });

    try {
      await nextPool.query('SELECT 1');
      this.pool = nextPool;
      this.config = validation.config;
    } catch (err) {
      await nextPool.end().catch(() => {});
      throw mapPostgresError(err);
    }
  }

  public async healthCheck(): Promise<PoolHealthResult> {
    const start = Date.now();
    if (!this.pool || this.shuttingDown) {
      return { ok: false, host: this.getHostLabel(), latencyMs: 0, error: 'Pool not initialized' };
    }
    try {
      await this.pool.query('SELECT 1');
      return { ok: true, host: this.getHostLabel(), latencyMs: Date.now() - start };
    } catch (err) {
      const mapped = mapPostgresError(err);
      return { ok: false, host: this.getHostLabel(), latencyMs: Date.now() - start, error: mapped.code };
    }
  }

  public async shutdown(): Promise<void> {
    if (!this.pool || this.shuttingDown) {
      return;
    }
    this.shuttingDown = true;
    const activePool = this.pool;
    this.pool = null;
    try {
      await activePool.end();
    } finally {
      this.shuttingDown = false;
    }
  }

  /**
   * Attaches non-intrusive SIGTERM/SIGINT listeners that drain the pool without calling process.exit().
   */
  public registerSignalHandlers(targetProcess: NodeJS.Process = process): void {
    if (this.signalsRegistered) return;
    this.signalsRegistered = true;

    const drain = () => {
      this.shutdown().catch((err) => {
        console.error(JSON.stringify({ event: 'PG_POOL_DRAIN_ERROR', message: (err as Error)?.message }));
      });
    };

    targetProcess.once('SIGTERM', drain);
    targetProcess.once('SIGINT', drain);
  }
}

function defaultPoolFactory(config: PostgresConfig): PoolLike {
  return new Pool({
    connectionString: config.connectionString,
    max: config.max,
    connectionTimeoutMillis: config.connectionTimeoutMillis,
    idleTimeoutMillis: config.idleTimeoutMillis,
    ssl: config.ssl,
  });
}
