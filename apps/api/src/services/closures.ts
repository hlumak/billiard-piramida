import {
  addDays,
  isIsoDate,
  MAX_BOOKING_MINUTES,
  MAX_CLOSURE_DAYS,
  tournamentClosureRange,
  tournamentHoldsTables,
  type ClosureConflictDto,
  type ClosureDto,
  type IsoDate
} from '@repo/shared';
import { and, asc, eq, gt, gte, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import type { Db } from '../db/client.ts';
import { bookings, closures, type tournaments } from '../db/schema.ts';
import { MINUTE_MS, warsawDateOf, warsawHourOf, warsawInstant } from '../lib/time.ts';

/**
 * One advisory lock keys "the closures": a closure write holds it exclusively
 * while it checks for bookings in its way, and every booking write holds it
 * shared while it checks for closures. Either the booking sees the closure
 * or the closure sees the booking — never neither. Bookings share it, so they
 * still never wait for one another.
 */
const CLOSURES_LOCK_KEY = 0x636c6f73; // "clos"

type Tx = Pick<Db, 'select' | 'execute'>;

export async function lockClosuresShared(tx: Tx): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock_shared(${CLOSURES_LOCK_KEY})`);
}

export async function lockClosuresExclusive(tx: Tx): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(${CLOSURES_LOCK_KEY})`);
}

/** Closures covering this spot: its own and the whole club's. */
function coversTable(tableId: number): SQL | undefined {
  return or(isNull(closures.tableIds), sql`${tableId} = any(${closures.tableIds})`);
}

/**
 * Whether a closure takes any of [startsAt, endsAt) on this spot. Call inside
 * the transaction that writes the booking; it takes the shared lock itself.
 */
export async function isClosedFor(
  tx: Tx,
  tableId: number,
  startsAt: Date,
  endsAt: Date
): Promise<boolean> {
  await lockClosuresShared(tx);
  const [hit] = await tx
    .select({ id: closures.id })
    .from(closures)
    .where(and(lt(closures.startsAt, endsAt), gt(closures.endsAt, startsAt), coversTable(tableId)))
    .limit(1);
  return hit !== undefined;
}

export type ClosureRow = typeof closures.$inferSelect;

export function toClosureDto(row: ClosureRow): ClosureDto {
  return {
    id: row.id,
    startDate: warsawDateOf(row.startsAt),
    startHour: warsawHourOf(row.startsAt),
    endDate: warsawDateOf(row.endsAt),
    endHour: warsawHourOf(row.endsAt),
    tableIds: row.tableIds,
    reason: row.reason,
    tournamentId: row.tournamentId
  };
}

/** Closures not over yet, soonest first; `clubOnly` leaves out single spots. */
export async function loadUpcomingClosures(
  db: Pick<Db, 'select'>,
  { clubOnly }: { clubOnly: boolean }
): Promise<ClosureRow[]> {
  return db
    .select()
    .from(closures)
    .where(and(gt(closures.endsAt, new Date()), clubOnly ? isNull(closures.tableIds) : undefined))
    .orderBy(asc(closures.startsAt));
}

/** Closures reaching into [from, to), for one day's grid. */
export async function loadClosuresBetween(
  db: Pick<Db, 'select'>,
  from: Date,
  to: Date
): Promise<ClosureRow[]> {
  return db
    .select()
    .from(closures)
    .where(and(lt(closures.startsAt, to), gt(closures.endsAt, from)));
}

/**
 * Confirmed bookings a closure of [startsAt, endsAt) on these spots (null:
 * all) would land on. Ones already over do not count: closing the rest of an
 * evening must not trip over the games played before it.
 */
