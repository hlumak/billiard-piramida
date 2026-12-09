import {
  MAX_BOOKING_MINUTES,
  MIN_BOOKING_MINUTES,
  SLOT_MINUTES,
  type AvailabilityDto,
  type ClosedSpan,
  type TableAvailabilityDto
} from '@repo/shared';

/*
 * What the day's grid leaves free, for the "when" step: which starts to
 * offer, which to strike through, how long a stay each one allows.
 */

/**
 * Spots free for the whole chosen window: every half hour from `startMinute`
 * for `durationMinutes` must be available on the spot, not just the first.
 */
export function freeSpotIds(
  tables: AvailabilityDto['tables'],
  startMinute: number,
  durationMinutes: number
): Set<number> {
  const free = new Set<number>();
  const window = Array.from(
    { length: Math.ceil(durationMinutes / SLOT_MINUTES) },
    (_, i) => startMinute + i * SLOT_MINUTES
  );
  for (const table of tables) {
    const availableSlots = new Set(
      table.slots.filter(slot => slot.available).map(slot => slot.startMinute)
    );
    if (window.every(slot => availableSlots.has(slot))) free.add(table.tableId);
  }
  return free;
}

/** Every half hour a booking may start at: up to the last one an hour before closing. */
export function slotStarts(availability: AvailabilityDto): number[] {
  const starts: number[] = [];
  const last = availability.close * 60 - MIN_BOOKING_MINUTES;
  for (let start = availability.open * 60; start <= last; start += SLOT_MINUTES) {
    starts.push(start);
  }
  return starts;
}

/** Minutes free on one spot from `start`, counted in whole half hours. */
export function roomFrom(table: TableAvailabilityDto, start: number): number {
  const free = new Set(table.slots.filter(slot => slot.available).map(slot => slot.startMinute));
  let room = 0;
  while (free.has(start + room)) room += SLOT_MINUTES;
  return room;
}

/** Starts from which at least one spot is free for the shortest stay (an hour). */
export function freeStarts(availability: AvailabilityDto): number[] {
  return slotStarts(availability).filter(start =>
    availability.tables.some(table => roomFrom(table, start) >= MIN_BOOKING_MINUTES)
  );
}

/**
 * Half hours staff have closed for the whole club: every spot's slot is
 * closed. Read off the live grid rather than the venue config, which a
 * guest's tab may hold for a while — the grid is refreshed the moment a
 * closure is set.
 */
export function clubClosedSlots(availability: AvailabilityDto): number[] {
  const slots: number[] = [];
  if (availability.tables.length === 0) return slots;
  for (let slot = availability.open * 60; slot < availability.close * 60; slot += SLOT_MINUTES) {
    const closed = availability.tables.every(table =>
      table.slots.some(entry => entry.startMinute === slot && entry.closed)
    );
    if (closed) slots.push(slot);
  }
  return slots;
}

/** Starts whose shortest stay runs into a club closure: shown struck through, not dropped. */
export function clubClosedStarts(availability: AvailabilityDto, closedSlots: number[]): number[] {
  return slotStarts(availability).filter(start =>
    closedSlots.some(slot => slot >= start && slot < start + MIN_BOOKING_MINUTES)
  );
}

/**
 * Runs of consecutive closed half hours as spans of hours (closures are
 * whole hours), each with the reason staff gave for it.
 */
export function closedRuns(slots: number[], reasons: readonly ClosedSpan[]): ClosedSpan[] {
  const runs: ClosedSpan[] = [];
  for (const slot of slots) {
    const last = runs.at(-1);
    const from = slot / 60;
    const to = (slot + SLOT_MINUTES) / 60;
    if (last && last.to === from) last.to = to;
    else runs.push({ from, to, reason: null });
  }
  for (const run of runs) {
    run.reason = reasons.find(span => span.from < run.to && span.to > run.from)?.reason ?? null;
  }
  return runs;
}

/** Longest booking (in minutes) starting at `start` that at least one spot can host. */
export function longestFrom(availability: AvailabilityDto, start: number): number {
  let best = 0;
  for (const table of availability.tables) best = Math.max(best, roomFrom(table, start));
  return Math.min(best, MAX_BOOKING_MINUTES);
}
