import { SLOT_MINUTES, type BookingDto, type ClosedSpan, type WeeklyHours } from '@repo/shared';
import { bookingMinutes } from '../../lib/format';

/*
 * The day grid of the staff schedule as data: which booking covers each half
 * hour of each spot, and each spot's row as the cells drawn for it.
 */

/** (tableId, slot start) → the confirmed booking covering that half hour.
 *  Bookings sit on the half-hour grid, on their club day: a late night's
 *  run past midnight as 1440 and up (see bookingMinutes). */
export function occupancyOf(bookings: BookingDto[], hours: WeeklyHours): Map<string, BookingDto> {
  const map = new Map<string, BookingDto>();
  for (const booking of bookings) {
    const { start, end } = bookingMinutes(booking, hours);
    for (let t = start; t < end; t += SLOT_MINUTES) {
      map.set(`${booking.tableId}:${t}`, booking);
    }
  }
  return map;
}

export type RowCell =
  | { kind: 'booking'; minute: number; span: number; booking: BookingDto }
  | { kind: 'closed'; minute: number; span: number; reason: string | null }
  | { kind: 'free'; minute: number };

/** One spot's day, left to right: each booking and each closed stretch as a
 *  single cell spanning its half hours, every other half hour a cell of its
 *  own. `open`/`close` are whole hours, spans are counted in half hours. */
export function rowCells(
  spotId: number,
  open: number,
  close: number,
  occupancy: Map<string, BookingDto>,
  closed: ClosedSpan[],
  hours: WeeklyHours
): RowCell[] {
  const gridEnd = close * 60;
  // Closures are whole hours
  const closureAt = (minute: number) =>
    closed.find(span => span.from * 60 <= minute && minute < span.to * 60);
  const cells: RowCell[] = [];
  for (let minute = open * 60; minute < gridEnd;) {
    const booking = occupancy.get(`${spotId}:${minute}`);
    const run = booking ? undefined : closureAt(minute);
    if (booking) {
      const end = bookingMinutes(booking, hours).end;
      // A booking can outlast the grid when staff have since moved closing
      // time earlier: clamp, or it would push every following row out of place
      const span = (Math.min(end, gridEnd) - minute) / SLOT_MINUTES;
      cells.push({ kind: 'booking', minute, span, booking });
      minute = end;
    } else if (run) {
      // Up to the end of the closure, the grid, or a booking, whichever comes first
      let end = minute + SLOT_MINUTES;
      while (end < gridEnd && closureAt(end) && !occupancy.has(`${spotId}:${end}`)) {
        end += SLOT_MINUTES;
      }
      cells.push({
        kind: 'closed',
        minute,
        span: (end - minute) / SLOT_MINUTES,
        reason: run.reason
      });
      minute = end;
    } else {
      cells.push({ kind: 'free', minute });
      minute += SLOT_MINUTES;
    }
  }
  return cells;
}
