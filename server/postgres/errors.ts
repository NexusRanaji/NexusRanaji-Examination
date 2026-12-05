export type PostgresSqlState =
  | '23505' // unique_violation
  | '23503' // foreign_key_violation
  | '23514' // check_violation
  | '22P02' // invalid_text_representation
  | '40001' // serialization_failure
  | '40P01' // deadlock_detected
  | string;

export interface AppDatabaseErrorOptions {
  code: string;
  httpStatus: number;
  message: string;
  pgCode?: string;
  retryable?: boolean;
  cause?: unknown;
}

/**
 * Normalized database error safe for API responses.
 * Preserves the underlying error in `cause` for internal diagnostics without exposing raw SQL or secrets.
 */
export class AppDatabaseError extends Error {
  public readonly code: string;
  public readonly httpStatus: number;
  public readonly pgCode?: string;
  public readonly retryable: boolean;
  public readonly cause?: unknown;

  constructor(options: AppDatabaseErrorOptions) {
    super(options.message);
    this.name = 'AppDatabaseError';
    this.code = options.code;
    this.httpStatus = options.httpStatus;
    this.pgCode = options.pgCode;
    this.retryable = Boolean(options.retryable);
    this.cause = options.cause;
  }
}

const CONNECTION_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  '08000', // connection_exception
  '08001', // sqlclient_unable_to_establish_sqlconnection
  '08003', // connection_does_not_exist
  '08006', // connection_failure
]);

export function isRetryableTransactionError(err: unknown): boolean {
  const code = (err as any)?.code || (err as any)?.pgCode;
  return code === '40001' || code === '40P01';
}

export function mapPostgresError(err: unknown): AppDatabaseError {
  if (err instanceof AppDatabaseError) {
    return err;
  }

  const rawCode = String((err as any)?.code || '');

  switch (rawCode) {
    case '23505':
      return new AppDatabaseError({
        code: 'DB_UNIQUE_VIOLATION',
        httpStatus: 409,
        message: 'A conflicting record already exists.',
        pgCode: rawCode,
        retryable: false,
        cause: err,
      });
    case '23503':
      return new AppDatabaseError({
        code: 'DB_FOREIGN_KEY_VIOLATION',
        httpStatus: 400,
        message: 'Referenced academic or user record does not exist.',
        pgCode: rawCode,
        retryable: false,
        cause: err,
      });
    case '23514':
      return new AppDatabaseError({
        code: 'DB_CHECK_VIOLATION',
        httpStatus: 400,
        message: 'Submitted values violate database integrity rules.',
        pgCode: rawCode,
        retryable: false,
        cause: err,
      });
    case '22P02':
      return new AppDatabaseError({
        code: 'DB_INVALID_INPUT_SYNTAX',
        httpStatus: 400,
        message: 'Invalid data format for database field.',
        pgCode: rawCode,
        retryable: false,
        cause: err,
      });
    case '40001':
      return new AppDatabaseError({
        code: 'DB_SERIALIZATION_CONFLICT',
        httpStatus: 409,
        message: 'Concurrent transaction conflict occurred. Please retry.',
        pgCode: rawCode,
        retryable: true,
        cause: err,
      });
    case '40P01':
      return new AppDatabaseError({
        code: 'DB_DEADLOCK_DETECTED',
        httpStatus: 409,
        message: 'Concurrent lock conflict occurred. Please retry.',
        pgCode: rawCode,
        retryable: true,
        cause: err,
      });
    default:
      if (CONNECTION_ERROR_CODES.has(rawCode)) {
        return new AppDatabaseError({
          code: 'DB_CONNECTION_UNAVAILABLE',
          httpStatus: 503,
          message: 'Database service is temporarily unavailable.',
          pgCode: rawCode,
          retryable: false,
          cause: err,
        });
      }
      return new AppDatabaseError({
        code: 'DB_INTERNAL_ERROR',
        httpStatus: 500,
        message: 'An unexpected database error occurred.',
        pgCode: rawCode || undefined,
        retryable: false,
        cause: err,
      });
  }
}
