import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { loggedUrl, serializeError } from '../src/lib/log-serializers.ts';

test('a failed query is logged by its statement, never by the values bound to it', () => {
  const pgError = Object.assign(new Error('duplicate key value violates unique constraint'), {
    code: '23505',
    constraint: 'users_phone_unique',
    table: 'users',
    detail: 'Key (phone)=(+48600111222) already exists.',
    where: 'row with name Jan Kowalski'
  });
  const error = new DrizzleQueryError(
    'insert into "users" ("phone", "name") values ($1, $2)',
    ['+48600111222', 'Jan Kowalski'],
    pgError
  );

  const logged = serializeError(error);
  const written = JSON.stringify(logged);
  assert.equal(written.includes('+48600111222'), false);
  assert.equal(written.includes('Kowalski'), false);

  // What a person debugging it needs is all still there
  assert.equal(logged.type, 'DrizzleQueryError');
  assert.equal(logged.query, 'insert into "users" ("phone", "name") values ($1, $2)');
  assert.match(String(logged.stack), /^\s+at /);
  const cause = logged.cause as Record<string, unknown>;
  assert.equal(cause.code, '23505');
  assert.equal(cause.constraint, 'users_phone_unique');
  assert.equal(cause.table, 'users');
  assert.equal(cause.message, 'duplicate key value violates unique constraint');
});

test('any other error keeps its message, stack, code and cause', () => {
  const error = Object.assign(
    new Error('connect refused', { cause: new Error('socket hang up') }),
    {
      code: 'ECONNREFUSED',
      statusCode: 502
    }
  );
  const logged = serializeError(error);
  assert.equal(logged.message, 'connect refused');
  assert.equal(logged.code, 'ECONNREFUSED');
  assert.equal(logged.statusCode, 502);
  assert.match(String(logged.stack), /connect refused/);
  assert.equal((logged.cause as Record<string, unknown>).message, 'socket hang up');
  // Not an error: logged as it came
  assert.equal(serializeError('plain text' as unknown as Error), 'plain text');
});

test('an admin request is logged without its query, a public one with it', () => {
  assert.equal(
    loggedUrl('/api/admin/bookings?phone=%2B48600111222&status=confirmed'),
    '/api/admin/bookings'
  );
  assert.equal(loggedUrl('/api/admin/blacklist'), '/api/admin/blacklist');
  assert.equal(loggedUrl('/api/availability?date=2026-12-24'), '/api/availability?date=2026-12-24');
});
