import { expect, test } from 'vitest';
import {
  defaultGameFor,
  gamesFor,
  type BookingDto,
  type TableAvailabilityDto,
  type WeeklyHours
} from '@repo/shared';
import {
  contactOf,
  editPatch,
  formReducer,
  initialForm,
  isFreeForWindow
} from '../src/components/admin/booking-form';

/** Open 16:00–23:00 every day. */
const HOURS = [0, 1, 2, 3, 4, 5, 6].map(() => ({ open: 16, close: 23 })) as WeeklyHours;

/** What table 2 racks unless told otherwise, and the other game it can host. */
const USUAL_GAME = defaultGameFor(2);
const OTHER_GAME = gamesFor(2).find(game => game !== USUAL_GAME) ?? null;

/** A winter Saturday, 18:00–19:00 in Warsaw (UTC+1), table 2. */
const BOOKING: BookingDto = {
  id: '7d9f2c1e-0000-4000-8000-000000000001',
  tableId: 2,
  kind: 'billiard',
  game: USUAL_GAME,
  tableLabel: '2',
  customerName: 'Jan Kowalski',
  customerPhone: '+48600111222',
  startsAt: '2026-12-05T17:00:00.000Z',
  endsAt: '2026-12-05T18:00:00.000Z',
  status: 'confirmed',
  phase: 'upcoming',
  items: [],
  tableTotalGrosz: 4500,
  foodTotalGrosz: 0,
  sportCardCount: 0,
  discountGrosz: 0,
  totalGrosz: 4500
};

const opened = () => initialForm({ booking: BOOKING, hours: HOURS });

test('an edit opens with the booking as it is', () => {
  expect(opened()).toEqual({
    date: '2026-12-05',
    startMinute: 18 * 60,
    duration: 60,
    tableId: 2,
    offline: false,
    name: 'Jan Kowalski',
    phone: '+48600111222',
    sportCards: 0,
    game: USUAL_GAME
  });
});

test('saved untouched, an edit asks the API for nothing', () => {
  expect(editPatch(opened(), opened(), 60)).toEqual({});
});

test('a corrected name sends the contact and leaves the time alone', () => {
  const form = formReducer(opened(), { type: 'name', name: ' Jan Nowak ' });
  // No date, start or length: the API would judge those against today's hours
  expect(editPatch(opened(), form, 60)).toEqual({
    customerName: 'Jan Nowak',
    customerPhone: '+48600111222'
  });
});

test('an extension made while the dialog was open is not sent back shorter', () => {
  // The guest added half an hour and the list behind the dialog refetched:
  // the booking now ends at 19:30, the form still says an hour
  const form = formReducer(opened(), { type: 'sportCards', sportCards: 1 });
  expect(editPatch(opened(), form, 60)).toEqual({ sportCardCount: 1 });
});

test('a moved booking sends its whole window, at the length the day allows', () => {
  let form = formReducer(opened(), { type: 'startMinute', startMinute: 21 * 60 });
  form = formReducer(form, { type: 'duration', duration: 180 });
  form = formReducer(form, { type: 'tableId', tableId: 2 });
  // Three hours from 21:00 do not fit before 23:00: the clamped two are sent
  expect(editPatch(opened(), form, 120)).toEqual({
    date: '2026-12-05',
    startMinute: 21 * 60,
    durationMinutes: 120
  });
});

test('another spot sends the spot, and the game only when it changes', () => {
  // The game follows the spot: each one racks its own usual game
  const moved = formReducer(opened(), { type: 'tableId', tableId: 3 });
  expect(moved.game).toBe(defaultGameFor(3));
  expect(editPatch(opened(), moved, 60)).toEqual({
    tableId: 3,
    ...(defaultGameFor(3) === USUAL_GAME ? {} : { game: defaultGameFor(3) })
  });
  // Picked by hand on the same table: the game alone
  if (OTHER_GAME !== null) {
    const racked = formReducer(opened(), { type: 'game', game: OTHER_GAME });
    expect(editPatch(opened(), racked, 60)).toEqual({ game: OTHER_GAME });
  }
});

test('a new date, start or length drops the spot picked for the old window', () => {
  for (const action of [
    { type: 'date', date: '2026-12-06' },
    { type: 'startMinute', startMinute: 19 * 60 },
    { type: 'duration', duration: 90 }
  ] as const) {
    const form = formReducer(opened(), action);
    expect(form.tableId).toBeNull();
    expect(form.game).toBeNull();
  }
});

test('an offline client has no contact to send', () => {
  expect(contactOf({ offline: true, name: 'x', phone: 'y' })).toEqual({});
  const form = formReducer(opened(), { type: 'offline', offline: true });
  expect(editPatch(opened(), form, 60)).toEqual({});
});

test('after a booking is made the form keeps the day and length for the next walk-in', () => {
  const made = formReducer({ ...opened(), sportCards: 2 }, { type: 'created' });
  expect(made).toMatchObject({
    date: '2026-12-05',
    duration: 60,
    startMinute: null,
    tableId: null,
    name: '',
    phone: '',
    sportCards: 0
  });
});

/** A table with every half hour 16:00–23:00, the given ones booked or closed. */
function table(
  tableId: number,
  booked: number[] = [],
  closed: number[] = []
): TableAvailabilityDto {
  const slots = [];
  for (let minute = 16 * 60; minute < 23 * 60; minute += 30) {
    slots.push({
      startMinute: minute,
      available: !booked.includes(minute) && !closed.includes(minute),
      booked: booked.includes(minute),
      closed: closed.includes(minute)
    });
  }
  return { tableId, kind: 'billiard', label: String(tableId), slots };
}

test('a spot is free for a window when every half hour of it is', () => {
  const window = { date: '2026-12-05', startMinute: 18 * 60, duration: 60 } as const;
  expect(isFreeForWindow(table(3), window, undefined, HOURS)).toBe(true);
  // One taken half hour, or one closed one, is enough
  expect(isFreeForWindow(table(3, [18 * 60 + 30]), window, undefined, HOURS)).toBe(false);
  expect(isFreeForWindow(table(3, [], [18 * 60]), window, undefined, HOURS)).toBe(false);
  // Past closing time there is no slot at all
  const late = { date: '2026-12-05', startMinute: 22 * 60 + 30, duration: 60 } as const;
  expect(isFreeForWindow(table(3), late, undefined, HOURS)).toBe(false);
});

test("the booking being edited does not block its own spot, only others'", () => {
  const own = [18 * 60, 18 * 60 + 30];
  const window = { date: '2026-12-05', startMinute: 18 * 60, duration: 90 } as const;
  // Its own hour plus a free half hour after it: fine on its own table
  expect(isFreeForWindow(table(2, own), window, BOOKING, HOURS)).toBe(true);
  // The same slots taken on another table are someone else's
  expect(isFreeForWindow(table(3, own), window, BOOKING, HOURS)).toBe(false);
  // …and on its own table on another day too
  const nextDay = { ...window, date: '2026-12-06' } as const;
  expect(isFreeForWindow(table(2, own), nextDay, BOOKING, HOURS)).toBe(false);
});
