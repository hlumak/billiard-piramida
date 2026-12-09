import { expect, test } from 'vitest';
import type { ClosureDto, WeeklyHours } from '@repo/shared';
import {
  draftFrom,
  inputFrom,
  isComplete,
  newDraft,
  type Draft
} from '../src/components/admin/closure-draft';

/** Open 16:00–23:00 every day. */
const WEEK = [0, 1, 2, 3, 4, 5, 6].map(() => ({ open: 16, close: 23 })) as WeeklyHours;
/** The same, but Friday and Saturday run to 02:00 (26 on the club day's scale). */
const LATE = WEEK.map((day, weekday) =>
  weekday === 5 || weekday === 6 ? { open: 16, close: 26 } : day
) as WeeklyHours;
/** Shut on Mondays. */
const MONDAY_OFF = WEEK.map((day, weekday) =>
  weekday === 1 ? { open: 0, close: 0 } : day
) as WeeklyHours;

const closure = (fields: Partial<ClosureDto>): ClosureDto => ({
  id: 'c1c1c1c1-0000-4000-8000-000000000001',
  startDate: '2026-12-05',
  startHour: 18,
  endDate: '2026-12-05',
  endHour: 23,
  tableIds: null,
  reason: null,
  tournamentId: null,
  ...fields
});

test('a new closure starts as this evening until closing', () => {
  // Thursday, closing at 23:00
  expect(newDraft('2026-12-03', WEEK)).toEqual({
    scope: 'club',
    tableIds: [],
    wholeDays: false,
    startDate: '2026-12-03',
    startHour: 18,
    endDate: '2026-12-03',
    endHour: 23,
    reason: ''
  });
});

test('on a late night the evening ends the next morning, in calendar hours', () => {
  // Saturday runs to 02:00 on Sunday
  const draft = newDraft('2026-12-05', LATE);
  expect(draft).toMatchObject({ startDate: '2026-12-05', startHour: 18 });
  expect(draft).toMatchObject({ endDate: '2026-12-06', endHour: 2 });
  expect(isComplete(draft)).toBe(true);
});

test('on a day the club is shut a new closure is still a plain evening', () => {
  const draft = newDraft('2026-12-07', MONDAY_OFF);
  expect(draft).toMatchObject({ startHour: 18, endDate: '2026-12-07', endHour: 24 });
  expect(isComplete(draft)).toBe(true);
});

test('what staff typed goes to the API with an exclusive end', () => {
  const evening: Draft = {
    scope: 'spots',
    tableIds: [7, 2, 10],
    wholeDays: false,
    startDate: '2026-12-05',
    startHour: 18,
    endDate: '2026-12-05',
    endHour: 24,
    reason: '  private event  '
  };
  expect(inputFrom(evening, WEEK)).toEqual({
    startDate: '2026-12-05',
    startHour: 18,
    // "Until 24:00" is the next day's midnight
    endDate: '2026-12-06',
    endHour: 0,
    tableIds: [2, 7, 10],
    reason: 'private event'
  });
  // The whole club, no reason given
  expect(inputFrom({ ...evening, scope: 'club', endHour: 22, reason: ' ' }, WEEK)).toEqual({
    startDate: '2026-12-05',
    startHour: 18,
    endDate: '2026-12-05',
    endHour: 22,
    tableIds: null,
    reason: null
  });
});

test('whole days are club days: a late night is closed through its small hours', () => {
  const days: Draft = {
    scope: 'club',
    tableIds: [],
    wholeDays: true,
    startDate: '2026-12-24',
    startHour: 0,
    endDate: '2026-12-26',
    endHour: 24,
    reason: ''
  };
  // Midnight to midnight on a week with no late nights
  expect(inputFrom(days, WEEK)).toMatchObject({
    startDate: '2026-12-24',
    startHour: 0,
    endDate: '2026-12-27',
    endHour: 0
  });
  // 26 December 2026 is a Saturday: its night would have run to 02:00, and
  // Friday's (the 25th is closed too) no longer matters
  expect(inputFrom(days, LATE)).toMatchObject({
    startDate: '2026-12-24',
    startHour: 0,
    endDate: '2026-12-27',
    endHour: 2
  });
});

test('a saved closure opens in the form as staff wrote it', () => {
  for (const hours of [WEEK, LATE]) {
    for (const draft of [
      newDraft('2026-12-05', hours),
      { ...newDraft('2026-12-03', hours), endHour: 24 },
      {
        ...newDraft('2026-12-24', hours),
        wholeDays: true,
        startHour: 0,
        endDate: '2026-12-26' as const,
        endHour: 24
      },
      { ...newDraft('2026-12-03', hours), scope: 'spots' as const, tableIds: [1, 4], reason: 'x' }
    ]) {
      const saved = closure({ ...inputFrom(draft, hours) });
      expect(draftFrom(saved, '2026-12-01', hours)).toEqual(draft);
    }
  }
});

test('no closure to edit opens a new one for the day asked', () => {
  expect(draftFrom(null, '2026-12-03', WEEK)).toEqual(newDraft('2026-12-03', WEEK));
});

test('a closure must end after it starts, and name its spots', () => {
  const draft = newDraft('2026-12-03', WEEK);
  expect(isComplete(draft)).toBe(true);
  expect(isComplete({ ...draft, endHour: draft.startHour })).toBe(false);
  expect(isComplete({ ...draft, endHour: 2, endDate: '2026-12-04' })).toBe(true);
  expect(isComplete({ ...draft, endDate: '2026-12-02' })).toBe(false);
  // Whole days may be a single day
  expect(isComplete({ ...draft, wholeDays: true })).toBe(true);
  expect(isComplete({ ...draft, wholeDays: true, endDate: '2026-12-02' })).toBe(false);
  // "Some spots" with none ticked closes nothing
  expect(isComplete({ ...draft, scope: 'spots' })).toBe(false);
  expect(isComplete({ ...draft, scope: 'spots', tableIds: [3] })).toBe(true);
});
