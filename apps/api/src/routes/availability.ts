import { Type } from 'typebox';
import type { AvailabilityDto, TableAvailabilityDto } from '@repo/shared';
import { hoursForDate, isIsoDate, MAX_BOOKING_MINUTES, SLOT_MINUTES } from '@repo/shared';
import { and, eq, gt, gte, lt } from 'drizzle-orm';
import { bookings, tables } from '../db/schema.ts';
import { AVAILABILITY_RESPONSE, ERROR_RESPONSE } from '../lib/schemas.ts';
import { loadClosuresBetween } from '../services/closures.ts';
import { START_GRACE_MS } from '../services/create-booking.ts';
import { MINUTE_MS, warsawInstantAt } from '../lib/time.ts';
import type { AppInstance } from '../app.ts';

export function availabilityRoutes(app: AppInstance) {
  app.get(
    '/api/availability',
    {
      schema: {
        querystring: Type.Object({
          date: Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' })
        }),
        response: { 200: AVAILABILITY_RESPONSE, '4xx': ERROR_RESPONSE }
      }
    },
    async (request, reply): Promise<AvailabilityDto> => {
      const { date } = request.query;
      if (!isIsoDate(date)) {
        return reply.code(400).send({ error: 'invalid_date' });
      }

      const { open, close } = hoursForDate(date, (await app.venueConfig.get()).hours);
      // close may be past midnight (25 = 01:00 the next morning)
      const dayStart = warsawInstantAt(date, open * 60);
      const dayEnd = warsawInstantAt(date, close * 60);
      const now = new Date();

      const [allTables, dayBookings, dayClosures] = await Promise.all([
        app.db.select().from(tables).orderBy(tables.id),
        app.db
          .select({
            tableId: bookings.tableId,
            startsAt: bookings.startsAt,
            endsAt: bookings.endsAt
          })
          .from(bookings)
          .where(
            and(
              eq(bookings.status, 'confirmed'),
              // Nothing longer than the longest booking can reach into the day
              // from before it: this lower bound lets the (status, starts_at)
              // index scan one day instead of all history
              gte(
                bookings.startsAt,
                new Date(dayStart.getTime() - MAX_BOOKING_MINUTES * MINUTE_MS)
              ),
              lt(bookings.startsAt, dayEnd),
              gt(bookings.endsAt, dayStart)
            )
          ),
        loadClosuresBetween(app.db, dayStart, dayEnd)
      ]);

      // Every half hour the club is open, the last one included: a booking
      // cannot start there (under the 1-hour minimum), but whether it is free
      // decides if a 1:30 fits before closing. The same for every spot, so
      // worked out once: turning a Warsaw wall time into an instant goes
      // through Intl, and doing it per spot per slot was most of this route.
      const lastStart = now.getTime() - START_GRACE_MS;
      const daySlots: { startMinute: number; from: number; to: number; inPast: boolean }[] = [];
      for (let startMinute = open * 60; startMinute < close * 60; startMinute += SLOT_MINUTES) {
        const from = warsawInstantAt(date, startMinute).getTime();
        daySlots.push({
          startMinute,
          from,
          to: from + SLOT_MINUTES * MINUTE_MS,
          inPast: from < lastStart
        });
      }
      const spanOf = (row: { startsAt: Date; endsAt: Date }) => ({
        from: row.startsAt.getTime(),
        to: row.endsAt.getTime()
      });

      const tableAvailability: TableAvailabilityDto[] = allTables.map(table => {
        const busy = dayBookings.filter(b => b.tableId === table.id).map(spanOf);
        const shut = dayClosures
          .filter(c => c.tableIds === null || c.tableIds.includes(table.id))
          .map(spanOf);
        const slots = daySlots.map(slot => {
          const overlaps = busy.some(b => b.from < slot.to && b.to > slot.from);
          const closed = shut.some(c => c.from < slot.to && c.to > slot.from);
          // `booked` = taken (staff can still log past-but-free slots today);
          // `available` also excludes past slots for the public wizard.
          return {
            startMinute: slot.startMinute,
            available: !overlaps && !slot.inPast && !closed,
            booked: overlaps,
            closed
          };
        });
        return { tableId: table.id, kind: table.kind, label: table.label, slots };
      });

      return { date, open, close, tables: tableAvailability };
    }
  );
}
