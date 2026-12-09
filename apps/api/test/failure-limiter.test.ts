import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FailureLimiter } from '../src/lib/failure-limiter.ts';

const WINDOW = 60_000;

test('a key is blocked once it has failed `max` times, and only that key', () => {
  const limiter = new FailureLimiter(3, WINDOW);
  const now = 1_000_000;
  assert.equal(limiter.isBlocked('a', now), false);
  limiter.fail('a', now);
  limiter.fail('a', now + 1);
  assert.equal(limiter.isBlocked('a', now + 2), false);
  limiter.fail('a', now + 2);
  assert.equal(limiter.isBlocked('a', now + 3), true);
  assert.equal(limiter.isBlocked('b', now + 3), false);
});

test('the window is fixed: it ends a minute after the first failure, not the last', () => {
  const limiter = new FailureLimiter(2, WINDOW);
  const now = 1_000_000;
  limiter.fail('a', now);
  limiter.fail('a', now + WINDOW - 1);
  assert.equal(limiter.isBlocked('a', now + WINDOW - 1), true);
  // The late failure did not push the end out
  assert.equal(limiter.isBlocked('a', now + WINDOW), false);
  // …and the count starts again from nothing
  limiter.fail('a', now + WINDOW);
  assert.equal(limiter.isBlocked('a', now + WINDOW + 1), false);
});

test('a success clears the run of failures before it', () => {
  const limiter = new FailureLimiter(2, WINDOW);
  const now = 1_000_000;
  limiter.fail('a', now);
  limiter.reset('a');
  limiter.fail('a', now + 1);
  assert.equal(limiter.isBlocked('a', now + 2), false);
  limiter.fail('a', now + 2);
  assert.equal(limiter.isBlocked('a', now + 3), true);
  limiter.reset('a');
  assert.equal(limiter.isBlocked('a', now + 4), false);
});

test('a spray of keys cannot grow the table without bound, nor unblock a recent one', () => {
  const limiter = new FailureLimiter(1, WINDOW);
  const now = 1_000_000;
  // The oldest entry, then far more keys than the table keeps
  limiter.fail('first', now);
  for (let i = 0; i < 10_500; i++) limiter.fail(`spray-${i}`, now + 1);
  limiter.fail('last', now + 2);
  // The newest is still counted; the oldest gave up its place
  assert.equal(limiter.isBlocked('last', now + 3), true);
  assert.equal(limiter.isBlocked('first', now + 3), false);
  assert.equal(limiter.isBlocked('spray-10499', now + 3), true);
});
