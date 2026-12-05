import pg from 'pg';
import { isRetryableTransactionError } from './errors.ts';
import { PoolLike } from './pool.ts';

export interface TransactionOptions {
  isolationLevel?: 'READ COMMITTED' | 'SERIALIZABLE';
  retryOnSerializationFailure?: boolean;
  maxRetries?: number;
}

/**
 * Executes a callback inside an atomic PostgreSQL transaction.
 * Guarantees client.release() and preserves the original error if ROLLBACK also fails.
 * Retries are strictly opt-in, bounded, limited to SQLSTATE 40001/40P01, and never run after COMMIT is attempted.
 */
export async function withTransaction<T>(
  pool: PoolLike,
  fn: (client: pg.PoolClient) => Promise<T>,
  options: TransactionOptions = {}
): Promise<T> {
  const allowRetry = options.retryOnSerializationFailure === true;
  const maxRetries = allowRetry ? Math.min(3, Math.max(0, options.maxRetries ?? 2)) : 0;
  const beginSql =
    options.isolationLevel === 'SERIALIZABLE' ? 'BEGIN ISOLATION LEVEL SERIALIZABLE' : 'BEGIN';

  let attempt = 0;
  while (true) {
    let client: pg.PoolClient | null = null;
    let commitAttempted = false;

    try {
      client = await pool.connect();
      await client.query(beginSql);
      const result = await fn(client);
      commitAttempted = true;
      await client.query('COMMIT');
      return result;
    } catch (err) {
      if (client) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Preserve original error without masking it with rollback failure
        }
      }

      if (allowRetry && !commitAttempted && attempt < maxRetries && isRetryableTransactionError(err)) {
        attempt++;
        continue;
      }
      throw err;
    } finally {
      if (client) {
        client.release();
      }
    }
  }
}