export async function findClosureConflicts(
  db: Pick<Db, 'select'>,
  startsAt: Date,
  endsAt: Date,
  tableIds: number[] | null
): Promise<ClosureConflictDto[]> {
  const now = new Date();
  // A booking still running at `from` started no earlier than the longest
  // booking before it: the bound that lets the (status, starts_at) index
  // skip the club's whole history, as in the availability query
  const from = Math.max(startsAt.getTime(), now.getTime());
  const rows = await db
    .select({
      bookingId: bookings.id,
      tableId: bookings.tableId,
      customerName: bookings.customerName,
      customerPhone: bookings.customerPhone,
      startsAt: bookings.startsAt,
      endsAt: bookings.endsAt
    })
    .from(bookings)
    .where(
      and(
        eq(bookings.status, 'confirmed'),
        gte(bookings.startsAt, new Date(from - MAX_BOOKING_MINUTES * MINUTE_MS)),
        lt(bookings.startsAt, endsAt),
        gt(bookings.endsAt, startsAt),
        gt(bookings.endsAt, now),
        tableIds === null ? undefined : inArray(bookings.tableId, tableIds)
      )
    )
    .orderBy(asc(bookings.startsAt), asc(bookings.tableId));
  return rows.map(row => ({
    bookingId: row.bookingId,
    tableId: row.tableId,
    customerName: row.customerName,
    customerPhone: row.customerPhone,
    startsAt: row.startsAt.toISOString(),
    endsAt: row.endsAt.toISOString()
  }));
}

/**
 * The venue dates [startsAt, endsAt) touches, for the live-availability ping.
 * Capped: a closure is at most MAX_CLOSURE_DAYS long, and nobody watches a
 * grid further out than that.
 */
export function datesTouched(startsAt: Date, endsAt: Date): IsoDate[] {
  const last = warsawDateOf(new Date(endsAt.getTime() - 1));
  const dates: IsoDate[] = [];
  // From the day before: a closure in the small hours may fall on its late night
  for (let day = addDays(warsawDateOf(startsAt), -1); day <= last; day = addDays(day, 1)) {
    dates.push(day);
    if (dates.length > MAX_CLOSURE_DAYS + 1) break;
  }
  return dates;
}

type Writer = Pick<Db, 'select' | 'execute' | 'insert' | 'update' | 'delete'>;

export type TournamentClosureSync =
  /** The closure as it was and as it now is, either null: what to announce */
  | { ok: true; before: ClosureRow | null; after: ClosureRow | null }
  | { ok: false; conflicts: ClosureConflictDto[] };

/**
 * Brings the closure a tournament holds in line with the tournament as it now
 * stands: written when it gets its day, hours and tables, moved with them,
 * removed when it loses one of them, goes back to draft or is cancelled. Call
 * inside the transaction that writes the tournament, so a refusal rolls the
 * edit back; it takes the exclusive lock itself. Like a closure entered by
 * hand, it refuses while confirmed bookings stand in the way, and writes
 * nothing then. `reason` is what the staff schedule shows on the hatching.
 */
export async function syncTournamentClosure(
  tx: Writer,
  tournament: Pick<
    typeof tournaments.$inferSelect,
    'id' | 'status' | 'startsOn' | 'startHour' | 'endHour' | 'tableIds'
  >,
  reason: string
): Promise<TournamentClosureSync> {
  await lockClosuresExclusive(tx);
  const [before = null] = await tx
    .select()
    .from(closures)
    .where(eq(closures.tournamentId, tournament.id));

  const startsOn =
    tournament.startsOn !== null && isIsoDate(tournament.startsOn) ? tournament.startsOn : null;
  const range = tournamentClosureRange({ ...tournament, startsOn });
  if (
    range === null ||
    tournament.tableIds.length === 0 ||
    !tournamentHoldsTables(tournament.status)
  ) {
    if (before !== null) await tx.delete(closures).where(eq(closures.id, before.id));
    return { ok: true, before, after: null };
  }

  const values = {
    startsAt: warsawInstant(range.startDate, range.startHour),
    endsAt: warsawInstant(range.endDate, range.endHour),
    tableIds: [...tournament.tableIds].sort((a, b) => a - b),
    reason,
    tournamentId: tournament.id
  };
  // Only ever bookings not over yet: a tournament played last week can still
  // have its copy fixed without tripping over the games around it
  const conflicts = await findClosureConflicts(tx, values.startsAt, values.endsAt, values.tableIds);
  if (conflicts.length > 0) return { ok: false, conflicts };

  const [after] =
    before === null
      ? await tx.insert(closures).values(values).returning()
      : await tx.update(closures).set(values).where(eq(closures.id, before.id)).returning();
  if (!after) throw new Error('tournament closure write returned no row');
  return { ok: true, before, after };
}
