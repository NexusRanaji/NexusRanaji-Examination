import express from 'express';
import { AppDatabaseError } from '../postgres/errors.ts';

/**
 * Safely maps AppDatabaseError or unexpected PostgreSQL errors to HTTP responses
 * without leaking raw SQL, connection strings, or stack traces.
 */
export function sendPgRouteError(res: express.Response, err: unknown): express.Response {
  if (err instanceof AppDatabaseError) {
    return res.status(err.httpStatus).json({
      error: err.message,
      code: err.code,
    });
  }
  return res.status(500).json({
    error: 'Internal database error.',
    code: 'DB_INTERNAL_ERROR',
  });
}
