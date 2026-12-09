import {
  addDays,
  hoursForDate,
  isClosedAllDay,
  wholeDaysOf,
  wholeDaysRange,
  type ClosureDto,
  type IsoDate,
  type WeeklyHours
} from '@repo/shared';
import type { ClosureInput } from '../../lib/admin-api';

/**
 * The form's picture of a closure. Staff think in "Saturday 18:00 to 23:00"
 * and "24 to 26 December", so the end is a last day (whole days) or a day
 * and an hour up to 24:00 — turned into the API's exclusive end on save.
 */
export interface Draft {
  scope: 'club' | 'spots';
  tableIds: number[];
  wholeDays: boolean;
  startDate: IsoDate;
  startHour: number;
  endDate: IsoDate;
  /** 1–24 */
  endHour: number;
  reason: string;
}

/**
 * A new closure starts as "this evening, until closing". The day's closing
 * hour is on the club day's scale — past 24 on a late night, 0 on a day the
 * club is shut — while the form and the API speak calendar hours, so a night
 * ending at 02:00 is the next day's 2, and a shut day gets a plain evening.
 */
export function newDraft(date: IsoDate, hours: WeeklyHours): Draft {
  const day = hoursForDate(date, hours);
  const close = isClosedAllDay(day) ? 24 : day.close;
  const pastMidnight = close > 24;
  return {
    scope: 'club',
    tableIds: [],
    wholeDays: false,
    startDate: date,
    startHour: Math.max(0, Math.min(18, close - 1)),
    endDate: pastMidnight ? addDays(date, 1) : date,
    endHour: pastMidnight ? close - 24 : close,
    reason: ''
  };
}

export function draftFrom(closure: ClosureDto | null, date: IsoDate, hours: WeeklyHours): Draft {
  if (closure === null) return newDraft(date, hours);
  const scope = {
    scope: closure.tableIds === null ? ('club' as const) : ('spots' as const),
    tableIds: closure.tableIds ?? [],
    reason: closure.reason ?? ''
  };
  const days = wholeDaysOf(closure, hours);
  if (days !== null) {
    return {
      ...scope,
      wholeDays: true,
      startDate: days.first,
      startHour: 0,
      endDate: days.last,
      endHour: 24
    };
  }
  // An end at midnight is the day before's 24:00
  const atMidnight = closure.endHour === 0;
  return {
    ...scope,
    wholeDays: false,
    startDate: closure.startDate,
    startHour: closure.startHour,
    endDate: atMidnight ? addDays(closure.endDate, -1) : closure.endDate,
    endHour: atMidnight ? 24 : closure.endHour
  };
}

export function inputFrom(draft: Draft, hours: WeeklyHours): ClosureInput {
  const atMidnight = draft.endHour === 24;
  return {
    // Whole days are club days: up to the end of the last one's night, which
    // on a late night is past midnight (see wholeDaysRange)
    ...(draft.wholeDays
      ? wholeDaysRange(draft.startDate, draft.endDate, hours)
      : {
          startDate: draft.startDate,
          startHour: draft.startHour,
          endDate: atMidnight ? addDays(draft.endDate, 1) : draft.endDate,
          endHour: atMidnight ? 0 : draft.endHour
        }),
    tableIds: draft.scope === 'club' ? null : draft.tableIds.toSorted((a, b) => a - b),
    reason: draft.reason.trim() || null
  };
}

/** The end comes after the start (dates compare as strings), and spots, if chosen, exist. */
export function isComplete(draft: Draft): boolean {
  if (draft.scope === 'spots' && draft.tableIds.length === 0) return false;
  if (draft.wholeDays) return draft.endDate >= draft.startDate;
  return (
    draft.endDate > draft.startDate ||
    (draft.endDate === draft.startDate && draft.endHour > draft.startHour)
  );
}
