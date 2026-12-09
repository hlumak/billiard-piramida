import { expect, test } from 'vitest';
import type { ClosureDto, DayClosure, WeeklyHours } from '@repo/shared';
import {
  closedSpanLine,
  closedSpanText,
  hoursLeft,
  partlyClosedTag,
  todayLine
} from '../src/lib/closures';
import { m } from '../src/paraglide/messages.js';

const DAY = { open: 16, close: 23 };
const span = (from: number, to: number, reason: string | null = null) => ({ from, to, reason });
const closedFor = (...spans: ReturnType<typeof span>[]): DayClosure => ({ spans, allDay: false });

test('a closed stretch is said by the end of the day it takes', () => {
  expect(closedSpanText(span(16, 23), DAY)).toBe(m.closed_all_day());
  // Wider than the opening hours is still the whole day
  expect(closedSpanText(span(0, 24), DAY)).toBe(m.closed_all_day());
  expect(closedSpanText(span(18, 23), DAY)).toBe(m.closed_from({ time: '18:00' }));
  expect(closedSpanText(span(16, 18), DAY)).toBe(m.closed_until({ time: '18:00' }));
  expect(closedSpanText(span(18, 20), DAY)).toBe(m.closed_between({ from: '18:00', to: '20:00' }));
});

test('on a late night a closure from midnight starts at 00:00, not 24:00', () => {
  const late = { open: 16, close: 26 };
  expect(closedSpanText(span(24, 26), late)).toBe(m.closed_from({ time: '00:00' }));
});

test('the reason follows the stretch when staff gave one', () => {
  expect(closedSpanLine(span(18, 23, 'private event'), DAY)).toBe(
    `${m.closed_from({ time: '18:00' })} — private event`
  );
  expect(closedSpanLine(span(18, 23), DAY)).toBe(m.closed_from({ time: '18:00' }));
});

test('the hours left are one range only when one end of the day is taken', () => {
  expect(hoursLeft(closedFor(span(18, 23)), DAY)).toEqual({ open: 16, close: 18 });
  expect(hoursLeft(closedFor(span(16, 20)), DAY)).toEqual({ open: 20, close: 23 });
  // Closed in the middle, twice, or all day: not one range
  expect(hoursLeft(closedFor(span(18, 20)), DAY)).toBeNull();
  expect(hoursLeft(closedFor(span(16, 17), span(21, 23)), DAY)).toBeNull();
  expect(hoursLeft({ spans: [span(16, 23)], allDay: true }, DAY)).toBeNull();
});

test("a date tile's tag says which end of the day is left", () => {
  expect(partlyClosedTag(closedFor(span(18, 23)), DAY)).toBe(m.date_open_until({ time: '18:00' }));
  expect(partlyClosedTag(closedFor(span(16, 20)), DAY)).toBe(m.date_open_from({ time: '20:00' }));
  expect(partlyClosedTag(closedFor(span(18, 20)), DAY)).toBe(m.date_partly_closed());
});

test("today's line follows the closures staff set, not the weekly hours alone", () => {
  const week = [0, 1, 2, 3, 4, 5, 6].map(() => DAY) as WeeklyHours;
  const closure = (fields: Partial<ClosureDto>): ClosureDto => ({
    id: 'c1c1c1c1-0000-4000-8000-000000000001',
    startDate: '2026-12-05',
    startHour: 20,
    endDate: '2026-12-06',
    endHour: 0,
    tableIds: null,
    reason: null,
    tournamentId: null,
    ...fields
  });
  const usual = m.open_today({ open: '16:00', close: '23:00' });
  expect(todayLine('2026-12-05', week, [])).toBe(usual);
  // Closed from 20:00: the pill promises only what is left
  expect(todayLine('2026-12-05', week, [closure({})])).toBe(
    m.open_today({ open: '16:00', close: '20:00' })
  );
  // The whole evening
  expect(todayLine('2026-12-05', week, [closure({ startHour: 0 })])).toBe(m.closed_today());
  // Only some tables: the club is open as usual
  expect(todayLine('2026-12-05', week, [closure({ startHour: 0, tableIds: [1, 2] })])).toBe(usual);
  // Another day's closure
  expect(todayLine('2026-12-04', week, [closure({})])).toBe(usual);
  // A day the weekly hours shut
  const mondayOff = week.map((day, weekday) =>
    weekday === 1 ? { open: 0, close: 0 } : day
  ) as WeeklyHours;
  expect(todayLine('2026-12-07', mondayOff, [])).toBe(m.closed_today());
});
