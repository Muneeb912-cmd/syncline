// Errors. Checked by `name` and `code`, not `instanceof`, so they still work when an app ends up
// with two copies of the package.

export type SyncErrorCode =
  /** Could not reach the server. */
  | 'NETWORK'
  /** Server says: try again later (429 or 5xx). */
  | 'RETRY'
  /** Credentials missing or expired (401/403). */
  | 'AUTH'
  /** Cursor too old; a snapshot is needed (409). */
  | 'RESET_REQUIRED'
  /** App or protocol version no longer supported (426). */
  | 'UPGRADE_REQUIRED'
  /** Request too large (413). */
  | 'TOO_LARGE'
  /** The server answered something that does not follow the protocol, or rejected our request as malformed (400). */
  | 'BAD_RESPONSE'
  /** A local write was invalid: bad fields, unknown collection, missing record. */
  | 'INVALID'
  | 'NOT_FOUND'
  /** The engine is closed or not opened. */
  | 'CLOSED';

export interface SyncError extends Error {
  name: 'SyncError';
  code: SyncErrorCode;
  /** For RETRY: how long the server asked us to wait. */
  retryAfterMs?: number;
}

export function syncError(code: SyncErrorCode, message: string, retryAfterMs?: number): SyncError {
  const err = new Error(message) as SyncError;
  err.name = 'SyncError';
  err.code = code;
  if (retryAfterMs !== undefined) err.retryAfterMs = retryAfterMs;
  return err;
}

export function isSyncError(value: unknown): value is SyncError {
  return value instanceof Error && value.name === 'SyncError' && typeof (value as SyncError).code === 'string';
}
