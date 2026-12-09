import { Type } from 'typebox';
import type { UserProfileDto } from '@repo/shared';
import { eq } from 'drizzle-orm';
import { bookings, tournamentRegistrations, users } from '../db/schema.ts';
import { normalizePhone } from '@repo/shared/phone';
import { clearUserCookies, setUserCookies } from '../lib/cookies.ts';
import { FailureLimiter } from '../lib/failure-limiter.ts';
import { pgErrorCode, UNIQUE_VIOLATION } from '../lib/errors.ts';
import { hashPassword, verifyPassword } from '../lib/passwords.ts';
import {
  AUTH_RESPONSE,
  ERROR_RESPONSE,
  PROFILE_RESPONSE,
  SPORT_CARD_TYPE
} from '../lib/schemas.ts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppInstance } from '../app.ts';

const CREDENTIALS = {
  phone: Type.String({ minLength: 5, maxLength: 25 }),
  password: Type.String({ minLength: 8, maxLength: 100 })
};

// Club cards are discontinued: the column survives in the DB, but nothing may
// set or read one any more.
const CARD_FIELDS = {
  sportCardType: Type.Optional(Type.Union([SPORT_CARD_TYPE, Type.Null()])),
  sportCardNumber: Type.Optional(Type.Union([Type.String({ maxLength: 40 }), Type.Null()]))
};

const REGISTER_BODY = Type.Object(
  {
    ...CREDENTIALS,
    name: Type.String({ minLength: 1, maxLength: 120 }),
    ...CARD_FIELDS
  },
  { additionalProperties: false }
);

const LOGIN_BODY = Type.Object(CREDENTIALS, { additionalProperties: false });

const UPDATE_BODY = Type.Object(
  {
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
    ...CARD_FIELDS
  },
  { additionalProperties: false }
);

// No minimum length: this is a check against the stored hash, not a new password
const DELETE_BODY = Type.Object(
  { password: Type.String({ minLength: 1, maxLength: 100 }) },
  { additionalProperties: false }
);

/** Store a blank (empty or whitespace-only) card field as null, so an
 *  untouched field a client submitted as '' never reads back as a real card. */
