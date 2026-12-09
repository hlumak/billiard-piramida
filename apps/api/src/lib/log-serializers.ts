import type { FastifyRequest } from 'fastify';

/**
 * What the request log keeps of an error and of a request. The logs sit in
 * docker's json files and in backups of the server, read by whoever debugs
 * it: they get what went wrong, not the guests' names and numbers.
 */

/** Deep enough for "query failed ← pg error ← socket error". */
const MAX_CAUSE_DEPTH = 3;

/**
 * The fields of an error worth keeping, by name. Everything else an error
 * carries is dropped: pg's `detail` and `where` quote the row's values
 * ("Key (phone)=(+48…) already exists"), which is exactly what must stay out.
 */
const KEPT_FIELDS = [
  'code',
  'statusCode',
  'severity',
  'schema',
  'table',
  'column',
  'constraint',
  'routine',
  'syscall',
  'errno'
] as const;

/** Drizzle's error for a failed statement: its message is the SQL plus every bound value. */
function isQueryError(error: Error): error is Error & { query: string } {
  return 'params' in error && 'query' in error && typeof error.query === 'string';
}

/** The frames of a stack without its first lines, which repeat the message. */
function framesOf(stack: string | undefined): string | undefined {
  return stack
    ?.split('\n')
    .filter(line => /^\s+at /.test(line))
    .join('\n');
}

interface LoggedError {
  type: string;
  message: string;
  stack: string;
  [field: string]: unknown;
}

function describe(error: Error, depth: number): LoggedError {
  const failedQuery = isQueryError(error);
  const described: LoggedError = {
    type: error.name,
    // The statement with its $1, $2 placeholders says which query; the values
    // bound to them are the guests' data
    message: failedQuery ? 'Failed query' : error.message,
    ...(failedQuery ? { query: error.query } : {}),
    stack: (failedQuery ? framesOf(error.stack) : error.stack) ?? ''
  };
  const fields = error as unknown as Record<string, unknown>;
  for (const field of KEPT_FIELDS) {
    const value = fields[field];
    if (typeof value === 'string' || typeof value === 'number') described[field] = value;
  }
  if (error.cause instanceof Error && depth < MAX_CAUSE_DEPTH) {
    described.cause = describe(error.cause, depth + 1);
  }
  return described;
}

/** Pino hands this whatever was logged as `err`, which is not always an error. */
export function serializeError(error: Error): LoggedError {
  return error instanceof Error ? describe(error, 0) : error;
}

/**
 * Staff look guests up by phone (`?phone=` on the bookings and customers
 * lists), so an admin request is logged by its path alone. Public requests
 * keep their query: it is a date or a page, and it is what gets debugged.
 */
export function loggedUrl(url: string): string {
  if (!url.startsWith('/api/admin/')) return url;
  const query = url.indexOf('?');
  return query === -1 ? url : url.slice(0, query);
}

export function serializeRequest(request: FastifyRequest) {
  const remotePort = request.socket?.remotePort;
  return {
    method: request.method,
    url: loggedUrl(request.url),
    host: request.host,
    remoteAddress: request.ip,
    ...(remotePort === undefined ? {} : { remotePort })
  };
}
