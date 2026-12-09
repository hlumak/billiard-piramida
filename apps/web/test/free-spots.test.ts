import { expect, test } from 'vitest';
import { MAX_BOOKING_MINUTES, type AvailabilityDto } from '@repo/shared';
import {
  closedRuns,
  clubClosedSlots,
  clubClosedStarts,
  freeSpotIds,
  freeStarts,
  longestFrom,
  roomFrom,
  slotStarts
} from '../src/components/wizard/free-spots';

/** Half-hour slots 16:00 … 20:30 (a 16–21 day); `free` lists the free ones as hours, 17.5 = 17:30. */
const slots = (free: number[]) =>
  [16, 16.5, 17, 17.5, 18, 18.5, 19, 19.5, 20, 20.5].map(hour => ({
    startMinute: hour * 60,
    available: free.includes(hour),
    booked: !free.includes(hour),
    closed: false
  }));

const allDay = [16, 16.5, 17, 17.5, 18, 18.5, 19, 19.5, 20, 20.5];
const tables: AvailabilityDto['tables'] = [
  { tableId: 1, label: '1', kind: 'billiard', slots: slots(allDay) },
  // Free 17:00–18:30, taken from 18:30: fine for an hour or 1:30, not for two
  {
    tableId: 2,
    label: '2',
    kind: 'billiard',
    slots: slots([16, 16.5, 17, 17.5, 18, 19.5, 20, 20.5])
  },
  { tableId: 6, label: '1', kind: 'darts', slots: slots([]) }
];

test('a spot is free only when every half hour of the window is', () => {
  expect([...freeSpotIds(tables, 17 * 60, 60)]).toEqual([1, 2]);
  expect([...freeSpotIds(tables, 17 * 60, 90)]).toEqual([1, 2]);
  expect([...freeSpotIds(tables, 17 * 60, 120)]).toEqual([1]);
  // From the half hour as well
  expect([...freeSpotIds(tables, 17 * 60 + 30, 60)]).toEqual([1, 2]);
  expect([...freeSpotIds(tables, 17 * 60 + 30, 90)]).toEqual([1]);
});

test('a window running past the published hours fits nowhere', () => {
  expect(freeSpotIds(tables, 20 * 60, 90).size).toBe(0);
  expect([...freeSpotIds(tables, 20 * 60, 60)]).toEqual([1, 2]);
});

/* The "when" step: which starts to offer and how long a stay each allows. */

const day = (overrides: Partial<AvailabilityDto> = {}): AvailabilityDto => ({
  date: '2026-12-05',
  open: 16,
  close: 21,
  tables,
  ...overrides
});

test('a booking may start every half hour up to an hour before closing', () => {
  expect(slotStarts(day()).map(minute => minute / 60)).toEqual([
    16, 16.5, 17, 17.5, 18, 18.5, 19, 19.5, 20
  ]);
});

test('the room from a start is counted in unbroken free half hours', () => {
  const second = tables[1]!;
  expect(roomFrom(second, 16 * 60)).toBe(150); // 16:00–18:30
  expect(roomFrom(second, 18 * 60)).toBe(30);
  expect(roomFrom(second, 18 * 60 + 30)).toBe(0);
  expect(roomFrom(second, 19 * 60 + 30)).toBe(90); // to closing
});

test('a start is offered when some spot is free for an hour from it', () => {
  // Only table 2: free to 18:30 and again from 19:30
  const only = day({ tables: [tables[1]!] });
  expect(freeStarts(only).map(minute => minute / 60)).toEqual([16, 16.5, 17, 17.5, 19.5, 20]);
  // With table 1 free all day every start is on offer
  expect(freeStarts(day())).toEqual(slotStarts(day()));
});

test('the longest stay is the best any one spot allows, up to the cap', () => {
  const only = day({ tables: [tables[1]!] });
  expect(longestFrom(only, 17 * 60)).toBe(90);
  expect(longestFrom(day(), 17 * 60)).toBe(240); // table 1, to closing
  // A long day: no further than the longest booking allowed
  const allFree = (from: number, to: number) => {
    const all = [];
    for (let minute = from * 60; minute < to * 60; minute += 30) {
      all.push({ startMinute: minute, available: true, booked: false, closed: false });
    }
    return all;
  };
  const long = day({
    open: 10,
    close: 24,
    tables: [{ tableId: 1, label: '1', kind: 'billiard', slots: allFree(10, 24) }]
  });
  expect(longestFrom(long, 10 * 60)).toBe(MAX_BOOKING_MINUTES);
});

test('the club is closed for a half hour only when every spot is', () => {
  const closedAt = (hours: number[]) =>
    slots(allDay).map(slot => {
      const closed = hours.includes(slot.startMinute / 60);
      return { startMinute: slot.startMinute, available: !closed, booked: false, closed };
    });
  const closedDay = day({
    tables: [
      { tableId: 1, label: '1', kind: 'billiard', slots: closedAt([19, 19.5, 20, 20.5]) },
      // This one is closed an hour longer: that hour is the table's, not the club's
      { tableId: 2, label: '2', kind: 'billiard', slots: closedAt([18, 18.5, 19, 19.5, 20, 20.5]) }
    ]
  });
  const closedSlots = clubClosedSlots(closedDay);
  expect(closedSlots.map(minute => minute / 60)).toEqual([19, 19.5, 20, 20.5]);
  // A start is struck through when its first hour runs into the closure
  expect(clubClosedStarts(closedDay, closedSlots).map(minute => minute / 60)).toEqual([
    18.5, 19, 19.5, 20
  ]);
  // No spots at all: nothing to call closed
  expect(clubClosedSlots(day({ tables: [] }))).toEqual([]);
});

test('closed half hours read as stretches, each with its reason', () => {
  const runs = closedRuns(
    [16 * 60, 16 * 60 + 30, 19 * 60, 19 * 60 + 30, 20 * 60, 20 * 60 + 30],
    [
      { from: 19, to: 21, reason: 'tournament' },
      { from: 16, to: 17, reason: null }
    ]
  );
  expect(runs).toEqual([
    { from: 16, to: 17, reason: null },
    { from: 19, to: 21, reason: 'tournament' }
  ]);
  expect(closedRuns([], [])).toEqual([]);
});
