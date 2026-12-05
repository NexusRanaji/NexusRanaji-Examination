import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { StorageAdapter } from '../postgres/adapter.ts';
import { PoolHealthResult } from '../postgres/pool.ts';
import { RepositoriesBundle } from '../postgres/repositories.ts';
import { TransactionOptions } from '../postgres/transaction.ts';

export interface JsonStateHooks {
  getSnapshot: () => Record<string, any>;
  restoreSnapshot: (snapshot: Record<string, any>) => void;
  persistToDisk: () => void;
}

/**
 * JSON-backed StorageAdapter for local development and controlled rollback.
 * Never connects to PostgreSQL.
 */
export class JsonStorageAdapter implements StorageAdapter {
  public readonly mode = 'json' as const;
  private initialized = false;
  private readonly repositoriesStub: RepositoriesBundle;

  constructor(
    private readonly stateFilePath: string,
    private readonly hooks?: JsonStateHooks
  ) {
    this.repositoriesStub = new Proxy({} as RepositoriesBundle, {
      get(_target, prop) {
        throw new Error(
          `Direct PostgreSQL repository "${String(prop)}" is unavailable in json storage mode.`
        );
      },
    });
  }

  public get repositories(): RepositoriesBundle {
    if (!this.initialized) {
      throw new Error('JSON storage adapter is not initialized.');
    }
    return this.repositoriesStub;
  }

  public async initialize(): Promise<void> {
    const dir = path.dirname(this.stateFilePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    this.initialized = true;
  }

  public async healthCheck(): Promise<PoolHealthResult> {
    if (!this.initialized) {
      return { ok: false, host: this.stateFilePath, latencyMs: 0, error: 'JSON adapter not initialized' };
    }
    const start = Date.now();
    try {
      const dir = path.dirname(this.stateFilePath);
      fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK);
      return { ok: true, host: this.stateFilePath, latencyMs: Date.now() - start };
    } catch {
      return { ok: false, host: this.stateFilePath, latencyMs: Date.now() - start, error: 'JSON_FS_UNAVAILABLE' };
    }
  }

  public async shutdown(): Promise<void> {
    if (this.initialized && this.hooks) {
      this.hooks.persistToDisk();
    }
    this.initialized = false;
  }

  public async withTransaction<T>(
    fn: (tx: pg.PoolClient) => Promise<T>,
    _options?: TransactionOptions
  ): Promise<T> {
    if (!this.initialized) {
      throw new Error('JSON storage adapter is not initialized.');
    }
    const snapshot = this.hooks ? structuredClone(this.hooks.getSnapshot()) : null;
    try {
      const result = await fn(undefined as unknown as pg.PoolClient);
      if (this.hooks) {
        this.hooks.persistToDisk();
      }
      return result;
    } catch (err) {
      if (this.hooks && snapshot) {
        this.hooks.restoreSnapshot(snapshot);
      }
      throw err;
    }
  }
}
