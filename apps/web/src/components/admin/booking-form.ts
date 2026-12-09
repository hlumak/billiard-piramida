import {
  SLOT_MINUTES,
  MIN_BOOKING_MINUTES,
  defaultGameFor,
  type BilliardGame,
  type BookingDto,
  type IsoDate,
  type TableAvailabilityDto,
  type WeeklyHours
} from '@repo/shared';
import type { AdminBookingPatch } from '../../lib/admin-api';
import { bookingMinutes } from '../../lib/format';
import { bookingClubDate, clubMoment } from '../../lib/venue-config';

/*
 * The reception desk's booking form, without its screen: what it opens with,
 * how each field changes it, which spots a window leaves free, and what an
 * edit asks the API for. Kept apart from AdminBookingModal so these rules
 * can be tested without rendering a dialog.
 */

/** A slot picked elsewhere (e.g. the schedule grid) that seeds the form. */
export interface NewBookingPrefill {
  date: IsoDate;
  /** Minutes after local midnight */
  startMinute: number;
  tableId: number;
}

export interface FormState {
  date: IsoDate;
  /** Minutes after local midnight, on the half-hour grid */
  startMinute: number | null;
  /** In minutes: an hour at least, in half-hour steps */
  duration: number;
  tableId: number | null;
  /** Walked in to play: no name or phone is taken */
  offline: boolean;
  name: string;
  phone: string;
  sportCards: number;
  /** Null until a spot is picked, and on dartboards, which rack nothing */
  game: BilliardGame | null;
}

export type FormAction =
  | { type: 'date'; date: IsoDate }
  | { type: 'startMinute'; startMinute: number }
  | { type: 'duration'; duration: number }
  | { type: 'tableId'; tableId: number }
  | { type: 'game'; game: BilliardGame }
  | { type: 'offline'; offline: boolean }
  | { type: 'name'; name: string }
  | { type: 'phone'; phone: string }
  | { type: 'sportCards'; sportCards: number }
  | { type: 'created' };

export interface FormSeed {
  prefill?: NewBookingPrefill | undefined;
  /** Present in edit mode: the booking whose window the form starts from */
  booking?: BookingDto | undefined;
  /** The week in force: a booking in a late night's small hours is the evening's */
  hours: WeeklyHours;
}

export function initialForm({ prefill, booking, hours }: FormSeed): FormState {
  if (booking) {
    return {
      date: bookingClubDate(booking, hours),
      startMinute: bookingMinutes(booking, hours).start,
      duration: Math.round((Date.parse(booking.endsAt) - Date.parse(booking.startsAt)) / 60_000),
      tableId: booking.tableId,
      offline: booking.customerPhone === null,
      name: booking.customerName ?? '',
      phone: booking.customerPhone ?? '',
      sportCards: booking.sportCardCount,
      game: booking.game
    };
  }
  return {
    date: prefill?.date ?? clubMoment(hours).date,
    startMinute: prefill?.startMinute ?? null,
    duration: MIN_BOOKING_MINUTES,
    tableId: prefill?.tableId ?? null,
    offline: false,
    name: '',
    phone: '',
    sportCards: 0,
    game: prefill ? defaultGameFor(prefill.tableId) : null
  };
}

/**
 * Changing the date, start or duration invalidates the spot picked under the old
 * window — that rule lives here once instead of being re-spelled in three
 * onClick handlers, and clearing up after a create is a single transition.
 */
export function formReducer(state: FormState, action: FormAction): FormState {
  switch (action.type) {
    case 'date':
      return { ...state, date: action.date, startMinute: null, tableId: null, game: null };
    case 'startMinute':
      return { ...state, startMinute: action.startMinute, tableId: null, game: null };
    case 'duration':
      return { ...state, duration: action.duration, tableId: null, game: null };
    // The spot decides what can be racked on it, so the game follows it here
    case 'tableId':
      return { ...state, tableId: action.tableId, game: defaultGameFor(action.tableId) };
    case 'game':
      return { ...state, game: action.game };
    case 'offline':
      return { ...state, offline: action.offline };
    case 'name':
      return { ...state, name: action.name };
    case 'phone':
      return { ...state, phone: action.phone };
    case 'sportCards':
      return { ...state, sportCards: action.sportCards };
    // Date and duration survive so staff can log the next walk-in in the same
    // window; everything tied to the booking just created is cleared.
    case 'created':
      return {
        ...state,
        startMinute: null,
        tableId: null,
        game: null,
        name: '',
        phone: '',
        sportCards: 0
      };
  }
}

/** The contact fields as the API takes them; none for an offline client. */
export function contactOf(form: Pick<FormState, 'offline' | 'name' | 'phone'>) {
  // Left out for an offline client, which the API takes as "nobody to reach"
  return form.offline ? {} : { customerName: form.name.trim(), customerPhone: form.phone.trim() };
}

/**
 * What an edit asks the API for: only what staff changed since the form
 * opened. The API judges a booking against today's hours and closures
 * whenever its date, start or length is in the request — so with all three
 * sent every time, correcting a name was refused on a booking that no longer
 * fitted, silently shortened one to the length this form had clamped it to,
 * and undid an extension made while the dialog was open.
 *
 * `opened` is the form as it opened, not the booking as the list has it by
 * now: the list refetches under an open dialog. `effectiveDuration` is the
 * chosen length clamped to what the day allows.
 */
export function editPatch(
  opened: FormState,
  form: FormState,
  effectiveDuration: number
): AdminBookingPatch {
  const { date, startMinute, duration, tableId, offline, name, phone, sportCards, game } = form;
  const moved =
    date !== opened.date || startMinute !== opened.startMinute || duration !== opened.duration;
  return {
    ...(tableId !== null && tableId !== opened.tableId ? { tableId } : {}),
    ...(moved && startMinute !== null
      ? { date, startMinute, durationMinutes: effectiveDuration }
      : {}),
    ...(!offline && (name.trim() !== opened.name || phone.trim() !== opened.phone)
      ? contactOf(form)
      : {}),
    ...(sportCards !== opened.sportCards ? { sportCardCount: sportCards } : {}),
    ...(game !== null && game !== opened.game ? { game } : {})
  };
}

export interface SlotWindow {
  date: IsoDate;
  startMinute: number;
  duration: number;
}

/**
 * Staff may log games from earlier today, so a table is free for the window
 * when every half hour is a valid slot that isn't already booked — using
 * `booked` (not `available`, which also hides past slots) is what makes
 * past-today walk-ins selectable.
 *
 * In edit mode the booking's own slots read as `booked` — by itself. Holding
 * its current window must not make its own table look unavailable, so those
 * slots count as free for the form editing it.
 */
export function isFreeForWindow(
  table: TableAvailabilityDto,
  { date, startMinute, duration }: SlotWindow,
  booking: BookingDto | undefined,
  hours: WeeklyHours
): boolean {
  const held =
    booking !== undefined &&
    booking.tableId === table.tableId &&
    bookingClubDate(booking, hours) === date
      ? bookingMinutes(booking, hours)
      : null;
  const slotByStart = new Map(table.slots.map(s => [s.startMinute, s]));
  for (let t = startMinute; t < startMinute + duration; t += SLOT_MINUTES) {
    const slot = slotByStart.get(t);
    if (!slot) return false;
    // A closure binds the desk too: the API refuses it as well
    if (slot.closed) return false;
    if (slot.booked && !(held !== null && t >= held.start && t < held.end)) return false;
  }
  return true;
}
