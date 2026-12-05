import pg from 'pg';
import { PostgresAcademicStructureRepository } from './academic-structure.repository.ts';
import { PostgresAttemptSubmissionRepository } from './attempt-submission.repository.ts';
import { PostgresAuditRepository } from './audit.repository.ts';
import { PostgresCommunicationRepository } from './communication.repository.ts';
import { PostgresExamRepository } from './exam.repository.ts';
import { MigrationTracker } from './migrations.ts';
import { PostgresNotificationRepository } from './notification.repository.ts';
import { PoolStatsSnapshot } from '../ops/metrics.ts';
import { PoolHealthResult, PoolLike, PostgresPoolManager } from './pool.ts';
import { PostgresQuestionBankRepository } from './question-bank.repository.ts';
import { RepositoriesBundle } from './repositories.ts';
import { PostgresStorageMetadataRepository } from './storage-metadata.repository.ts';
import { TransactionOptions, withTransaction } from './transaction.ts';
import { PostgresUserAuthRepository } from './user-auth.repository.ts';

export interface StorageAdapter {
  readonly mode: 'json' | 'postgres';
  readonly repositories: RepositoriesBundle;
  initialize(env?: Record<string, string | undefined>): Promise<void>;
  healthCheck(): Promise<PoolHealthResult>;
  getPoolStats?(): PoolStatsSnapshot | null;
  shutdown(): Promise<void>;
  withTransaction<T>(fn: (tx: pg.PoolClient) => Promise<T>, options?: TransactionOptions): Promise<T>;
}

/**
 * PostgreSQL StorageAdapter wiring all domain repositories to one shared pool.
 * Does NOT auto-initialize a pool on import or construction.
 */
export class PostgresAdapter implements StorageAdapter {
  public readonly mode = 'postgres' as const;
  private bundle: RepositoriesBundle | null = null;
  private tracker: MigrationTracker | null = null;

  constructor(private readonly poolManager: PostgresPoolManager = new PostgresPoolManager()) {}

  /**
   * Convenience factory for isolated testing with a pre-created PoolLike (e.g. stateful mock).
   */
  public static fromPool(pool: PoolLike): PostgresAdapter {
    const manager = new PostgresPoolManager(() => pool);
    return new PostgresAdapter(manager);
  }

  public get repositories(): RepositoriesBundle {
    if (!this.bundle) {
      const pool = this.poolManager.getPool();
      this.bundle = {
        academicStructure: new PostgresAcademicStructureRepository(pool),
        userAuth: new PostgresUserAuthRepository(pool),
        questionBank: new PostgresQuestionBankRepository(pool),
        exams: new PostgresExamRepository(pool),
        attemptsAndSubmissions: new PostgresAttemptSubmissionRepository(pool),
        notifications: new PostgresNotificationRepository(pool),
        communications: new PostgresCommunicationRepository(pool),
        storageMetadata: new PostgresStorageMetadataRepository(pool),
        audits: new PostgresAuditRepository(pool),
      };
    }
    return this.bundle;
  }

  public getMigrationTracker(): MigrationTracker {
    if (!this.tracker) {
      this.poolManager.getPool();
      this.tracker = new MigrationTracker();
    }
    return this.tracker;
  }

  public async initialize(env: Record<string, string | undefined> = process.env): Promise<void> {
    await this.poolManager.initialize(env);
    void this.repositories;
  }

  public async healthCheck(): Promise<PoolHealthResult> {
    return this.poolManager.healthCheck();
  }

  public getPoolStats(): PoolStatsSnapshot | null {
    return this.poolManager.getPoolStats();
  }

  public async shutdown(): Promise<void> {
    this.bundle = null;
    this.tracker = null;
    await this.poolManager.shutdown();
  }

  public async withTransaction<T>(
    fn: (tx: pg.PoolClient) => Promise<T>,
    options?: TransactionOptions
  ): Promise<T> {
    return withTransaction(this.poolManager.getPool(), fn, options);
  }
}
