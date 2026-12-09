import assert from 'node:assert';
import { Type } from 'typebox';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import {
  MAX_CLOSE_HOUR,
  MAX_SPOT_ID,
  MAX_TOURNAMENT_PLAYERS,
  isIsoDate,
  isSafeUrl,
  isTournamentEndHour
} from '@repo/shared';
import { normalizePhone } from '@repo/shared/phone';
import { and, asc, count, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import type { Db } from '../db/client.ts';
import {
  closures,
  tables,
  tournamentRegistrations,
  tournaments,
  tournamentTranslations
} from '../db/schema.ts';
import {
  ADMIN_TOURNAMENT_REGISTRATION_RESPONSE,
  ADMIN_TOURNAMENT_RESPONSE,
  ERROR_RESPONSE,
  INT_ID,
  LOCALE_SCHEMA,
  hasRepeatedLocale,
  TOURNAMENT_REGISTRATION_STATUS,
  TOURNAMENT_STATUS,
  UUID
} from '../lib/schemas.ts';
import { UNIQUE_VIOLATION, pgErrorCode } from '../lib/errors.ts';
import { insertWithFreeSlug, slugify } from '../lib/slug.ts';
import { syncTournamentClosure } from '../services/closures.ts';
import {
  STAFF_LOCALE,
  copyFor,
  seatCountsFor,
  toAdminTournamentDto
} from '../services/tournaments.ts';
import { announceClosures } from './admin-closures.ts';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type ClosureRow = typeof closures.$inferSelect;

const TRANSLATIONS_BODY = Type.Array(
  Type.Object(
    {
      locale: LOCALE_SCHEMA,
      title: Type.String({ minLength: 1, maxLength: 120 }),
      summary: Type.Optional(Type.Union([Type.String({ maxLength: 300 }), Type.Null()])),
      details: Type.Optional(Type.Union([Type.String({ maxLength: 4000 }), Type.Null()]))
    },
    { additionalProperties: false }
  ),
  { minItems: 1, maxItems: 3 }
);

/** Every nullable scalar takes the same shape: absent = leave alone, null = clear. */
const OPTIONAL_DATE = Type.Optional(
  Type.Union([Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' }), Type.Null()])
);
/**
 * An integer or null, as ONE schema with two types. Written as a union of an
 * integer schema and a null one, Fastify's validator (which coerces types)
 * tried the integer branch first and turned the null into 0: a start hour or
 * fee left blank was saved as 00:00 and "free". With null listed first, a real
 * 0 would have become null instead. One schema naming both types coerces
 * neither.
 */
const nullableInteger = (limits: { minimum: number; maximum: number }) =>
  Type.Unsafe<number | null>({ type: ['integer', 'null'], ...limits });

const OPTIONAL_HOUR = Type.Optional(nullableInteger({ minimum: 0, maximum: 23 }));
/** On the club day's scale: past 24 is the morning after, as with closing hours */
const OPTIONAL_END_HOUR = Type.Optional(nullableInteger({ minimum: 1, maximum: MAX_CLOSE_HOUR }));
/** The spots the tournament holds; an empty list holds none */
const OPTIONAL_TABLE_IDS = Type.Optional(
  Type.Array(Type.Integer({ minimum: 1, maximum: MAX_SPOT_ID }), {
    maxItems: 50,
    uniqueItems: true
  })
);
const OPTIONAL_FEE = Type.Optional(nullableInteger({ minimum: 0, maximum: 1_000_00 }));
const OPTIONAL_MAX_PLAYERS = Type.Optional(
  nullableInteger({ minimum: 2, maximum: MAX_TOURNAMENT_PLAYERS })
);
const OPTIONAL_MIN_PLAYERS = Type.Optional(
  Type.Integer({ minimum: 0, maximum: MAX_TOURNAMENT_PLAYERS })
);
const OPTIONAL_URL = Type.Optional(Type.Union([Type.String({ maxLength: 500 }), Type.Null()]));

const ID_PARAMS = Type.Object({ id: INT_ID });
const REGISTRATION_PARAMS = Type.Object({ id: INT_ID, registrationId: UUID });

/** Thrown inside a write's transaction so a refused row rolls back. */
class RefusedEdit extends Error {
  readonly code: string;
  readonly status: 409 | 422;
  constructor(code: string, status: 409 | 422 = 422) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

/** The pattern only checks the shape; '2027-02-31' would reach Postgres as a 500. */
function hasImpossibleDate(...values: (string | null | undefined)[]): boolean {
  return values.some(value => typeof value === 'string' && !isIsoDate(value));
}

/** Cross-field rules every stored tournament must satisfy; null when it does. */
function rowProblem(row: {
  startsOn: string | null;
  startHour: number | null;
  endHour: number | null;
  registrationDeadline: string | null;
  minPlayers: number;
  maxPlayers: number | null;
}): string | null {
  // An end needs a start to come after; one at or before it is a slip, and
  // with tables ticked it would close nothing
  if (row.endHour !== null) {
    if (row.startHour === null || !isTournamentEndHour(row.startHour, row.endHour)) {
      return 'end_before_start';
    }
  }
  // A dated tournament that shuts sign-ups after it starts is a data entry
  // slip, not something to discover once nobody can register.
  if (row.startsOn !== null && row.registrationDeadline !== null) {
    if (row.registrationDeadline > row.startsOn) return 'deadline_after_start';
  }
  if (row.maxPlayers !== null && row.minPlayers > row.maxPlayers) return 'min_above_max';
  return null;
}

/** Blank input clears the column; anything left is trimmed. */
function cleanText(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/** Spots that don't exist would close nothing and confuse the schedule. */
async function hasUnknownTable(db: Pick<Db, 'select'>, ids: number[] | undefined) {
  if (ids === undefined || ids.length === 0) return false;
  const known = new Set((await db.select({ id: tables.id }).from(tables)).map(t => t.id));
  return ids.some(id => !known.has(id));
}

/**
 * Writes, moves or drops the closure the tournament holds its tables with,
 * inside the tournament's own transaction: refused, and rolled back with the
 * edit, while bookings stand in the way. Labelled with the staff title.
 * Returns the closure rows to announce (as they were and as they are).
 */
async function syncClosureOf(tx: Tx, row: typeof tournaments.$inferSelect): Promise<ClosureRow[]> {
  const translations = await tx
    .select()
    .from(tournamentTranslations)
    .where(eq(tournamentTranslations.tournamentId, row.id));
  const title = copyFor(translations, STAFF_LOCALE)?.title ?? row.slug;
  const sync = await syncTournamentClosure(tx, row, title);
  if (!sync.ok) throw new RefusedEdit('closure_conflicts', 409);
  return [sync.before, sync.after].filter(closure => closure !== null);
}

const sortedIds = (ids: number[]) => [...ids].sort((a, b) => a - b);

/**
 * Staff-side tournaments: the announcement itself and the roster behind it.
 * Registered inside the admin plugin's guarded scope, so it inherits the
 * token check rather than repeating it.
 */
export const adminTournamentRoutes: FastifyPluginAsyncTypebox = async admin => {
  /** The DTO carries live seat counts, so every write re-reads them. */
  const loadAdminDto = async (id: number) => {
    const [row] = await admin.db.select().from(tournaments).where(eq(tournaments.id, id));
    if (!row) return null;
    const [translations, seats] = await Promise.all([
      admin.db
        .select()
        .from(tournamentTranslations)
        .where(eq(tournamentTranslations.tournamentId, id)),
      seatCountsFor(admin.db, [id])
    ]);
    return toAdminTournamentDto(row, translations, seats.get(id) ?? { confirmed: 0, pending: 0 });
  };

  admin.get(
    '/api/admin/tournaments',
    { schema: { response: { 200: Type.Array(ADMIN_TOURNAMENT_RESPONSE) } } },
    async () => {
      const rows = await admin.db.select().from(tournaments).orderBy(desc(tournaments.createdAt));
      if (rows.length === 0) return [];

      const ids = rows.map(row => row.id);
      const [translations, seats] = await Promise.all([
        admin.db
          .select()
          .from(tournamentTranslations)
          .where(inArray(tournamentTranslations.tournamentId, ids)),
        seatCountsFor(admin.db, ids)
      ]);

      return rows.map(row =>
        toAdminTournamentDto(row, translations, seats.get(row.id) ?? { confirmed: 0, pending: 0 })
      );
    }
  );

  admin.post(
    '/api/admin/tournaments',
    {
      schema: {
        body: Type.Object(
          {
            /** Omitted: derived from the English (or first) title */
            slug: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
            status: Type.Optional(TOURNAMENT_STATUS),
            startsOn: OPTIONAL_DATE,
            startHour: OPTIONAL_HOUR,
            endHour: OPTIONAL_END_HOUR,
            tableIds: OPTIONAL_TABLE_IDS,
            registrationDeadline: OPTIONAL_DATE,
            entryFeeGrosz: OPTIONAL_FEE,
            minPlayers: OPTIONAL_MIN_PLAYERS,
            maxPlayers: OPTIONAL_MAX_PLAYERS,
            imageUrl: OPTIONAL_URL,
            translations: TRANSLATIONS_BODY
          },
          { additionalProperties: false }
        ),
        response: { 201: ADMIN_TOURNAMENT_RESPONSE, '4xx': ERROR_RESPONSE }
      }
    },
    async (request, reply) => {
      const { status, startsOn, startHour, registrationDeadline, translations } = request.body;
      if (translations !== undefined && hasRepeatedLocale(translations)) {
        return reply.code(422).send({ error: 'duplicate_locale' });
      }
      const { endHour, tableIds, entryFeeGrosz, minPlayers, maxPlayers } = request.body;

      const imageUrl = cleanText(request.body.imageUrl) ?? null;
      if (imageUrl !== null && !isSafeUrl(imageUrl)) {
        return reply.code(422).send({ error: 'invalid_url' });
      }
      if (hasImpossibleDate(startsOn, registrationDeadline)) {
        return reply.code(422).send({ error: 'invalid_date' });
      }
      const problem = rowProblem({
        startsOn: startsOn ?? null,
        startHour: startHour ?? null,
        endHour: endHour ?? null,
        registrationDeadline: registrationDeadline ?? null,
        minPlayers: minPlayers ?? 0,
        maxPlayers: maxPlayers ?? null
      });
      if (problem !== null) return reply.code(422).send({ error: problem });
      if (await hasUnknownTable(admin.db, tableIds)) {
        return reply.code(422).send({ error: 'unknown_table' });
      }

      // An all-Cyrillic title slugifies to nothing; `slugify`'s fallback owns that
      const en = translations.find(t => t.locale === 'en');
      const titleForSlug = en?.title ?? translations[0]?.title ?? '';
      const base = slugify(request.body.slug ?? titleForSlug, 'tournament');

      let result: { created: typeof tournaments.$inferSelect; touched: ClosureRow[] };
      try {
        result = await admin.db.transaction(async tx => {
          // Unique slug: base, then base-2, base-3… (atomic, see insertWithFreeSlug)
          const row = await insertWithFreeSlug(base, async slug => {
            const [inserted] = await tx
              .insert(tournaments)
              .values({
                slug,
                imageUrl,
                ...(status !== undefined ? { status } : {}),
                ...(startsOn !== undefined ? { startsOn } : {}),
                ...(startHour !== undefined ? { startHour } : {}),
                ...(endHour !== undefined ? { endHour } : {}),
                ...(tableIds !== undefined ? { tableIds: sortedIds(tableIds) } : {}),
                ...(registrationDeadline !== undefined ? { registrationDeadline } : {}),
                ...(entryFeeGrosz !== undefined ? { entryFeeGrosz } : {}),
                ...(minPlayers !== undefined ? { minPlayers } : {}),
                ...(maxPlayers !== undefined ? { maxPlayers } : {})
              })
              .onConflictDoNothing({ target: tournaments.slug })
              .returning();
            return inserted;
          });
          assert(row, 'insert returned no row');

          await tx.insert(tournamentTranslations).values(
            translations.map(t => ({
              tournamentId: row.id,
              locale: t.locale,
              title: t.title.trim(),
              summary: cleanText(t.summary) ?? null,
              details: cleanText(t.details) ?? null
            }))
          );
          return { created: row, touched: await syncClosureOf(tx, row) };
        });
      } catch (err) {
        if (err instanceof RefusedEdit) return reply.code(err.status).send({ error: err.code });
        throw err;
      }
      const { created, touched } = result;
      if (touched.length > 0) announceClosures(admin, ...touched);

      const dto = await loadAdminDto(created.id);
      assert(dto, 'tournament vanished after insert');
      return reply.code(201).send(dto);
    }
  );

  admin.patch(
    '/api/admin/tournaments/:id',
    {
      schema: {
        params: ID_PARAMS,
        body: Type.Object(
          {
            status: Type.Optional(TOURNAMENT_STATUS),
            startsOn: OPTIONAL_DATE,
            startHour: OPTIONAL_HOUR,
            endHour: OPTIONAL_END_HOUR,
            tableIds: OPTIONAL_TABLE_IDS,
            registrationDeadline: OPTIONAL_DATE,
            entryFeeGrosz: OPTIONAL_FEE,
            minPlayers: OPTIONAL_MIN_PLAYERS,
            maxPlayers: OPTIONAL_MAX_PLAYERS,
            imageUrl: OPTIONAL_URL,
            translations: Type.Optional(TRANSLATIONS_BODY)
          },
          { additionalProperties: false }
        ),
        response: { 200: ADMIN_TOURNAMENT_RESPONSE, '4xx': ERROR_RESPONSE }
      }
    },
    async (request, reply) => {
      const { status, startsOn, startHour, registrationDeadline, translations } = request.body;
      if (translations !== undefined && hasRepeatedLocale(translations)) {
        return reply.code(422).send({ error: 'duplicate_locale' });
      }
      const { endHour, tableIds, entryFeeGrosz, minPlayers, maxPlayers } = request.body;

      if (hasImpossibleDate(startsOn, registrationDeadline)) {
        return reply.code(422).send({ error: 'invalid_date' });
      }
      if (await hasUnknownTable(admin.db, tableIds)) {
        return reply.code(422).send({ error: 'unknown_table' });
      }

      // undefined = leave the column alone, null = clear it
      const imageUrl = cleanText(request.body.imageUrl);
      if (typeof imageUrl === 'string' && !isSafeUrl(imageUrl)) {
        return reply.code(422).send({ error: 'invalid_url' });
      }

      const patch = {
        ...(status !== undefined ? { status } : {}),
        ...(startsOn !== undefined ? { startsOn } : {}),
        ...(startHour !== undefined ? { startHour } : {}),
        ...(endHour !== undefined ? { endHour } : {}),
        ...(tableIds !== undefined ? { tableIds: sortedIds(tableIds) } : {}),
        ...(registrationDeadline !== undefined ? { registrationDeadline } : {}),
        ...(entryFeeGrosz !== undefined ? { entryFeeGrosz } : {}),
        ...(minPlayers !== undefined ? { minPlayers } : {}),
        ...(maxPlayers !== undefined ? { maxPlayers } : {}),
        ...(imageUrl !== undefined ? { imageUrl } : {})
      };

      let updated: typeof tournaments.$inferSelect | null;
      let touched: ClosureRow[] = [];
      try {
        updated = await admin.db.transaction(async tx => {
          // A translations-only PATCH touches no tournaments column; Drizzle refuses
          // an empty `set`, so read the row instead of updating it (as with news).
          const [row] =
            Object.keys(patch).length > 0
              ? await tx
                  .update(tournaments)
                  .set(patch)
                  .where(eq(tournaments.id, request.params.id))
                  .returning()
              : await tx.select().from(tournaments).where(eq(tournaments.id, request.params.id));
          if (!row) return null;

          if (translations !== undefined && translations.length > 0) {
            // One statement for all three locales: `excluded` is the row Postgres
            // was about to insert, so the update reads each locale's own copy.
            await tx
              .insert(tournamentTranslations)
              .values(
                translations.map(t => ({
                  tournamentId: row.id,
                  locale: t.locale,
                  title: t.title.trim(),
                  summary: cleanText(t.summary) ?? null,
                  details: cleanText(t.details) ?? null
                }))
              )
              .onConflictDoUpdate({
                target: [tournamentTranslations.tournamentId, tournamentTranslations.locale],
                set: {
                  title: sql`excluded.title`,
                  summary: sql`excluded.summary`,
                  details: sql`excluded.details`
                }
              });
          }
          // Checked against the merged row, inside the transaction: a PATCH that
          // moves only one of two related fields must still be judged against
          // the other as it now stands — and a refusal must roll the edit back.
          const problem = rowProblem(row);
          if (problem !== null) throw new RefusedEdit(problem);
          // After the copy: the closure is labelled with the title as it now is
          touched = await syncClosureOf(tx, row);
          return row;
        });
      } catch (err) {
        if (err instanceof RefusedEdit) return reply.code(err.status).send({ error: err.code });
        throw err;
      }
      if (!updated) return reply.code(404).send({ error: 'not_found' });
      if (touched.length > 0) announceClosures(admin, ...touched);

      const dto = await loadAdminDto(updated.id);
      assert(dto, 'tournament vanished after update');
      return dto;
    }
  );

  admin.delete(
    '/api/admin/tournaments/:id',
    {
      schema: {
        params: ID_PARAMS,
        response: { 200: Type.Object({ deleted: Type.Boolean() }), '4xx': ERROR_RESPONSE }
      }
    },
    async (request, reply) => {
      // Registrations cascade, so a delete would silently take the roster with
      // it — refuse while anyone holds a seat and let staff cancel it instead.
      const [live] = await admin.db
        .select({ n: count() })
        .from(tournamentRegistrations)
        .where(
          and(
            eq(tournamentRegistrations.tournamentId, request.params.id),
            ne(tournamentRegistrations.status, 'cancelled')
          )
        );
      if ((live?.n ?? 0) > 0) return reply.code(409).send({ error: 'has_registrations' });

      // Its closure goes with it (on delete cascade): the tables open to guests
      const [held] = await admin.db
        .select()
        .from(closures)
        .where(eq(closures.tournamentId, request.params.id));
      const [deleted] = await admin.db
        .delete(tournaments)
        .where(eq(tournaments.id, request.params.id))
        .returning({ id: tournaments.id });
      if (!deleted) return reply.code(404).send({ error: 'not_found' });
      if (held) announceClosures(admin, held);
      return { deleted: true };
    }
  );

  admin.get(
    '/api/admin/tournaments/:id/registrations',
    {
      schema: {
        params: ID_PARAMS,
        querystring: Type.Object({ status: Type.Optional(TOURNAMENT_REGISTRATION_STATUS) }),
        response: { 200: Type.Array(ADMIN_TOURNAMENT_REGISTRATION_RESPONSE) }
      }
    },
    async request => {
      const filters = [eq(tournamentRegistrations.tournamentId, request.params.id)];
      if (request.query.status !== undefined) {
        filters.push(eq(tournamentRegistrations.status, request.query.status));
      }
      const rows = await admin.db
        .select()
        .from(tournamentRegistrations)
        .where(and(...filters))
        // Sign-up order is the queue: first in is first on the bracket
        .orderBy(asc(tournamentRegistrations.createdAt));

      return rows.map(row => ({
        id: row.id,
        tournamentId: row.tournamentId,
        name: row.name,
        phone: row.phone,
        status: row.status,
        userId: row.userId,
        createdAt: row.createdAt.toISOString()
      }));
    }
  );

  admin.post(
    '/api/admin/tournaments/:id/registrations',
    {
      schema: {
        params: ID_PARAMS,
        body: Type.Object(
          {
            name: Type.String({ minLength: 1, maxLength: 80 }),
            phone: Type.String({ minLength: 3, maxLength: 25 }),
            /** Walk-ins pay at the desk there and then, hence the default */
            status: Type.Optional(TOURNAMENT_REGISTRATION_STATUS)
          },
          { additionalProperties: false }
        ),
        response: { 201: ADMIN_TOURNAMENT_REGISTRATION_RESPONSE, '4xx': ERROR_RESPONSE }
      }
    },
    async (request, reply) => {
      const name = request.body.name.trim();
      if (name === '') return reply.code(422).send({ error: 'invalid_name' });
      const phone = normalizePhone(request.body.phone);
      if (phone === null) return reply.code(422).send({ error: 'invalid_phone' });

      const [tournament] = await admin.db
        .select({ id: tournaments.id })
        .from(tournaments)
        .where(eq(tournaments.id, request.params.id));
      if (!tournament) return reply.code(404).send({ error: 'not_found' });

      // Staff sign-ups bypass the deadline and the cap on purpose: someone
      // standing at the desk with the fee in hand outranks both.
      const status = request.body.status ?? 'confirmed';
      try {
        // A player whose seat was cancelled is signed up again on that same
        // row (one row per phone, by the unique index) — the public flow already
        // works this way; staff used to get already_registered instead
        const [row] = await admin.db
          .insert(tournamentRegistrations)
          .values({ tournamentId: tournament.id, name, phone, status })
          .onConflictDoUpdate({
            target: [tournamentRegistrations.tournamentId, tournamentRegistrations.phone],
            set: { name, status, createdAt: new Date() },
            setWhere: eq(tournamentRegistrations.status, 'cancelled')
          })
          .returning();
        // The conflict update only applies over a cancelled seat; a live one
        // comes back empty and is the duplicate it always was
        if (!row) return reply.code(409).send({ error: 'already_registered' });
        return reply.code(201).send({
          id: row.id,
          tournamentId: row.tournamentId,
          name: row.name,
          phone: row.phone,
          status: row.status,
          userId: row.userId,
          createdAt: row.createdAt.toISOString()
        });
      } catch (err) {
        if (pgErrorCode(err) === UNIQUE_VIOLATION) {
          return reply.code(409).send({ error: 'already_registered' });
        }
        throw err;
      }
    }
  );

  admin.patch(
    '/api/admin/tournaments/:id/registrations/:registrationId',
    {
      schema: {
        params: REGISTRATION_PARAMS,
        body: Type.Object(
          {
            status: Type.Optional(TOURNAMENT_REGISTRATION_STATUS),
            name: Type.Optional(Type.String({ minLength: 1, maxLength: 80 }))
          },
          { additionalProperties: false }
        ),
        response: { 200: ADMIN_TOURNAMENT_REGISTRATION_RESPONSE, '4xx': ERROR_RESPONSE }
      }
    },
    async (request, reply) => {
      const name = cleanText(request.body.name);
      if (name === null) return reply.code(422).send({ error: 'invalid_name' });

      const patch = {
        ...(request.body.status !== undefined ? { status: request.body.status } : {}),
        // A seat put back to pending is held from now, as when the player
        // signs up again themselves: a pending seat only counts for
        // PENDING_SEAT_HOLD_MS after createdAt, so one restored with its old
        // date showed on the roster while holding nothing
        ...(request.body.status === 'pending' ? { createdAt: new Date() } : {}),
        ...(name !== undefined ? { name } : {})
      };
      if (Object.keys(patch).length === 0) return reply.code(400).send({ error: 'empty_patch' });

      const [row] = await admin.db
        .update(tournamentRegistrations)
        .set(patch)
        .where(
          and(
            eq(tournamentRegistrations.id, request.params.registrationId),
            eq(tournamentRegistrations.tournamentId, request.params.id)
          )
        )
        .returning();
      if (!row) return reply.code(404).send({ error: 'not_found' });

      return {
        id: row.id,
        tournamentId: row.tournamentId,
        name: row.name,
        phone: row.phone,
        status: row.status,
        userId: row.userId,
        createdAt: row.createdAt.toISOString()
      };
    }
  );

  admin.delete(
    '/api/admin/tournaments/:id/registrations/:registrationId',
    {
      schema: {
        params: REGISTRATION_PARAMS,
        response: { 200: Type.Object({ deleted: Type.Boolean() }), '4xx': ERROR_RESPONSE }
      }
    },
    async (request, reply) => {
      const [deleted] = await admin.db
        .delete(tournamentRegistrations)
        .where(
          and(
            eq(tournamentRegistrations.id, request.params.registrationId),
            eq(tournamentRegistrations.tournamentId, request.params.id)
          )
        )
        .returning({ id: tournamentRegistrations.id });
      if (!deleted) return reply.code(404).send({ error: 'not_found' });
      return { deleted: true };
    }
  );
};