function blankToNull(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function toProfile(user: typeof users.$inferSelect): UserProfileDto {
  return {
    id: user.id,
    phone: user.phone,
    name: user.name,
    sportCardType: user.sportCardType,
    sportCardNumber: user.sportCardNumber
  };
}

/**
 * Wrong passwords per phone number before that account's login answers 429
 * for a while. The route's own limit is per address, which a guesser with
 * many addresses walks around; this one follows the account.
 */
const LOGIN_FAILURES_PER_WINDOW = 10;
const LOGIN_FAILURE_WINDOW_MS = 15 * 60_000;

export function authRoutes(app: AppInstance, authEnabled: boolean) {
  const loginFailures = new FailureLimiter(LOGIN_FAILURES_PER_WINDOW, LOGIN_FAILURE_WINDOW_MS);

  const guard = async (_request: FastifyRequest, reply: FastifyReply) => {
    if (!authEnabled) {
      return reply.code(503).send({ error: 'auth_disabled' });
    }
    return undefined;
  };

  app.post(
    '/api/auth/register',
    {
      preHandler: [guard, app.requireHuman('register')],
      // Password-touching endpoint: tighter than the global 100/min limit
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: {
        body: REGISTER_BODY,
        response: { 201: AUTH_RESPONSE, '4xx': ERROR_RESPONSE }
      }
    },
    async (request, reply) => {
      const { password, name, sportCardType, sportCardNumber } = request.body;
      const phone = normalizePhone(request.body.phone);
      if (phone === null) return reply.code(400).send({ error: 'invalid_phone' });
      // Spaces alone pass the schema's length check and saved an empty name
      if (name.trim() === '') return reply.code(422).send({ error: 'invalid_name' });

      // Check before hashing so an obvious duplicate doesn't pay the scrypt cost
      const [existing] = await app.db.select().from(users).where(eq(users.phone, phone));
      if (existing) return reply.code(409).send({ error: 'phone_taken' });

      const passwordHash = await hashPassword(password);

      let created;
      try {
        [created] = await app.db
          .insert(users)
          .values({
            phone,
            name: name.trim(),
            passwordHash,
            sportCardType: sportCardType ?? null,
            sportCardNumber: blankToNull(sportCardNumber)
          })
          .returning();
      } catch (err) {
        // Two concurrent registrations pass the SELECT then collide on the
        // UNIQUE(phone) index — report the loser as a duplicate, not a 500.
        if (pgErrorCode(err) === UNIQUE_VIOLATION) {
          return reply.code(409).send({ error: 'phone_taken' });
        }
        throw err;
      }
      if (!created) throw new Error('insert returned no row');

      const token = await reply.jwtSign({ sub: created.id });
      setUserCookies(reply, token, app.cookieSecure);
      // The token goes out only as the HttpOnly cookie: returning it in the
      // body too would hand any script running at login a 30-day credential
      return reply.code(201).send({ profile: toProfile(created) });
    }
  );

  app.post(
    '/api/auth/login',
    {
      preHandler: guard,
      // Throttle credential stuffing well under the global 100/min limit
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
      schema: { body: LOGIN_BODY, response: { 200: AUTH_RESPONSE, '4xx': ERROR_RESPONSE } }
    },
    async (request, reply) => {
      // Same normalization as registration, so any input format matches
      const normalized = normalizePhone(request.body.phone) ?? request.body.phone.trim();
      // Before the password is looked at, and the same for a number nobody
      // registered, so the answer tells a guesser nothing about either
      if (loginFailures.isBlocked(normalized)) {
        return reply.code(429).send({ error: 'rate_limited' });
      }
      const [user] = await app.db.select().from(users).where(eq(users.phone, normalized));
      // Verify against a dummy hash when the user is missing — uniform timing
      const check = user
        ? await verifyPassword(request.body.password, user.passwordHash)
        : (await hashPassword(request.body.password), { valid: false, needsRehash: false });
      if (!user || !check.valid) {
        loginFailures.fail(normalized);
        return reply.code(401).send({ error: 'invalid_credentials' });
      }
      loginFailures.reset(normalized);
      // The only moment the plain password is at hand: bring an old hash up to today's cost
      if (check.needsRehash) {
        await app.db
          .update(users)
          .set({ passwordHash: await hashPassword(request.body.password) })
          .where(eq(users.id, user.id));
      }

      const token = await reply.jwtSign({ sub: user.id });
      setUserCookies(reply, token, app.cookieSecure);
      return { profile: toProfile(user) };
    }
  );

  app.post(
    '/api/auth/logout',
    { schema: { response: { 200: Type.Object({ ok: Type.Boolean() }) } } },
    async (_request, reply) => {
      // Clearing the HttpOnly cookie must go through the server (JS can't).
      // Not gated on authEnabled — clearing cookies is always safe.
      clearUserCookies(reply, app.cookieSecure);
      return { ok: true };
    }
  );

  app.get(
    '/api/auth/me',
    {
      preHandler: guard,
      schema: { response: { 200: PROFILE_RESPONSE, '4xx': ERROR_RESPONSE } }
    },
    async (request, reply) => {
      const user = await app.authenticatedUser(request);
      if (!user) return reply.code(401).send({ error: 'unauthorized' });
      return toProfile(user);
    }
  );

  app.patch(
    '/api/auth/me',
    {
      preHandler: guard,
      schema: { body: UPDATE_BODY, response: { 200: PROFILE_RESPONSE, '4xx': ERROR_RESPONSE } }
    },
    async (request, reply) => {
      const user = await app.authenticatedUser(request);
      if (!user) return reply.code(401).send({ error: 'unauthorized' });

      const { name, sportCardType, sportCardNumber } = request.body;
      if (name !== undefined && name.trim() === '') {
        return reply.code(422).send({ error: 'invalid_name' });
      }
      const patch = {
        ...(name !== undefined ? { name: name.trim() } : {}),
        ...(sportCardType !== undefined ? { sportCardType } : {}),
        ...(sportCardNumber !== undefined ? { sportCardNumber: blankToNull(sportCardNumber) } : {})
      };
      // Nothing to change is not an error — and Drizzle refuses an empty `set`
      if (Object.keys(patch).length === 0) return toProfile(user);
      const [updated] = await app.db
        .update(users)
        .set(patch)
        .where(eq(users.id, user.id))
        .returning();
      if (!updated) return reply.code(404).send({ error: 'not_found' });
      return toProfile(updated);
    }
  );

  /**
   * Delete my account. Asks for the password again: the session cookie lives
   * for a month, and a phone left unlocked should not be enough to erase an
   * account for good.
   *
   * What goes is the account: the sign-in, the password hash, the saved card.
   * Bookings and tournament seats stay, as the reservations of a guest who
   * never registered — the club still expects those people at the table, and
   * the name and number on them were given for the reservation, not for the
   * account. Whoever made them keeps managing them with the booking's own
   * secret or finds them by phone.
   */
  app.delete(
    '/api/auth/me',
    {
      preHandler: guard,
      // As tight as sign-in: it is one more place to try a password
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
      schema: {
        body: DELETE_BODY,
        response: { 200: Type.Object({ ok: Type.Boolean() }), '4xx': ERROR_RESPONSE }
      }
    },
    async (request, reply) => {
      const user = await app.authenticatedUser(request);
      if (!user) return reply.code(401).send({ error: 'unauthorized' });
      // The same count as sign-in: wrong guesses here and there add up
      if (loginFailures.isBlocked(user.phone)) {
        return reply.code(429).send({ error: 'rate_limited' });
      }
      const check = await verifyPassword(request.body.password, user.passwordHash);
      if (!check.valid) {
        loginFailures.fail(user.phone);
        // Not a 401, which the web app reads as "the session is dead"
        return reply.code(403).send({ error: 'wrong_password' });
      }

      await app.db.transaction(async tx => {
        // Held to the end, so a booking made by this account at the same
        // moment waits and cannot slip in between the two steps below
        await tx.select({ id: users.id }).from(users).where(eq(users.id, user.id)).for('update');
        await tx.update(bookings).set({ userId: null }).where(eq(bookings.userId, user.id));
        await tx
          .update(tournamentRegistrations)
          .set({ userId: null })
          .where(eq(tournamentRegistrations.userId, user.id));
        await tx.delete(users).where(eq(users.id, user.id));
      });
      loginFailures.reset(user.phone);
      request.log.info('account deleted');
      clearUserCookies(reply, app.cookieSecure);
      return { ok: true };
    }
  );
}
