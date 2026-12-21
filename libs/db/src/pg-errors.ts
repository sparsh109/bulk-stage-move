/** SQLSTATE codes this system reacts to. https://www.postgresql.org/docs/current/errcodes-appendix.html */
export const PG = {
  UNIQUE_VIOLATION: '23505',
  LOCK_NOT_AVAILABLE: '55P03', // lock_timeout
  QUERY_CANCELED: '57014', // statement_timeout
  DEADLOCK_DETECTED: '40P01',
  SERIALIZATION_FAILURE: '40001',
  ADMIN_SHUTDOWN: '57P01',
  CANNOT_CONNECT_NOW: '57P03',
} as const;

export function pgCode(e: unknown): string | undefined {
  return typeof e === 'object' && e !== null && 'code' in e
    ? String((e as { code: unknown }).code)
    : undefined;
}

const TRANSIENT_SQLSTATES = new Set<string>([
  PG.LOCK_NOT_AVAILABLE,
  PG.QUERY_CANCELED,
  PG.DEADLOCK_DETECTED,
  PG.SERIALIZATION_FAILURE,
  PG.ADMIN_SHUTDOWN,
  PG.CANNOT_CONNECT_NOW,
]);
const TRANSIENT_NODE_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND']);

/**
 * Errors worth retrying the same batch for: lock/statement timeouts, deadlocks, serialization failures and
 * lost connections. Anything else (constraint violations, bad data, bugs) is not retried in place.
 */
export function isTransient(e: unknown): boolean {
  const code = pgCode(e);
  if (code && (TRANSIENT_SQLSTATES.has(code) || code.startsWith('08') || TRANSIENT_NODE_CODES.has(code))) {
    return true; // class 08 = connection exception
  }
  const msg = e instanceof Error ? e.message : '';
  return /Connection terminated|connection timeout|Client has encountered a connection error/i.test(msg);
}
