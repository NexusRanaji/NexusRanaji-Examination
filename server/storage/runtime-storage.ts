import pg from 'pg';
import { PoolStatsSnapshot } from '../ops/metrics.ts';
import { PostgresAdapter, StorageAdapter } from '../postgres/adapter.ts';
import { PoolHealthResult, PoolLike, PostgresPoolManager } from '../postgres/pool.ts';
import { RepositoriesBundle } from '../postgres/repositories.ts';
import { TransactionOptions } from '../postgres/transaction.ts';
import { resolveStorageConfig, StorageMode } from './config.ts';
import { JsonStateHooks, JsonStorageAdapter } from './json-adapter.ts';

export interface RuntimeStorageOptions {
  env?: Record<string, string | undefined>;
  stateFilePath: string;
  jsonHooks?: JsonStateHooks;
  postgresPoolFactory?: (poolConfig: any) => PoolLike;
}

/**
 * Single runtime storage boundary for the application.
 * Guarantees deterministic mode selection and prevents mixed JSON/PostgreSQL writes.
 */
export class RuntimeStorageManager {
  private adapter: StorageAdapter | null = null;
  private activeMode: StorageMode | null = null;

  public isInitialized(): boolean {
    return this.adapter !== null && this.activeMode !== null;
  }

  public getMode(): StorageMode {
    if (!this.activeMode) {
      throw new Error('RuntimeStorageManager is not initialized.');
    }
    return this.activeMode;
  }

  public getAdapter(): StorageAdapter {
    if (!this.adapter) {
      throw new Error('RuntimeStorageManager is not initialized.');
    }
    return this.adapter;
  }

  public getRepositories(): RepositoriesBundle {
    return this.getAdapter().repositories;
  }

  public async initialize(options: RuntimeStorageOptions): Promise<StorageAdapter> {
    if (this.adapter) {
      return this.adapter;
    }

    const env = options.env ?? process.env;
    const configResult = resolveStorageConfig(env);
    if (!configResult.ok) {
      throw new Error((configResult as { ok: false; error: string }).error);
    }

    if (configResult.mode === 'postgres') {
      const poolManager = options.postgresPoolFactory
        ? new PostgresPoolManager(options.postgresPoolFactory)
        : new PostgresPoolManager();
      const pgAdapter = new PostgresAdapter(poolManager);
      await pgAdapter.initialize(env);
      this.adapter = pgAdapter;
      this.activeMode = 'postgres';
      return pgAdapter;
    }

    const jsonAdapter = new JsonStorageAdapter(options.stateFilePath, options.jsonHooks);
    await jsonAdapter.initialize();
    this.adapter = jsonAdapter;
    this.activeMode = 'json';
    return jsonAdapter;
  }

  public async healthCheck(): Promise<PoolHealthResult & { mode: StorageMode | 'uninitialized' }> {
    if (!this.adapter || !this.activeMode) {
      return { ok: false, mode: 'uninitialized', host: null, latencyMs: 0, error: 'Storage not initialized' };
    }
    const res = await this.adapter.healthCheck();
    return { ...res, mode: this.activeMode };
  }

  public getPoolStats(): PoolStatsSnapshot | null {
    if (!this.adapter || typeof this.adapter.getPoolStats !== 'function') {
      return null;
    }
    return this.adapter.getPoolStats();
  }

  public async withTransaction<T>(
    fn: (tx: pg.PoolClient) => Promise<T>,
    options?: TransactionOptions
  ): Promise<T> {
    return this.getAdapter().withTransaction(fn, options);
  }

  public async shutdown(): Promise<void> {
    if (!this.adapter) return;
    const active = this.adapter;
    this.adapter = null;
    this.activeMode = null;
    await active.shutdown();
  }
}
