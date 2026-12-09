import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BILLIARD_TABLES_COUNT,
  DARTBOARDS_COUNT,
  DEFAULT_HOURLY_RATE_GROSZ,
  MAX_BOOKING_MINUTES,
  MAX_ORDER_ITEM_QUANTITY,
  MAX_ORDER_UNITS_PER_BOOKING,
  PENDING_SEAT_HOLD_MS,
  SPORT_CARD_DISCOUNT_GROSZ,
  SPOTS_COUNT,
  type IsoDate,
  type WeeklyHours
} from '@repo/shared';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { LOCAL_DATABASE_URL } from '../src/lib/config.ts';
import { issueAdminSession } from '../src/lib/admin-session.ts';
import { createDb } from '../src/db/client.ts';
import { bookings, orderItems, tournamentRegistrations, users } from '../src/db/schema.ts';
import { seed } from '../src/db/seed.ts';
import { warsawInstantAt } from '../src/lib/time.ts';
import { hashManageToken } from '../src/services/bookings.ts';

/** Derived from the shared constants — a rate change must not silently rot these. */
const BILLIARD_HOUR = DEFAULT_HOURLY_RATE_GROSZ['9ft'];
const BILLIARD_12FT_HOUR = DEFAULT_HOURLY_RATE_GROSZ['12ft'];
const DARTS_HOUR = DEFAULT_HOURLY_RATE_GROSZ.darts;
/** Seeded spot ids: 1..5 are 9ft tables, 6..7 dartboards, 8..11 the 12ft ones. */
const DARTBOARD_ID = 6;
const TABLE_12FT_ID = 8;

const ADMIN_URL = process.env.DATABASE_URL ?? LOCAL_DATABASE_URL;
const TEST_URL = ADMIN_URL.replace(/\/[^/]+$/, '/piramida_test');

// The suite DROPs and re-creates a database on whatever server DATABASE_URL
// names. Only ever a local one, unless explicitly overridden.
{
  const host = new URL(ADMIN_URL).hostname;
  if (
    !['localhost', '127.0.0.1', '::1', 'postgres'].includes(host) &&
    !process.env.ALLOW_REMOTE_TEST_DB
  ) {
    throw new Error(
      `Refusing to run the API tests against ${host}: set ALLOW_REMOTE_TEST_DB=1 to override`
    );
  }
}

/**
 * Next date (≥ 7 days out, so always in the future) falling on `weekday`.
 * Computed entirely in UTC so the weekday matches the toISOString() date string
 * (a local getDay()/UTC-slice mix picks the wrong day near the date boundary).
 */
function nextDate(weekday: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + 7 + ((weekday - d.getUTCDay() + 7) % 7));
  return d.toISOString().slice(0, 10);
}

/** A past date on `weekday` (≥ 7 days ago), for start-in-past assertions. */
function pastDate(weekday: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - 7 - ((d.getUTCDay() - weekday + 7) % 7));
  return d.toISOString().slice(0, 10);
}

const MONDAY = nextDate(1);
const SATURDAY = nextDate(6);

let app: Awaited<ReturnType<typeof buildApp>>;
let uploadsDir: string;

before(async () => {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query('DROP DATABASE IF EXISTS piramida_test WITH (FORCE)');
  await admin.query('CREATE DATABASE piramida_test');
  await admin.end();

  const { db, pool } = createDb(TEST_URL);
  await migrate(db, { migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)) });
  await pool.end();
  await seed(TEST_URL);

  uploadsDir = await mkdtemp(join(tmpdir(), 'piramida-uploads-'));
  app = await buildApp({
    databaseUrl: TEST_URL,
    logger: false,
    adminToken: 'test-admin-token',
    jwtSecret: 'test-jwt-secret',
    uploadsDir,
    // inject reports one source address for every request, so the global bucket
    // is shared by the whole suite. Route-level limits are still exercised below.
    rateLimitMax: 1000,
    // Same reasoning for the per-IP booking limit; its own test builds an app with the default
    bookingCreateLimit: 1000
  });
  await app.ready();
});

after(async () => {
  await app.close();
  await rm(uploadsDir, { recursive: true, force: true });
});

test('health check responds', async () => {
  const res = await app.inject({ method: 'GET', url: '/health' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { status: 'ok' });
});

test('responses carry nosniff and no dead X-XSS-Protection header', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/tables' });
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  // No browser reads it any more; Helmet's default still sends "0"
  assert.equal(res.headers['x-xss-protection'], undefined);
});

test('lists every bookable spot with its kind', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/tables' });
  assert.equal(res.statusCode, 200);
  const spots = res.json();
  assert.equal(spots.length, SPOTS_COUNT);
  assert.equal(
    spots.filter((s: { kind: string }) => s.kind === 'billiard').length,
    BILLIARD_TABLES_COUNT
  );
  assert.equal(spots.filter((s: { kind: string }) => s.kind === 'darts').length, DARTBOARDS_COUNT);
  // Labels number within the kind, so a dartboard is never "table 6"
  assert.deepEqual(
    spots
      .filter((s: { kind: string }) => s.kind === 'darts')
      .map((s: { label: string }) => s.label),
    Array.from({ length: DARTBOARDS_COUNT }, (_, i) => String(i + 1))
  );
});

test('menu is localized with english fallback', async () => {
  const pl = await app.inject({ method: 'GET', url: '/api/menu?locale=pl' });
  const uk = await app.inject({ method: 'GET', url: '/api/menu?locale=uk' });
  const en = await app.inject({ method: 'GET', url: '/api/menu?locale=en' });
  const friesPl = pl.json().find((i: { slug: string }) => i.slug === 'fries');
  const friesUk = uk.json().find((i: { slug: string }) => i.slug === 'fries');
  const friesEn = en.json().find((i: { slug: string }) => i.slug === 'fries');
  assert.equal(friesPl.name, 'Frytki');
  assert.equal(friesUk.name, 'Картопля фрі');
  assert.equal(friesEn.name, 'French fries');
});

test('availability reflects operating hours', async () => {
  const mon = await app.inject({ method: 'GET', url: `/api/availability?date=${MONDAY}` });
  const monBody = mon.json();
  assert.equal(monBody.open, 16);
  assert.equal(monBody.close, 21);
  assert.equal(monBody.tables.length, SPOTS_COUNT);
  // Every half hour from opening to closing, 16:00 … 20:30
  assert.deepEqual(
    monBody.tables[0].slots.map((s: { startMinute: number }) => s.startMinute),
    [16, 16.5, 17, 17.5, 18, 18.5, 19, 19.5, 20, 20.5].map(h => h * 60)
  );

  const sat = await app.inject({ method: 'GET', url: `/api/availability?date=${SATURDAY}` });
  assert.equal(sat.json().open, 15);
  assert.equal(sat.json().close, 23);
});

test('booking lifecycle: create with food, conflict, extend, add food, cancel', async () => {
  const menu = await app.inject({ method: 'GET', url: '/api/menu?locale=en' });
  const fries = menu.json().find((i: { slug: string }) => i.slug === 'fries');
  const beer = menu.json().find((i: { slug: string }) => i.slug === 'beer');

  // create 2h booking with food
  const create = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: {
      tableId: 1,
      date: MONDAY,
      startMinute: 16 * 60,
      durationMinutes: 120,
      customerName: 'Оксана Тест',
      customerPhone: '+48601234567',
      items: [{ foodItemId: fries.id, quantity: 2 }]
    }
  });
  assert.equal(create.statusCode, 201);
  const booking = create.json();
  assert.equal(booking.tableTotalGrosz, 2 * BILLIARD_HOUR);
  assert.equal(booking.kind, 'billiard');
  assert.equal(booking.tableLabel, '1');
  assert.equal(booking.foodTotalGrosz, 2 * fries.priceGrosz);
  assert.equal(booking.totalGrosz, 2 * BILLIARD_HOUR + 2 * fries.priceGrosz);
  assert.equal(booking.phase, 'upcoming');
  // The secret that manages this booking comes back once, with the booking
  assert.equal(typeof booking.manageToken, 'string');
  const manage = { 'x-booking-token': booking.manageToken };

  // The id alone is not enough any more — not to read it, not to change it
  const withoutToken = await app.inject({ method: 'GET', url: `/api/bookings/${booking.id}` });
  assert.equal(withoutToken.statusCode, 404);
  const wrongToken = await app.inject({
    method: 'POST',
    url: `/api/bookings/${booking.id}/cancel`,
    headers: { 'x-booking-token': 'not-the-token' }
  });
  assert.equal(wrongToken.statusCode, 404);
  const withToken = await app.inject({
    method: 'GET',
    url: `/api/bookings/${booking.id}`,
    headers: manage
  });
  assert.equal(withToken.statusCode, 200);
  assert.equal('manageToken' in withToken.json(), false);

  // overlapping booking on the same table → 409 via EXCLUDE constraint
  const conflict = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: {
      tableId: 1,
      date: MONDAY,
      startMinute: 17 * 60,
      durationMinutes: 60,
      customerName: 'Conflict',
      customerPhone: '+48600000000'
    }
  });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().error, 'slot_taken');

  // same slot on another table is fine
  const otherTable = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: {
      tableId: 2,
      date: MONDAY,
      startMinute: 17 * 60,
      durationMinutes: 60,
      customerName: 'Sąsiad',
      customerPhone: '+48600000001'
    }
  });
  assert.equal(otherTable.statusCode, 201);

  // availability now shows table 1 busy 16-18
  const avail = await app.inject({ method: 'GET', url: `/api/availability?date=${MONDAY}` });
  const table1 = avail.json().tables.find((t: { tableId: number }) => t.tableId === 1);
  assert.deepEqual(
    table1.slots.map((s: { available: boolean }) => s.available),
    [false, false, false, false, true, true, true, true, true, true]
  );

  // extend by half an hour (16-18:30), and again (16-19)
  const extendOnce = await app.inject({
    method: 'POST',
    url: `/api/bookings/${booking.id}/extend`,
    headers: manage,
    payload: { additionalMinutes: 30 }
  });
  assert.equal(extendOnce.statusCode, 200);
  assert.equal(extendOnce.json().tableTotalGrosz, 2.5 * BILLIARD_HOUR);
  assert.equal(
    new Date(extendOnce.json().endsAt).getTime() - new Date(booking.endsAt).getTime(),
    30 * 60_000
  );
  const extend = await app.inject({
    method: 'POST',
    url: `/api/bookings/${booking.id}/extend`,
    headers: manage,
    payload: { additionalMinutes: 30 }
  });
  assert.equal(extend.statusCode, 200);
  assert.equal(extend.json().tableTotalGrosz, 3 * BILLIARD_HOUR);

  // Only half an hour at a time — a whole hour, or a quarter, is refused
  for (const additionalMinutes of [60, 15]) {
    const wrongStep = await app.inject({
      method: 'POST',
      url: `/api/bookings/${booking.id}/extend`,
      headers: manage,
      payload: { additionalMinutes }
    });
    assert.equal(wrongStep.statusCode, 400, `additionalMinutes=${additionalMinutes}`);
  }

  // extending past closing time (21:00) → 422: up to 21:00 in four steps, then no more
  for (let i = 0; i < 4; i++) {
    const step = await app.inject({
      method: 'POST',
      url: `/api/bookings/${booking.id}/extend`,
      headers: manage,
      payload: { additionalMinutes: 30 }
    });
    assert.equal(step.statusCode, 200);
  }
  const tooLong = await app.inject({
    method: 'POST',
    url: `/api/bookings/${booking.id}/extend`,
    headers: manage,
    payload: { additionalMinutes: 30 }
  });
  assert.equal(tooLong.statusCode, 422);
  assert.equal(tooLong.json().error, 'past_closing_time');

  // add more food to the order
  const addFood = await app.inject({
    method: 'POST',
    url: `/api/bookings/${booking.id}/items`,
    headers: manage,
    payload: { items: [{ foodItemId: beer.id, quantity: 3 }] }
  });
  assert.equal(addFood.statusCode, 200);
  assert.equal(addFood.json().foodTotalGrosz, 2 * fries.priceGrosz + 3 * beer.priceGrosz);

  // unknown food item → 422
  const badFood = await app.inject({
    method: 'POST',
    url: `/api/bookings/${booking.id}/items`,
    headers: manage,
    payload: { items: [{ foodItemId: 99999, quantity: 1 }] }
  });
  assert.equal(badFood.statusCode, 422);

  // cancel frees the slot
  const cancel = await app.inject({
    method: 'POST',
    url: `/api/bookings/${booking.id}/cancel`,
    headers: manage
  });
  assert.equal(cancel.statusCode, 200);
  assert.equal(cancel.json().phase, 'cancelled');

  const rebook = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: {
      tableId: 1,
      date: MONDAY,
      startMinute: 16 * 60,
      durationMinutes: 60,
      customerName: 'Nowy Gość',
      customerPhone: '+48600000002'
    }
  });
  assert.equal(rebook.statusCode, 201);
});

test('rejects bookings outside operating hours', async () => {
  for (const [startMinute, durationMinutes] of [
    [15 * 60, 60], // Monday opens at 16
    [15 * 60 + 30, 60], // still before opening
    [20 * 60, 120], // would end at 22, Monday closes at 21
    [19 * 60 + 30, 120], // would end at 21:30
    [20 * 60 + 30, 60], // under an hour left before closing
    [21 * 60, 60] // cannot start at closing hour
  ]) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/bookings',
      payload: {
        tableId: 3,
        date: MONDAY,
        startMinute,
        durationMinutes,
        customerName: 'X',
        customerPhone: '+48600000003'
      }
    });
    assert.equal(res.statusCode, 422, `startMinute=${startMinute} duration=${durationMinutes}`);
    assert.equal(res.json().error, 'outside_operating_hours');
  }
});

test('bookings run on the half-hour grid with an hour minimum', async () => {
  const book = (payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/api/bookings',
      headers: { 'x-forwarded-for': '198.51.100.30' },
      payload: {
        tableId: 2,
        date: MONDAY,
        customerName: 'Half Hour',
        customerPhone: '+48 512 400 400',
        ...payload
      }
    });

  // Too short, off the grid, or a start at a quarter past: the schema refuses them
  for (const [startMinute, durationMinutes] of [
    [18 * 60, 30], // half an hour, under the minimum
    [18 * 60, 0],
    [18 * 60, 75], // 1:15 is not a half-hour step
    [18 * 60, 100],
    [18 * 60 + 15, 60], // 18:15
    [18 * 60 + 45, 90] // 18:45
  ]) {
    const res = await book({ startMinute, durationMinutes });
    assert.equal(res.statusCode, 400, `startMinute=${startMinute} duration=${durationMinutes}`);
  }

  // 18:30 for 1:30 is fine, and bills half the hourly rate for the half hour
  const ninety = await book({ startMinute: 18 * 60 + 30, durationMinutes: 90 });
  assert.equal(ninety.statusCode, 201);
  const booking = ninety.json();
  assert.equal(booking.tableTotalGrosz, 1.5 * BILLIARD_HOUR);
  assert.equal(
    new Date(booking.endsAt).getTime() - new Date(booking.startsAt).getTime(),
    90 * 60_000
  );

  // The half hours it covers are taken, the ones around it still free
  const avail = await app.inject({ method: 'GET', url: `/api/availability?date=${MONDAY}` });
  const slots = avail
    .json()
    .tables.find((t: { tableId: number }) => t.tableId === 2)
    .slots.filter(
      (s: { startMinute: number }) => s.startMinute >= 18 * 60 && s.startMinute <= 20 * 60
    );
  assert.deepEqual(
    slots.map((s: { booked: boolean }) => s.booked),
    [false, true, true, true, false] // 18:00, 18:30, 19:00, 19:30, 20:00
  );

  // 20:00 for an hour starts right where it ends
  const next = await book({
    startMinute: 20 * 60,
    durationMinutes: 60,
    customerPhone: '+48 512 400 401'
  });
  assert.equal(next.statusCode, 201);
  // …but 19:30 overlaps its last half hour
  const overlap = await book({
    startMinute: 19 * 60 + 30,
    durationMinutes: 60,
    customerPhone: '+48 512 400 402'
  });
  assert.equal(overlap.statusCode, 409);
  assert.equal(overlap.json().error, 'slot_taken');

  // Now 18:30–20:00 is boxed in by the 20:00 booking: no room to extend
  const boxed = await app.inject({
    method: 'POST',
    url: `/api/bookings/${booking.id}/extend`,
    headers: { 'x-booking-token': booking.manageToken },
    payload: { additionalMinutes: 30 }
  });
  assert.equal(boxed.statusCode, 409);
  assert.equal(boxed.json().error, 'slot_taken');
});

test('the database itself refuses a booking off the half-hour grid', async () => {
  const insert = (startsAt: string, endsAt: string) =>
    app.db.insert(bookings).values({
      tableId: 1,
      customerName: 'Raw',
      customerPhone: '+48600000099',
      startsAt: new Date(startsAt),
      endsAt: new Date(endsAt),
      hourlyRateGrosz: BILLIARD_HOUR
    });
  for (const [startsAt, endsAt] of [
    ['2030-01-07T17:15:00Z', '2030-01-07T18:15:00Z'], // off the grid
    ['2030-01-07T17:00:00Z', '2030-01-07T17:30:00Z'], // under an hour
    ['2030-01-07T17:00:00Z', '2030-01-07T18:10:00Z'] // not whole half hours
  ] as const) {
    await assert.rejects(insert(startsAt, endsAt), (err: unknown) => {
      const cause = (err as { cause?: { constraint?: string } }).cause ?? err;
      assert.equal((cause as { constraint?: string }).constraint, 'bookings_on_half_hour_grid');
      return true;
    });
  }
});

test('validation rejects malformed input', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: { tableId: 'one', date: MONDAY }
  });
  assert.equal(res.statusCode, 400);

  const notFound = await app.inject({
    method: 'GET',
    url: '/api/bookings/00000000-0000-0000-0000-000000000000'
  });
  assert.equal(notFound.statusCode, 404);
});

test('admin endpoints require the token', async () => {
  const noToken = await app.inject({ method: 'GET', url: '/api/admin/stats' });
  assert.equal(noToken.statusCode, 401);

  const badToken = await app.inject({
    method: 'GET',
    url: '/api/admin/bookings',
    headers: { 'x-admin-token': 'wrong' }
  });
  assert.equal(badToken.statusCode, 401);
});

test("the staff bell lists bookings guests made online, not the desk's own", async () => {
  const headers = { 'x-admin-token': 'test-admin-token' };
  const tuesday = nextDate(2);
  const askedFrom = new Date(Date.now() - 1000).toISOString();
  const slot = { date: tuesday, durationMinutes: 60, startMinute: 18 * 60 };

  const online = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: { ...slot, tableId: 4, customerName: 'Online Guest', customerPhone: '+48 602 777 001' }
  });
  assert.equal(online.statusCode, 201);
  const desk = await app.inject({
    method: 'POST',
    url: '/api/admin/bookings',
    headers,
    payload: { ...slot, tableId: 5, customerName: 'Desk Guest', customerPhone: '+48 602 777 002' }
  });
  assert.equal(desk.statusCode, 201);

  const listed = await app.inject({
    method: 'GET',
    url: `/api/admin/bookings/online?since=${encodeURIComponent(askedFrom)}`,
    headers
  });
  assert.equal(listed.statusCode, 200);
  const names = listed.json().map((entry: { customerName: string }) => entry.customerName);
  assert.ok(names.includes('Online Guest'));
  assert.ok(!names.includes('Desk Guest'));
  const entry = listed.json().find((row: { id: string }) => row.id === online.json().id);
  assert.equal(entry.tableLabel, '4');
  assert.ok(Date.parse(entry.createdAt) >= Date.parse(askedFrom));

  // Nothing newer than now; a malformed time is refused; staff only
  const later = await app.inject({
    method: 'GET',
    url: `/api/admin/bookings/online?since=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`,
    headers
  });
  assert.deepEqual(later.json(), []);
  const malformed = await app.inject({
    method: 'GET',
    url: '/api/admin/bookings/online?since=yesterday',
    headers
  });
  assert.equal(malformed.statusCode, 400);
  const anonymous = await app.inject({ method: 'GET', url: '/api/admin/bookings/online' });
  assert.equal(anonymous.statusCode, 401);
});

test('admin stats, bookings and customers respond with data', async () => {
  const headers = { 'x-admin-token': 'test-admin-token' };

  // Create a booking so the admin views have content
  const created = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: {
      tableId: 3,
      date: nextDate(6),
      startMinute: 17 * 60,
      durationMinutes: 120,
      customerName: 'Admin Test',
      customerPhone: '+48 700 800 900',
      items: [{ foodItemId: 1, quantity: 2 }]
    }
  });
  assert.equal(created.statusCode, 201);

  // Same window on a 12ft table. The admin rental sums bill in SQL off a CASE
  // generated from SPOTS, so this is the assertion that pins that CASE to the
  // rate `hourlyRateGrosz` hands the rest of the app.
  const createdBig = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: {
      tableId: TABLE_12FT_ID,
      date: nextDate(6),
      startMinute: 17 * 60,
      durationMinutes: 120,
      customerName: 'Admin Test 12ft',
      customerPhone: '+48 700 800 901'
    }
  });
  assert.equal(createdBig.statusCode, 201);

  const stats = await app.inject({ method: 'GET', url: '/api/admin/stats', headers });
  assert.equal(stats.statusCode, 200);
  const statsBody = stats.json();
  assert.ok(typeof statsBody.todayBookings === 'number');
  assert.ok(typeof statsBody.weekRevenueGrosz === 'number');
  assert.ok(Array.isArray(statsBody.topItems));

  const bookingsRes = await app.inject({
    method: 'GET',
    url: `/api/admin/bookings?date=${nextDate(6)}`,
    headers
  });
  assert.equal(bookingsRes.statusCode, 200);
  const list = bookingsRes.json();
  assert.ok(list.length >= 1);
  const found = list.find((b: { customerName: string }) => b.customerName === 'Admin Test');
  assert.ok(found);
  assert.equal(found.items.length, 1);
  assert.equal(found.totalGrosz, 2 * BILLIARD_HOUR + 2 * found.items[0].unitPriceGrosz);

  const customers = await app.inject({ method: 'GET', url: '/api/admin/customers', headers });
  assert.equal(customers.statusCode, 200);
  const customer = customers.json().find((c: { phone: string }) => c.phone === '+48700800900');
  assert.ok(customer);
  assert.equal(customer.name, 'Admin Test');
  assert.ok(customer.bookingsCount >= 1);
  assert.ok(customer.totalSpentGrosz > 0);

  // One booking each, so these totals are exact — and they differ only by cloth
  const bigCustomer = customers.json().find((c: { phone: string }) => c.phone === '+48700800901');
  assert.ok(bigCustomer);
  assert.equal(bigCustomer.totalSpentGrosz, 2 * BILLIARD_12FT_HOUR);
  assert.equal(customer.totalSpentGrosz, 2 * BILLIARD_HOUR + 2 * found.items[0].unitPriceGrosz);
});

test('websocket subscribers hear availability changes', async () => {
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/api/ws`);

  const messages: { type: string; date: string }[] = [];
  ws.addEventListener('message', event => {
    messages.push(JSON.parse(String(event.data)));
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve());
    ws.addEventListener('error', () => reject(new Error('ws connect failed')));
  });
  ws.send(JSON.stringify({ type: 'subscribe', date: SATURDAY }));
  // Subscription is processed asynchronously on the server
  await new Promise(resolve => setTimeout(resolve, 100));

  const created = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: {
      tableId: 5,
      date: SATURDAY,
      startMinute: 18 * 60,
      durationMinutes: 60,
      customerName: 'WS Test',
      customerPhone: '+48 111 222 333'
    }
  });
  assert.equal(created.statusCode, 201);

  // Wait for the broadcast
  for (let i = 0; i < 50 && messages.length === 0; i++) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  ws.close();

  assert.ok(messages.length >= 1, 'expected an availability_changed message');
  assert.deepEqual(messages[0], { type: 'availability_changed', date: SATURDAY });
});

test('malformed websocket messages never take the process down', async () => {
  if (!app.server.listening) await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');

  // `null` used to parse fine and then throw on destructuring — an
  // uncaughtException that killed the whole API from one anonymous frame.
  for (const frame of ['null', '1', '"x"', '[]', '{', 'true']) {
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/api/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', () => reject(new Error('ws connect failed')));
    });
    ws.send(frame);
    await new Promise(resolve => setTimeout(resolve, 50));
    ws.close();
  }

  const health = await fetch(`http://127.0.0.1:${address.port}/health`);
  assert.equal(health.status, 200);
});

test('auth: register, login, profile update', async () => {
  const registered = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { phone: '+48 600 700 800', name: 'Auth Test', password: 'secret-pass-1' }
  });
  assert.equal(registered.statusCode, 201);
  const { profile } = registered.json();
  assert.equal('token' in registered.json(), false);
  assert.ok(registered.cookies.find(c => c.name === 'token' && c.httpOnly));
  assert.equal(profile.sportCardType, null);

  const dupe = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { phone: '+48 600 700 800', name: 'Dupe', password: 'secret-pass-1' }
  });
  assert.equal(dupe.statusCode, 409);

  const badLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { phone: '+48 600 700 800', password: 'wrong-password' }
  });
  assert.equal(badLogin.statusCode, 401);

  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { phone: '+48 600 700 800', password: 'secret-pass-1' }
  });
  assert.equal(login.statusCode, 200);

  // The session is the HttpOnly cookie only — nothing in the body to steal
  assert.equal('token' in login.json(), false);
  const sessionCookie = login.cookies.find(c => c.name === 'token');
  assert.ok(sessionCookie);
  const auth = { cookie: `token=${sessionCookie.value}` };
  const updated = await app.inject({
    method: 'PATCH',
    url: '/api/auth/me',
    headers: auth,
    payload: { sportCardType: 'multisport', sportCardNumber: 'MS-123456' }
  });
  assert.equal(updated.statusCode, 200);
  assert.equal(updated.json().sportCardType, 'multisport');

  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: auth });
  assert.equal(me.statusCode, 200);
  assert.equal(me.json().sportCardNumber, 'MS-123456');

  const anon = await app.inject({ method: 'GET', url: '/api/auth/me' });
  assert.equal(anon.statusCode, 401);
});

test('discounts: 15 zl per sport card, one per hour online, capped at the rental', async () => {
  // One card on a 2h billiard booking — flat 15 zł off, no account needed
  const oneCard = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: {
      tableId: 4,
      date: MONDAY,
      startMinute: 16 * 60,
      durationMinutes: 120,
      customerName: 'One Card',
      customerPhone: '+48 111 000 111',
      sportCardCount: 1
    }
  });
  assert.equal(oneCard.statusCode, 201);
  const oneDto = oneCard.json();
  assert.equal(oneDto.sportCardCount, 1);
  assert.equal(oneDto.discountGrosz, SPORT_CARD_DISCOUNT_GROSZ);
  assert.equal(oneDto.totalGrosz, 2 * BILLIARD_HOUR - SPORT_CARD_DISCOUNT_GROSZ);

  // Two partners, two cards — they stack
  const twoCards = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: {
      tableId: 4,
      date: MONDAY,
      startMinute: 18 * 60,
      durationMinutes: 180,
      customerName: 'Two Cards',
      customerPhone: '+48 222 000 222',
      sportCardCount: 2
    }
  });
  assert.equal(twoCards.statusCode, 201);
  const twoDto = twoCards.json();
  assert.equal(twoDto.discountGrosz, 2 * SPORT_CARD_DISCOUNT_GROSZ);
  assert.equal(twoDto.totalGrosz, 3 * BILLIARD_HOUR - 2 * SPORT_CARD_DISCOUNT_GROSZ);

  // Hall 2 is 12ft and bills higher; the card discount is flat all the same.
  // The owner's worked example, on the dearer cloth: 4h × 70 − 4 × 15 = 220.
  const bigTable = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: {
      tableId: TABLE_12FT_ID,
      date: MONDAY,
      startMinute: 16 * 60,
      durationMinutes: 240,
      customerName: 'Twelve Foot',
      customerPhone: '+48 555 000 555',
      sportCardCount: 4
    }
  });
  assert.equal(bigTable.statusCode, 201);
  const bigDto = bigTable.json();
  assert.equal(bigDto.tableLabel, '6');
  assert.equal(bigDto.tableTotalGrosz, 4 * BILLIARD_12FT_HOUR);
  assert.equal(bigDto.discountGrosz, 4 * SPORT_CARD_DISCOUNT_GROSZ);
  assert.equal(bigDto.totalGrosz, 4 * BILLIARD_12FT_HOUR - 4 * SPORT_CARD_DISCOUNT_GROSZ);

  // Online, one card per full hour: two cards on 1:30 are one too many
  const stacked = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: {
      tableId: DARTBOARD_ID,
      date: MONDAY,
      startMinute: 16 * 60,
      durationMinutes: 90,
      customerName: 'Darts Pair',
      customerPhone: '+48 444 000 444',
      sportCardCount: 2
    }
  });
  assert.equal(stacked.statusCode, 422);
  assert.equal(stacked.json().error, 'too_many_sport_cards');

  // The desk is not held to it: two cards on one darts hour make it free, never negative
  const darts = await app.inject({
    method: 'POST',
    url: '/api/admin/bookings',
    headers: { 'x-admin-token': 'test-admin-token' },
    payload: {
      tableId: DARTBOARD_ID,
      date: MONDAY,
      startMinute: 16 * 60,
      durationMinutes: 60,
      customerName: 'Darts Pair',
      customerPhone: '+48 444 000 444',
      sportCardCount: 2
    }
  });
  assert.equal(darts.statusCode, 201);
  const dartsDto = darts.json();
  assert.equal(dartsDto.kind, 'darts');
  assert.equal(dartsDto.tableLabel, '1');
  assert.equal(dartsDto.tableTotalGrosz, DARTS_HOUR);
  assert.equal(dartsDto.discountGrosz, DARTS_HOUR);
  assert.equal(dartsDto.totalGrosz, 0);

  // No cards declared — no discount
  const guest = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: {
      tableId: 5,
      date: MONDAY,
      startMinute: 16 * 60,
      durationMinutes: 60,
      customerName: 'Guest',
      customerPhone: '+48 333 000 333'
    }
  });
  assert.equal(guest.statusCode, 201);
  assert.equal(guest.json().sportCardCount, 0);
  assert.equal(guest.json().discountGrosz, 0);
  assert.equal(guest.json().totalGrosz, BILLIARD_HOUR);

  // Above the per-booking ceiling the request is rejected outright
  const tooMany = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: {
      tableId: 2,
      date: MONDAY,
      startMinute: 19 * 60,
      durationMinutes: 60,
      customerName: 'Too Many',
      customerPhone: '+48 555 000 555',
      sportCardCount: 99
    }
  });
  assert.equal(tooMany.statusCode, 400);
});

test('club cards are retired: the field is ignored, never stored', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      phone: '+48 999 000 999',
      name: 'No Club Card',
      password: 'secret-pass-9',
      clubCardNumber: '0005'
    }
  });
  // Stripped by the schema rather than rejected, so older clients still register
  assert.equal(res.statusCode, 201);
  const profile = res.json().profile;
  assert.equal('clubCardNumber' in profile, false);

  const { db, pool } = createDb(TEST_URL);
  const [row] = await db.select().from(users).where(eq(users.phone, '+48999000999'));
  await pool.end();
  assert.ok(row);
  assert.equal(row.clubCardNumber, null);
});

test('admin CRM: create walk-in booking, staff cancel, analytics, menu patch', async () => {
  const headers = { 'x-admin-token': 'test-admin-token' };

  // Create a walk-in booking from the reception desk
  const created = await app.inject({
    method: 'POST',
    url: '/api/admin/bookings',
    headers,
    payload: {
      tableId: 2,
      date: SATURDAY,
      startMinute: 20 * 60,
      durationMinutes: 60,
      customerName: 'Walk In',
      customerPhone: '+48 444 555 666'
    }
  });
  assert.equal(created.statusCode, 201);
  const dto = created.json();
  assert.equal(dto.tableId, 2);

  // Phone search finds it
  const searched = await app.inject({
    method: 'GET',
    url: '/api/admin/bookings?phone=444555',
    headers
  });
  assert.equal(searched.statusCode, 200);
  assert.ok(searched.json().some((b: { id: string }) => b.id === dto.id));

  // The desk's default list: bookings not over yet, soonest first
  const upcoming = await app.inject({
    method: 'GET',
    url: '/api/admin/bookings?upcoming=true',
    headers
  });
  assert.equal(upcoming.statusCode, 200);
  const upcomingList: { id: string; startsAt: string; endsAt: string }[] = upcoming.json();
  assert.ok(upcomingList.some(b => b.id === dto.id));
  assert.ok(upcomingList.every(b => Date.parse(b.endsAt) > Date.now()));
  assert.deepEqual(
    upcomingList.map(b => b.startsAt),
    upcomingList.map(b => b.startsAt).toSorted()
  );

  // Staff cancel works on an upcoming booking
  const cancelled = await app.inject({
    method: 'POST',
    url: `/api/admin/bookings/${dto.id}/cancel`,
    headers
  });
  assert.equal(cancelled.statusCode, 200);
  assert.equal(cancelled.json().status, 'cancelled');

  // Analytics: dense daily series + utilization + start hours
  const analytics = await app.inject({
    method: 'GET',
    url: '/api/admin/analytics?days=14',
    headers
  });
  assert.equal(analytics.statusCode, 200);
  const stats = analytics.json();
  assert.equal(stats.days, 14);
  assert.equal(stats.daily.length, 14);
  assert.equal(stats.tables.length, SPOTS_COUNT);
  assert.ok(stats.tables.every((t: { openHours: number }) => t.openHours > 0));

  // Menu management: price + availability round-trip
  const menuBefore = await app.inject({ method: 'GET', url: '/api/menu?locale=uk' });
  const fries = menuBefore.json().find((i: { slug: string }) => i.slug === 'fries');
  const patched = await app.inject({
    method: 'PATCH',
    url: `/api/admin/menu/${fries.id}`,
    headers,
    payload: { priceGrosz: 17_00, isAvailable: false }
  });
  assert.equal(patched.statusCode, 200);
  assert.equal(patched.json().priceGrosz, 17_00);

  const menuAfter = await app.inject({ method: 'GET', url: '/api/menu?locale=uk' });
  assert.ok(!menuAfter.json().some((i: { slug: string }) => i.slug === 'fries'));

  // restore
  await app.inject({
    method: 'PATCH',
    url: `/api/admin/menu/${fries.id}`,
    headers,
    payload: { priceGrosz: 15_00, isAvailable: true }
  });
});

test('admin menu CRUD: create with translations, edit, delete guard', async () => {
  const headers = { 'x-admin-token': 'test-admin-token' };

  const created = await app.inject({
    method: 'POST',
    url: '/api/admin/menu',
    headers,
    payload: {
      category: 'dessert',
      priceGrosz: 22_00,
      translations: [
        { locale: 'uk', name: 'Тірамісу', description: 'Класичний десерт' },
        { locale: 'pl', name: 'Tiramisu' },
        { locale: 'en', name: 'Tiramisu' }
      ]
    }
  });
  assert.equal(created.statusCode, 201);
  const dish = created.json();
  assert.equal(dish.slug, 'tiramisu');
  assert.equal(dish.translations.length, 3);

  // Localized storefront picks it up
  const menuPl = await app.inject({ method: 'GET', url: '/api/menu?locale=pl' });
  assert.ok(menuPl.json().some((i: { name: string }) => i.name === 'Tiramisu'));

  // Edit a translation + category
  const patched = await app.inject({
    method: 'PATCH',
    url: `/api/admin/menu/${dish.id}`,
    headers,
    payload: {
      category: 'snack',
      translations: [{ locale: 'pl', name: 'Tiramisu klasyczne', description: 'Deser włoski' }]
    }
  });
  assert.equal(patched.statusCode, 200);
  assert.equal(patched.json().category, 'snack');
  const plRow = patched.json().translations.find((t: { locale: string }) => t.locale === 'pl');
  assert.equal(plRow.name, 'Tiramisu klasyczne');

  // Fresh dish deletes cleanly
  const deleted = await app.inject({
    method: 'DELETE',
    url: `/api/admin/menu/${dish.id}`,
    headers
  });
  assert.equal(deleted.statusCode, 200);
  assert.deepEqual(deleted.json(), { deleted: true });

  // A dish present in orders is protected (fries were ordered in earlier tests)
  const menuUk = await app.inject({ method: 'GET', url: '/api/menu?locale=uk' });
  const fries = menuUk.json().find((i: { slug: string }) => i.slug === 'fries');
  const blocked = await app.inject({
    method: 'DELETE',
    url: `/api/admin/menu/${fries.id}`,
    headers
  });
  assert.equal(blocked.statusCode, 409);
  assert.equal(blocked.json().error, 'has_orders');
});

test('news is localized, published-only, and ordered by sort order', async () => {
  const pl = await app.inject({ method: 'GET', url: '/api/news?locale=pl' });
  assert.equal(pl.statusCode, 200);
  const cards = pl.json();
  assert.equal(cards.length, 2);
  assert.equal(cards[0].title, 'Druga sala otwarta');
  // The seeded story has an article, so the card opens its own page instead of a link
  assert.equal(cards[0].slug, 'second-hall-open');
  assert.equal(cards[0].linkUrl, null);
  assert.equal(cards[0].hasArticle, true);
  assert.equal(cards[1].linkUrl, '/prices');
  assert.equal(cards[1].hasArticle, false);
  // Ascending sortOrder, seeded 1 then 2
  assert.equal(cards[1].title, 'Zniżka na kartę sportową');

  // Unknown locale falls back to the default locale's copy, not a crash
  const bogus = await app.inject({ method: 'GET', url: '/api/news?locale=xx' });
  assert.equal(bogus.statusCode, 200);
  assert.equal(bogus.json()[0].title, 'Druga sala otwarta');
});

test('admin news CRUD: create, hide, reorder, url guard, delete', async () => {
  const headers = { 'x-admin-token': 'test-admin-token' };

  const created = await app.inject({
    method: 'POST',
    url: '/api/admin/news',
    headers,
    payload: {
      sortOrder: 0,
      imageUrl: '/news/cup.webp',
      linkUrl: 'https://example.com/cup',
      translations: [
        { locale: 'uk', title: 'Турнір', body: 'Реєстрація відкрита' },
        { locale: 'pl', title: 'Turniej' },
        { locale: 'en', title: 'Tournament' }
      ]
    }
  });
  assert.equal(created.statusCode, 201);
  const card = created.json();
  assert.equal(card.title, 'Турнір'); // staff view is uk
  assert.equal(card.isPublished, true);
  assert.equal(card.translations.length, 3);

  // sortOrder 0 puts it in front of the seeded cards on the storefront
  const front = await app.inject({ method: 'GET', url: '/api/news?locale=pl' });
  assert.equal(front.json()[0].title, 'Turniej');
  assert.equal(front.json()[0].imageUrl, '/news/cup.webp');

  // Hidden cards leave the carousel but stay in the staff list
  const hidden = await app.inject({
    method: 'PATCH',
    url: `/api/admin/news/${card.id}`,
    headers,
    payload: { isPublished: false }
  });
  assert.equal(hidden.statusCode, 200);
  assert.equal(hidden.json().isPublished, false);
  const withoutHidden = await app.inject({ method: 'GET', url: '/api/news?locale=pl' });
  assert.ok(!withoutHidden.json().some((n: { title: string }) => n.title === 'Turniej'));
  const staffList = await app.inject({ method: 'GET', url: '/api/admin/news', headers });
  assert.ok(staffList.json().some((n: { id: number }) => n.id === card.id));

  // Polish is the only required copy: a pl-only card is still shown to uk/en
  // visitors, in Polish, rather than dropped from their carousel
  const plOnly = await app.inject({
    method: 'POST',
    url: '/api/admin/news',
    headers,
    payload: { sortOrder: 0, translations: [{ locale: 'pl', title: 'Tylko po polsku' }] }
  });
  assert.equal(plOnly.statusCode, 201);
  for (const locale of ['uk', 'en']) {
    const feed = await app.inject({ method: 'GET', url: `/api/news?locale=${locale}` });
    assert.equal(feed.json()[0].title, 'Tylko po polsku', locale);
  }
  await app.inject({
    method: 'DELETE',
    url: `/api/admin/news/${plOnly.json().id}`,
    headers
  });

  // A translations-only PATCH touches no news_items column — must still work
  const retitled = await app.inject({
    method: 'PATCH',
    url: `/api/admin/news/${card.id}`,
    headers,
    payload: { translations: [{ locale: 'pl', title: 'Turniej klubowy', body: 'Zapisy trwają' }] }
  });
  assert.equal(retitled.statusCode, 200);
  const plRow = retitled.json().translations.find((t: { locale: string }) => t.locale === 'pl');
  assert.equal(plRow.title, 'Turniej klubowy');
  assert.equal(retitled.json().isPublished, false); // untouched by the patch
  // The translations sent replace the set: uk and en were cleared in the editor
  assert.deepEqual(
    retitled.json().translations.map((t: { locale: string }) => t.locale),
    ['pl']
  );

  // Blank clears a URL column
  const cleared = await app.inject({
    method: 'PATCH',
    url: `/api/admin/news/${card.id}`,
    headers,
    payload: { imageUrl: '   ', isPublished: true }
  });
  assert.equal(cleared.json().imageUrl, null);

  // Anything that is not a path or an http(s) URL is rejected on write
  for (const linkUrl of ['javascript:alert(1)', '//evil.example', '/\\evil.example']) {
    const rejected = await app.inject({
      method: 'PATCH',
      url: `/api/admin/news/${card.id}`,
      headers,
      payload: { linkUrl }
    });
    assert.equal(rejected.statusCode, 422);
    assert.equal(rejected.json().error, 'invalid_url');
  }

  const deleted = await app.inject({
    method: 'DELETE',
    url: `/api/admin/news/${card.id}`,
    headers
  });
  assert.equal(deleted.statusCode, 200);
  assert.deepEqual(deleted.json(), { deleted: true });
  const gone = await app.inject({
    method: 'DELETE',
    url: `/api/admin/news/${card.id}`,
    headers
  });
  assert.equal(gone.statusCode, 404);

  // The carousel requires a session, the storefront does not
  const unauthorized = await app.inject({ method: 'GET', url: '/api/admin/news' });
  assert.equal(unauthorized.statusCode, 401);
});

/** A one-part multipart body, the way a browser posts a single file input. */
function multipartFile(filename: string, mimetype: string, bytes: Buffer) {
  const boundary = 'piramidaTestBoundary';
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mimetype}\r\n\r\n`
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    payload: Buffer.concat([head, bytes, tail]),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }
  };
}

/** Smallest valid PNG (1×1 transparent pixel). */
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
);

test('news pages: slug from the Polish headline, article by slug, hidden items 404', async () => {
  const headers = { 'x-admin-token': 'test-admin-token' };

  const created = await app.inject({
    method: 'POST',
    url: '/api/admin/news',
    headers,
    payload: {
      imageUrl: '/news/hall.webp',
      translations: [
        {
          locale: 'pl',
          title: 'Turniej klubowy w maju',
          body: 'Zapisy trwają',
          content:
            '## Format\n\n- 16 graczy\n\n![Sala](/api/uploads/x.webp)\n\nZapisz się na [stronie](/tournaments).'
        },
        { locale: 'uk', title: 'Клубний турнір у травні' }
      ]
    }
  });
  assert.equal(created.statusCode, 201, created.body);
  const card = created.json();
  assert.equal(card.slug, 'turniej-klubowy-w-maju');
  assert.equal(card.hasArticle, true);
  assert.equal(
    card.translations
      .find((t: { locale: string }) => t.locale === 'pl')
      .content.startsWith('## Format'),
    true
  );

  // Same headline again → suffixed slug, never a 500 on the unique index
  const twin = await app.inject({
    method: 'POST',
    url: '/api/admin/news',
    headers,
    payload: { translations: [{ locale: 'pl', title: 'Turniej klubowy w maju' }] }
  });
  assert.equal(twin.statusCode, 201);
  assert.equal(twin.json().slug, 'turniej-klubowy-w-maju-2');
  // A card without article text has no page to lead to
  assert.equal(twin.json().hasArticle, false);

  // The public page in Polish; a uk reader whose locale has a headline but no
  // article text gets the Polish article under the Ukrainian headline
  const pl = await app.inject({ method: 'GET', url: `/api/news/${card.slug}?locale=pl` });
  assert.equal(pl.statusCode, 200);
  assert.equal(pl.json().title, 'Turniej klubowy w maju');
  assert.match(pl.json().content, /^## Format/);
  assert.equal(pl.json().hasArticle, true);
  assert.equal(pl.json().imageUrl, '/news/hall.webp');
  assert.ok(!Number.isNaN(Date.parse(pl.json().publishedAt)));
  const uk = await app.inject({ method: 'GET', url: `/api/news/${card.slug}?locale=uk` });
  assert.equal(uk.json().title, 'Клубний турнір у травні');
  assert.match(uk.json().content, /^## Format/);
  assert.equal(uk.json().hasArticle, true);

  // The list carries the same flag, so the carousel knows which cards open a page
  const list = await app.inject({ method: 'GET', url: '/api/news?locale=pl' });
  const listed = list.json().find((n: { id: number }) => n.id === card.id);
  assert.equal(listed.hasArticle, true);
  assert.equal(listed.slug, card.slug);
  assert.equal('content' in listed, false);

  // Explicit slug is slugified too
  const custom = await app.inject({
    method: 'POST',
    url: '/api/admin/news',
    headers,
    payload: { slug: 'Nowe Stoły!', translations: [{ locale: 'pl', title: 'x' }] }
  });
  assert.equal(custom.json().slug, 'nowe-stoly');

  // Unpublishing takes the page down, not just the card
  await app.inject({
    method: 'PATCH',
    url: `/api/admin/news/${card.id}`,
    headers,
    payload: { isPublished: false }
  });
  const hidden = await app.inject({ method: 'GET', url: `/api/news/${card.slug}?locale=pl` });
  assert.equal(hidden.statusCode, 404);
  const unknown = await app.inject({ method: 'GET', url: '/api/news/no-such-story?locale=pl' });
  assert.equal(unknown.statusCode, 404);

  for (const id of [card.id, twin.json().id, custom.json().id]) {
    await app.inject({ method: 'DELETE', url: `/api/admin/news/${id}`, headers });
  }
});

test('admin image upload: stores by content hash, serves immutable, guards format and size', async () => {
  const auth = { 'x-admin-token': 'test-admin-token' };
  const png = multipartFile('cup.png', 'image/png', ONE_PIXEL_PNG);

  const uploaded = await app.inject({
    method: 'POST',
    url: '/api/admin/images',
    headers: { ...auth, ...png.headers },
    payload: png.payload
  });
  assert.equal(uploaded.statusCode, 201, uploaded.body);
  const { url } = uploaded.json();
  assert.match(url, /^\/api\/uploads\/[0-9a-f]{32}\.png$/);

  // Served back, public and cacheable forever (the name is the content)
  const served = await app.inject({ method: 'GET', url });
  assert.equal(served.statusCode, 200);
  assert.equal(served.headers['content-type'], 'image/png');
  assert.match(String(served.headers['cache-control']), /immutable/);
  assert.equal(served.headers['cross-origin-resource-policy'], 'cross-origin');
  assert.ok(served.rawPayload.equals(ONE_PIXEL_PNG));

  // Same bytes → same URL, no second file
  const again = await app.inject({
    method: 'POST',
    url: '/api/admin/images',
    headers: { ...auth, ...png.headers },
    payload: png.payload
  });
  assert.equal(again.json().url, url);

  // The URL passes the news card's own URL guard
  const card = await app.inject({
    method: 'POST',
    url: '/api/admin/news',
    headers: auth,
    payload: { imageUrl: url, translations: [{ locale: 'uk', title: 'Фото' }] }
  });
  assert.equal(card.statusCode, 201, card.body);
  assert.equal(card.json().imageUrl, url);

  // Format is sniffed, not read off the filename or declared type
  const fakePng = multipartFile('evil.png', 'image/png', Buffer.from('<html>hi</html>'));
  const rejected = await app.inject({
    method: 'POST',
    url: '/api/admin/images',
    headers: { ...auth, ...fakePng.headers },
    payload: fakePng.payload
  });
  assert.equal(rejected.statusCode, 415);
  assert.equal(rejected.json().error, 'unsupported_image');

  // Over the 5 MB cap → 413, and nothing truncated gets stored
  const huge = multipartFile(
    'huge.png',
    'image/png',
    Buffer.concat([ONE_PIXEL_PNG, Buffer.alloc(5 * 1024 * 1024)])
  );
  const tooLarge = await app.inject({
    method: 'POST',
    url: '/api/admin/images',
    headers: { ...auth, ...huge.headers },
    payload: huge.payload
  });
  assert.equal(tooLarge.statusCode, 413);
  assert.equal(tooLarge.json().error, 'file_too_large');

  // JSON where multipart is expected
  const notMultipart = await app.inject({
    method: 'POST',
    url: '/api/admin/images',
    headers: auth,
    payload: { file: 'nope' }
  });
  assert.equal(notMultipart.statusCode, 415);
  assert.equal(notMultipart.json().error, 'expected_multipart');

  const missing = await app.inject({ method: 'GET', url: '/api/uploads/nope.png' });
  assert.equal(missing.statusCode, 404);

  const unauthorized = await app.inject({
    method: 'POST',
    url: '/api/admin/images',
    headers: png.headers,
    payload: png.payload
  });
  assert.equal(unauthorized.statusCode, 401);
});

test('post image import refuses non-public targets before touching the network', async () => {
  const auth = { 'x-admin-token': 'test-admin-token' };
  for (const url of [
    'not a url',
    'ftp://example.com/pic.jpg',
    'http://127.0.0.1:3001/health',
    'http://localhost/admin',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]/',
    'https://user:pw@example.com/post'
  ]) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/images/from-post',
      headers: auth,
      payload: { url }
    });
    assert.equal(res.statusCode, 422, url);
    assert.equal(res.json().error, 'invalid_url', url);
  }

  const unauthorized = await app.inject({
    method: 'POST',
    url: '/api/admin/images/from-post',
    payload: { url: 'https://www.instagram.com/p/abc/' }
  });
  assert.equal(unauthorized.statusCode, 401);
});

test('phones are validated and normalized to E.164', async () => {
  // Garbage rejected
  const bad = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: {
      tableId: 5,
      date: MONDAY,
      startMinute: 17 * 60,
      durationMinutes: 60,
      customerName: 'Bad Phone',
      customerPhone: '12345'
    }
  });
  assert.equal(bad.statusCode, 422);
  assert.equal(bad.json().error, 'invalid_phone');

  // Polish national format normalized with the +48 prefix
  const national = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: {
      tableId: 5,
      date: MONDAY,
      startMinute: 17 * 60,
      durationMinutes: 60,
      customerName: 'National Format',
      customerPhone: '601 234 567'
    }
  });
  assert.equal(national.statusCode, 201);
  assert.equal(national.json().customerPhone, '+48601234567');

  // Ukrainian international number accepted as-is
  const ua = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: {
      tableId: 5,
      date: MONDAY,
      startMinute: 18 * 60,
      durationMinutes: 60,
      customerName: 'UA Guest',
      customerPhone: '+380 67 123 45 67'
    }
  });
  assert.equal(ua.statusCode, 201);
  assert.equal(ua.json().customerPhone, '+380671234567');

  // Registration normalizes too, and login matches any input format
  const reg = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { phone: '601-777-888', name: 'Norm User', password: 'password-123' }
  });
  assert.equal(reg.statusCode, 201);
  assert.equal(reg.json().profile.phone, '+48601777888');

  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { phone: '+48 601 777 888', password: 'password-123' }
  });
  assert.equal(login.statusCode, 200);
});

// Each of the tests below runs behind its own X-Forwarded-For IP (honored by
// trustProxy: 1) so their requests get isolated rate-limit buckets and never
// exhaust the shared 127.0.0.1 quota the other tests rely on.

test('guest phone lookup returns only active bookings and normalizes the query', async () => {
  const ip = { 'x-forwarded-for': '198.51.100.1' };
  const created = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    headers: ip,
    payload: {
      tableId: 3,
      date: MONDAY,
      startMinute: 16 * 60,
      durationMinutes: 60,
      customerName: 'Lookup Guest',
      customerPhone: '+48 512 100 100'
    }
  });
  assert.equal(created.statusCode, 201);
  const { id, startsAt, manageToken } = created.json();

  // National-format query must match the E.164-stored number
  const found = await app.inject({
    method: 'POST',
    url: '/api/bookings/lookup',
    payload: { phone: '512100100' },
    headers: ip
  });
  assert.equal(found.statusCode, 200);
  const summary = found.json().find((b: { startsAt: string }) => b.startsAt === startsAt);
  assert.ok(summary);
  // Knowing a number tells you when — never who, nor how to manage it
  for (const secret of ['id', 'customerName', 'customerPhone', 'manageToken']) {
    assert.equal(secret in summary, false, `lookup must not expose ${secret}`);
  }
  // The number is never taken from a URL, where request and access logs keep it
  // (a GET falls through to /api/bookings/:id and fails its UUID check)
  const viaQuery = await app.inject({
    method: 'GET',
    url: '/api/bookings/lookup?phone=512100100',
    headers: ip
  });
  assert.equal(viaQuery.statusCode, 400);

  // Cancelled bookings drop out of the recovery list
  await app.inject({
    method: 'POST',
    url: `/api/bookings/${id}/cancel`,
    headers: { ...ip, 'x-booking-token': manageToken }
  });
  const afterCancel = await app.inject({
    method: 'POST',
    url: '/api/bookings/lookup',
    payload: { phone: '512100100' },
    headers: ip
  });
  assert.equal(afterCancel.json().length, 0);

  // A number with no bookings returns an empty list, not an error
  const none = await app.inject({
    method: 'POST',
    url: '/api/bookings/lookup',
    payload: { phone: '999888777' },
    headers: ip
  });
  assert.equal(none.statusCode, 200);
  assert.deepEqual(none.json(), []);
});

test('lookup is rate limited to 10 requests per minute', async () => {
  const ip = { 'x-forwarded-for': '198.51.100.2' };
  let limited = false;
  for (let i = 0; i < 11; i++) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/bookings/lookup',
      payload: { phone: '500500500' },
      headers: ip
    });
    if (res.statusCode === 429) {
      limited = true;
      // Distinguishable from bad input, so the client can say "slow down"
      assert.equal(res.json().error, 'rate_limited');
    }
  }
  assert.ok(limited, 'expected a 429 within 11 rapid lookups');
});

test('out-of-range input is a clean 4xx, never a 500', async () => {
  const headers = staff('198.51.100.31');

  // Beyond Postgres `integer` on a public endpoint: rejected by the schema
  const overflow = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: {
      tableId: 1,
      date: SATURDAY,
      startMinute: 16 * 60,
      durationMinutes: 60,
      customerName: 'Overflow',
      customerPhone: '+48 601 000 111',
      items: [{ foodItemId: 3_000_000_000, quantity: 1 }]
    }
  });
  assert.equal(overflow.statusCode, 400);

  // Right shape, impossible calendar date
  const feb31 = await app.inject({
    method: 'POST',
    url: '/api/admin/tournaments',
    headers,
    payload: { startsOn: '2027-02-31', translations: [{ locale: 'en', title: 'Feb cup' }] }
  });
  assert.equal(feb31.statusCode, 422);
  assert.equal(feb31.json().error, 'invalid_date');

  const minAboveMax = await app.inject({
    method: 'POST',
    url: '/api/admin/tournaments',
    headers,
    payload: { minPlayers: 20, maxPlayers: 8, translations: [{ locale: 'en', title: 'Odd cup' }] }
  });
  assert.equal(minAboveMax.statusCode, 422);
  assert.equal(minAboveMax.json().error, 'min_above_max');

  // A translations-only menu edit touches no food_items column
  const renamed = await app.inject({
    method: 'PATCH',
    url: '/api/admin/menu/1',
    headers,
    payload: { translations: [{ locale: 'en', name: 'Fries, renamed' }] }
  });
  assert.equal(renamed.statusCode, 200);
  assert.ok(renamed.json().translations.some((t: { name: string }) => t.name === 'Fries, renamed'));

  // Whitespace is not a name
  const blank = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: {
      tableId: 2,
      date: SATURDAY,
      startMinute: 16 * 60,
      durationMinutes: 60,
      customerName: '   ',
      customerPhone: '+48 601 000 112'
    }
  });
  assert.equal(blank.statusCode, 422);
  assert.equal(blank.json().error, 'invalid_name');
});

test('failed create with an unknown food item leaves no phantom booking', async () => {
  const ip = { 'x-forwarded-for': '198.51.100.3' };
  const slot = { tableId: 3, date: MONDAY, startMinute: 17 * 60, durationMinutes: 60 };

  const bad = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    headers: ip,
    payload: {
      ...slot,
      customerName: 'Rollback',
      customerPhone: '+48 512 200 200',
      items: [{ foodItemId: 99999, quantity: 1 }]
    }
  });
  assert.equal(bad.statusCode, 422);
  assert.equal(bad.json().error, 'unknown_food_item');

  // The rolled-back attempt must not have held the slot
  const good = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    headers: ip,
    payload: { ...slot, customerName: 'After Rollback', customerPhone: '+48 512 200 201' }
  });
  assert.equal(good.statusCode, 201);
});

test('extend colliding with a later booking on the same table returns 409', async () => {
  const ip = { 'x-forwarded-for': '198.51.100.4' };
  const first = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    headers: ip,
    payload: {
      tableId: 3,
      date: MONDAY,
      startMinute: 18 * 60,
      durationMinutes: 60,
      customerName: 'Extend A',
      customerPhone: '+48 512 300 300'
    }
  });
  assert.equal(first.statusCode, 201);
  const firstId = first.json().id;
  const firstManage = { 'x-booking-token': first.json().manageToken };

  // A later booking leaves a 19–20 gap after the first (18–19)
  const later = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    headers: ip,
    payload: {
      tableId: 3,
      date: MONDAY,
      startMinute: 20 * 60,
      durationMinutes: 60,
      customerName: 'Extend B',
      customerPhone: '+48 512 300 301'
    }
  });
  assert.equal(later.statusCode, 201);

  const extendFirst = () =>
    app.inject({
      method: 'POST',
      url: `/api/bookings/${firstId}/extend`,
      headers: { ...ip, ...firstManage },
      payload: { additionalMinutes: 30 }
    });

  // Half an hour at a time into the free gap: 18–19:30, then 18–20
  const ok = await extendFirst();
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().tableTotalGrosz, 1.5 * BILLIARD_HOUR);
  const again = await extendFirst();
  assert.equal(again.statusCode, 200);
  assert.equal(again.json().tableTotalGrosz, 2 * BILLIARD_HOUR);

  // One more would overlap the 20–21 booking → EXCLUDE fires, nothing changes
  const collide = await extendFirst();
  assert.equal(collide.statusCode, 409);
  assert.equal(collide.json().error, 'slot_taken');
});

test('bookings in the past are rejected on public and admin create', async () => {
  const ip = { 'x-forwarded-for': '198.51.100.5' };
  const lastMonday = pastDate(1);

  const pub = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    headers: ip,
    payload: {
      tableId: 1,
      date: lastMonday,
      startMinute: 16 * 60,
      durationMinutes: 60,
      customerName: 'Past',
      customerPhone: '+48 512 400 400'
    }
  });
  assert.equal(pub.statusCode, 422);
  assert.equal(pub.json().error, 'start_in_past');

  const admin = await app.inject({
    method: 'POST',
    url: '/api/admin/bookings',
    headers: { ...ip, 'x-admin-token': 'test-admin-token' },
    payload: {
      tableId: 1,
      date: lastMonday,
      startMinute: 16 * 60,
      durationMinutes: 60,
      customerName: 'Past Admin',
      customerPhone: '+48 512 400 401'
    }
  });
  assert.equal(admin.statusCode, 422);
  assert.equal(admin.json().error, 'start_in_past');
});

test('active booking: public cancel is rejected, admin cancel succeeds', async () => {
  const ip = { 'x-forwarded-for': '198.51.100.6' };
  const { db, pool } = createDb(TEST_URL);
  // On the half-hour grid, like everything the API writes: the slot that is
  // under way now, for two hours
  const SLOT = 30 * 60_000;
  const slotStart = Math.floor(Date.now() / SLOT) * SLOT;
  const [row] = await db
    .insert(bookings)
    .values({
      tableId: 1,
      customerName: 'Active Now',
      customerPhone: '+48512500500',
      startsAt: new Date(slotStart),
      endsAt: new Date(slotStart + 4 * SLOT),
      // Written straight to the table, so the rate the API would have locked in
      // has to be supplied here too
      hourlyRateGrosz: BILLIARD_HOUR,
      manageTokenHash: hashManageToken('the-active-guests-secret')
    })
    .returning({ id: bookings.id });
  await pool.end();
  assert.ok(row);

  // Public cancel only allows upcoming bookings
  const pub = await app.inject({
    method: 'POST',
    url: `/api/bookings/${row.id}/cancel`,
    headers: { ...ip, 'x-booking-token': 'the-active-guests-secret' }
  });
  assert.equal(pub.statusCode, 409);
  assert.equal(pub.json().error, 'only_upcoming_can_be_cancelled');

  // Staff may cancel an in-progress booking
  const admin = await app.inject({
    method: 'POST',
    url: `/api/admin/bookings/${row.id}/cancel`,
    headers: { ...ip, 'x-admin-token': 'test-admin-token' }
  });
  assert.equal(admin.statusCode, 200);
  assert.equal(admin.json().phase, 'cancelled');
});

test('auth-disabled mode: auth/admin return 503 but guest booking still works', async () => {
  // No adminToken and no jwtSecret → accounts + admin are fully optional/off
  const disabled = await buildApp({ databaseUrl: TEST_URL, logger: false });
  await disabled.ready();
  try {
    const ip = { 'x-forwarded-for': '198.51.100.7' };

    const login = await disabled.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: ip,
      payload: { phone: '+48600000009', password: 'whatever-pass' }
    });
    assert.equal(login.statusCode, 503);
    assert.equal(login.json().error, 'auth_disabled');

    const register = await disabled.inject({
      method: 'POST',
      url: '/api/auth/register',
      headers: ip,
      payload: { phone: '+48600000010', name: 'Nobody', password: 'whatever-pass' }
    });
    assert.equal(register.statusCode, 503);

    const adminStats = await disabled.inject({
      method: 'GET',
      url: '/api/admin/stats',
      headers: ip
    });
    assert.equal(adminStats.statusCode, 503);
    assert.equal(adminStats.json().error, 'admin_disabled');

    // Booking without auth is unaffected — guests never needed accounts
    const guest = await disabled.inject({
      method: 'POST',
      url: '/api/bookings',
      headers: ip,
      payload: {
        tableId: 1,
        date: SATURDAY,
        startMinute: 15 * 60,
        durationMinutes: 60,
        customerName: 'No Auth Guest',
        customerPhone: '+48600000011'
      }
    });
    assert.equal(guest.statusCode, 201);
    assert.equal(guest.json().discountGrosz, 0);
  } finally {
    await disabled.close();
  }
});

test('auth cookies: login sets an HttpOnly token + flag, the cookie authenticates, logout clears', async () => {
  const ip = { 'x-forwarded-for': '198.51.100.9' };
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: ip,
    payload: { phone: '+48 600 700 800', password: 'secret-pass-1' }
  });
  assert.equal(login.statusCode, 200);

  const tokenCookie = login.cookies.find(c => c.name === 'token');
  const flagCookie = login.cookies.find(c => c.name === 'piramida.auth');
  assert.ok(tokenCookie, 'token cookie set');
  assert.equal(tokenCookie.httpOnly, true);
  assert.ok(flagCookie, 'readable flag cookie set');
  assert.notEqual(flagCookie.httpOnly, true);

  // The cookie alone (no Authorization header) authenticates
  const me = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: ip,
    cookies: { token: tokenCookie.value }
  });
  assert.equal(me.statusCode, 200);
  assert.equal(me.json().phone, '+48600700800');

  // Logout clears both cookies (expired Set-Cookie)
  const logout = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: ip });
  assert.equal(logout.statusCode, 200);
  const cleared = logout.cookies.find(c => c.name === 'token');
  assert.ok(cleared && (cleared.value === '' || cleared.maxAge === 0 || cleared.expires));
});

test('admin session cookie authenticates admin requests; bad token is rejected', async () => {
  const ip = { 'x-forwarded-for': '198.51.100.10' };

  const bad = await app.inject({
    method: 'POST',
    url: '/api/admin/session',
    headers: ip,
    payload: { token: 'wrong-token' }
  });
  assert.equal(bad.statusCode, 401);

  const session = await app.inject({
    method: 'POST',
    url: '/api/admin/session',
    headers: ip,
    payload: { token: 'test-admin-token' }
  });
  assert.equal(session.statusCode, 200);
  const adminCookie = session.cookies.find(c => c.name === 'admin_token');
  assert.ok(adminCookie && adminCookie.httpOnly === true, 'HttpOnly admin cookie set');

  // The cookie authenticates an admin request without the x-admin-token header
  const stats = await app.inject({
    method: 'GET',
    url: '/api/admin/stats',
    headers: ip,
    cookies: { admin_token: adminCookie.value }
  });
  assert.equal(stats.statusCode, 200);

  // The cookie is a signed, expiring session scoped to the API — not the
  // master secret, and not sent along with every page request. To all of the
  // API, so the limiter's staff exemption sees it on the public routes the
  // panel calls too; the copy on the older, narrower path is cleared.
  assert.notEqual(adminCookie.value, 'test-admin-token');
  assert.equal(adminCookie.path, '/api');
  const legacy = session.cookies.find(c => c.name === 'admin_token' && c.path === '/api/admin');
  assert.ok(legacy && legacy.value === '', 'the session on the old path is cleared');

  // A forged or expired session is refused
  const [, signature] = adminCookie.value.split('.');
  const expired = await app.inject({
    method: 'GET',
    url: '/api/admin/stats',
    headers: ip,
    cookies: { admin_token: `${Date.now() - 1000}.${signature}` }
  });
  assert.equal(expired.statusCode, 401);
});

test('staff stay signed in for 30 days, renewed while the panel is in use', async () => {
  const ip = { 'x-forwarded-for': '198.51.100.11' };
  const DAY_MS = 24 * 3_600_000;
  const THIRTY_DAYS_S = 30 * 24 * 3600;

  const login = await app.inject({
    method: 'POST',
    url: '/api/admin/session',
    headers: ip,
    payload: { token: 'test-admin-token' }
  });
  // Both cookies survive a browser restart (they used to be session cookies)
  for (const name of ['admin_token', 'piramida.admin']) {
    assert.equal(login.cookies.find(c => c.name === name)?.maxAge, THIRTY_DAYS_S, name);
  }

  // A fresh session is not reissued on every request…
  const fresh = await app.inject({
    method: 'GET',
    url: '/api/admin/stats',
    headers: { ...ip, cookie: `admin_token=${issueAdminSession('test-admin-token')}` }
  });
  assert.equal(fresh.statusCode, 200);
  assert.equal(fresh.cookies.length, 0);

  // …but one issued 20 days ago (10 left) comes back with a new 30-day one
  const old = issueAdminSession('test-admin-token', Date.now() - 20 * DAY_MS);
  const used = await app.inject({
    method: 'GET',
    url: '/api/admin/stats',
    headers: { ...ip, cookie: `admin_token=${old}` }
  });
  assert.equal(used.statusCode, 200);
  const renewed = used.cookies.find(c => c.name === 'admin_token');
  assert.ok(renewed && renewed.value !== old, 'session reissued');
  assert.equal(renewed.maxAge, THIRTY_DAYS_S);
  assert.ok(Number(renewed.value.split('.')[0]) > Date.now() + 29 * DAY_MS);

  // The x-admin-token header never gets a cookie
  const header = await app.inject({
    method: 'GET',
    url: '/api/admin/stats',
    headers: { ...ip, 'x-admin-token': 'test-admin-token' }
  });
  assert.equal(header.cookies.length, 0);
});

test('guessing the admin secret is throttled on every admin route', async () => {
  const ip = { 'x-forwarded-for': '198.51.100.44' };
  let throttled = false;
  for (let i = 0; i < 12; i++) {
    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/stats',
      headers: { ...ip, 'x-admin-token': `guess-${i}` }
    });
    if (res.statusCode === 429) {
      throttled = true;
      assert.equal(res.json().error, 'rate_limited');
      break;
    }
    assert.equal(res.statusCode, 401);
  }
  assert.ok(throttled, 'expected a 429 after repeated wrong admin tokens');

  // Blocked even with the right secret until the window passes…
  const right = await app.inject({
    method: 'GET',
    url: '/api/admin/stats',
    headers: { ...ip, 'x-admin-token': 'test-admin-token' }
  });
  assert.equal(right.statusCode, 429);

  // …while other addresses are unaffected
  const other = await app.inject({
    method: 'GET',
    url: '/api/admin/stats',
    headers: staff('198.51.100.45')
  });
  assert.equal(other.statusCode, 200);

  // …and so is a member of staff already signed in on the blocked address:
  // the desk shares it with every guest on the club Wi-Fi, whose guesses
  // must not lock the panel
  const signedIn = await app.inject({
    method: 'GET',
    url: '/api/admin/stats',
    headers: ip,
    cookies: { admin_token: issueAdminSession('test-admin-token') }
  });
  assert.equal(signedIn.statusCode, 200);
});

test('a dead session cookie is refused, but is not a guess at the secret', async () => {
  // After the key is rotated every open panel polls with its old cookie; were
  // those counted, the desk could not sign in with the new key
  const ip = { 'x-forwarded-for': '198.51.100.46' };
  for (let i = 0; i < 12; i++) {
    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/stats',
      headers: ip,
      cookies: { admin_token: issueAdminSession('the-key-before-rotation') }
    });
    assert.equal(res.statusCode, 401);
  }
  const login = await app.inject({
    method: 'POST',
    url: '/api/admin/session',
    headers: ip,
    payload: { token: 'test-admin-token' }
  });
  assert.equal(login.statusCode, 200);
});

/** The next EU fall-back Sunday (last Sunday of October) at least a day out. */
function nextFallBackSunday(): string {
  const now = new Date();
  for (const year of [now.getUTCFullYear(), now.getUTCFullYear() + 1]) {
    const day = new Date(Date.UTC(year, 9, 31));
    day.setUTCDate(31 - day.getUTCDay());
    if (day.getTime() > now.getTime() + 86_400_000) return day.toISOString().slice(0, 10);
  }
  throw new Error('unreachable');
}

test('booking on a DST fall-back date computes correct Warsaw instants', async () => {
  // The fall-back Sunday is a 25-hour day; 15:00 Warsaw is CET (UTC+1) that
  // afternoon, so the stored instant must be 14:00Z — not 13:00Z. Computed,
  // not hardcoded (a fixed date silently turns into "start in the past"), and
  // booked from the desk, which isn't bound by the guests' 14-day horizon.
  const date = nextFallBackSunday();
  const avail = await app.inject({ method: 'GET', url: `/api/availability?date=${date}` });
  assert.equal(avail.statusCode, 200);
  assert.equal(avail.json().open, 15);
  assert.equal(avail.json().close, 23);

  const res = await app.inject({
    method: 'POST',
    url: '/api/admin/bookings',
    headers: { 'x-admin-token': 'test-admin-token', 'x-forwarded-for': '198.51.100.8' },
    payload: {
      tableId: 1,
      date,
      startMinute: 15 * 60,
      durationMinutes: 120,
      customerName: 'DST Guest',
      customerPhone: '+48512600600'
    }
  });
  assert.equal(res.statusCode, 201);
  assert.equal(res.json().startsAt, `${date}T14:00:00.000Z`);
  assert.equal(res.json().endsAt, `${date}T16:00:00.000Z`);
});

test('guests book at most 14 days ahead and hold at most 3 upcoming bookings per phone', async () => {
  const ip = { 'x-forwarded-for': '198.51.100.41' };
  const book = (date: string, tableId: number, phone = '+48 602 111 333') =>
    app.inject({
      method: 'POST',
      url: '/api/bookings',
      headers: ip,
      payload: {
        tableId,
        date,
        startMinute: 20 * 60,
        durationMinutes: 60,
        customerName: 'Limit Guest',
        customerPhone: phone
      }
    });

  const tooFar = await book(
    nextDate(1).replace(/^\d{4}/, y => String(Number(y) + 1)),
    1
  );
  assert.equal(tooFar.statusCode, 422);
  assert.equal(tooFar.json().error, 'booking_too_far');

  // Three upcoming bookings on one phone are fine; the fourth is refused
  // Thursday 20:00 — a slot no other test books
  const thursday = nextDate(4);
  for (const tableId of [1, 2, 3]) {
    assert.equal((await book(thursday, tableId)).statusCode, 201);
  }
  const fourth = await book(thursday, 4);
  assert.equal(fourth.statusCode, 409);
  assert.equal(fourth.json().error, 'too_many_bookings');

  // Another phone is unaffected
  assert.equal((await book(thursday, 4, '+48 602 111 334')).statusCode, 201);
});

test('the global limit allows 100 requests a minute per visitor, staff exempt', async () => {
  // Production defaults: twenty quick page loads (about five requests each)
  // from one visitor pass, the next request is refused
  const defaults = await buildApp({
    databaseUrl: TEST_URL,
    logger: false,
    uploadsDir,
    adminToken: 'test-admin-token'
  });
  try {
    const headers = { 'x-forwarded-for': '198.51.100.77' };
    for (let i = 0; i < 100; i++) {
      const res = await defaults.inject({ method: 'GET', url: '/api/venue-config', headers });
      assert.notEqual(res.statusCode, 429, `request ${i + 1} of a page-load burst was refused`);
    }
    const flood = await defaults.inject({ method: 'GET', url: '/api/venue-config', headers });
    assert.equal(flood.statusCode, 429);

    // Staff at the desk share the club's address with guests: a valid
    // session is not counted, so the panel keeps working…
    const staffHeaders = {
      ...headers,
      cookie: `admin_token=${issueAdminSession('test-admin-token')}`
    };
    for (let i = 0; i < 5; i++) {
      const res = await defaults.inject({
        method: 'GET',
        url: '/api/venue-config',
        headers: staffHeaders
      });
      assert.equal(res.statusCode, 200);
    }
    // …while a forged or expired one is
    const forged = { ...headers, cookie: 'admin_token=9999999999999.forged' };
    const res = await defaults.inject({ method: 'GET', url: '/api/venue-config', headers: forged });
    assert.equal(res.statusCode, 429);
  } finally {
    await defaults.close();
  }
});

test('the public forms need a solved bot check once Turnstile is configured', async () => {
  const solvedFor = new Map<string, string>([
    ['good-booking', 'booking'],
    ['good-register', 'register']
  ]);
  const siteverify = (async (_url: string | URL | Request, init: RequestInit = {}) => {
    const action = solvedFor.get((init.body as URLSearchParams).get('response') ?? '');
    return new Response(
      JSON.stringify(
        action ? { success: true, action, hostname: 'billiard-piramida.pl' } : { success: false }
      )
    );
  }) as typeof fetch;
  const guarded = await buildApp({
    databaseUrl: TEST_URL,
    logger: false,
    uploadsDir,
    jwtSecret: 'test-jwt-secret',
    rateLimitMax: 1000,
    bookingCreateLimit: 1000,
    turnstile: {
      secret: 'test',
      hostnames: ['billiard-piramida.pl'],
      acceptTestingKeys: false,
      fetch: siteverify
    }
  });
  try {
    const forms = [
      {
        url: '/api/bookings',
        payload: {
          tableId: 1,
          date: MONDAY,
          startMinute: 18 * 60,
          durationMinutes: 60,
          customerName: 'Bot Check',
          customerPhone: '+48 602 111 336'
        }
      },
      {
        url: '/api/auth/register',
        payload: { phone: '+48 602 111 337', name: 'Bot Check', password: 'secret-pass-1' }
      },
      {
        url: '/api/tournaments/seat-counting-cup/register',
        payload: { name: 'Bot Check', phone: '+48 602 111 338' }
      }
    ];
    for (const form of forms) {
      for (const headers of [{}, { 'x-turnstile-token': 'unsolved' }]) {
        const res = await guarded.inject({ method: 'POST', ...form, headers });
        assert.equal(res.statusCode, 403, `${form.url} without a solved token`);
        assert.equal(res.json().error, 'bot_check_failed');
      }
    }
    // A token solved for another form does not open this one…
    const register = forms[1]!;
    const wrongAction = await guarded.inject({
      method: 'POST',
      ...register,
      headers: { 'x-turnstile-token': 'good-booking' }
    });
    assert.equal(wrongAction.statusCode, 403);
    // …its own does, once: Siteverify accepts a token again, this server does not
    const passed = await guarded.inject({
      method: 'POST',
      ...register,
      headers: { 'x-turnstile-token': 'good-register' }
    });
    assert.equal(passed.statusCode, 201);
    const replayed = await guarded.inject({
      method: 'POST',
      ...register,
      headers: { 'x-turnstile-token': 'good-register' }
    });
    assert.equal(replayed.statusCode, 403);
    assert.equal(replayed.json().error, 'bot_check_failed');
  } finally {
    await guarded.close();
  }
});

test('public booking creation is limited per IP', async () => {
  const limited = await buildApp({
    databaseUrl: TEST_URL,
    logger: false,
    uploadsDir,
    rateLimitMax: 1000
    // bookingCreateLimit left at its production default
  });
  try {
    let refused = false;
    for (let i = 0; i < 12 && !refused; i++) {
      const res = await limited.inject({
        method: 'POST',
        url: '/api/bookings',
        headers: { 'x-forwarded-for': '198.51.100.42' },
        // Invalid on purpose: the limit counts attempts, not just successes
        payload: {
          tableId: 1,
          date: MONDAY,
          startMinute: 3 * 60,
          durationMinutes: 60,
          customerName: 'X',
          customerPhone: '+48 602 111 335'
        }
      });
      if (res.statusCode === 429) {
        refused = true;
        assert.equal(res.json().error, 'rate_limited');
      }
    }
    assert.ok(refused, 'expected a 429 within 12 rapid booking attempts');
  } finally {
    await limited.close();
  }
});

/* Tournaments. The seeded pyramid tournament carries a fixed real-world
 * deadline, so only its copy and counters are asserted here — anything that
 * depends on "is registration open right now" builds its own tournament with
 * dates computed from today. */

/** Staff calls carry the test's own IP too: the shared 127.0.0.1 bucket is
 *  long spent by the time these tests run. */
function staff(ip: string) {
  return { 'x-admin-token': 'test-admin-token', 'x-forwarded-for': ip };
}

/** Create a tournament through the admin API and return its DTO. */
async function createTournament(ip: string, payload: Record<string, unknown>) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/admin/tournaments',
    headers: staff(ip),
    payload: {
      status: 'registration',
      translations: [
        { locale: 'uk', title: 'Тестовий турнір' },
        { locale: 'pl', title: 'Turniej testowy' },
        { locale: 'en', title: 'Test tournament' }
      ],
      ...payload
    }
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
}

test('tournaments are localized, seat counts start empty, unknown slugs 404', async () => {
  const pl = await app.inject({ method: 'GET', url: '/api/tournaments?locale=pl' });
  assert.equal(pl.statusCode, 200);
  const seeded = pl.json().find((t: { slug: string }) => t.slug === 'pyramid-tournament');
  assert.ok(seeded, 'seeded pyramid tournament is missing');
  assert.equal(seeded.title, 'Turniej piramidy');
  assert.equal(seeded.minPlayers, 16);
  assert.equal(seeded.maxPlayers, 16);
  assert.equal(seeded.confirmedCount, 0);
  assert.equal(seeded.pendingCount, 0);
  // No date until the roster fills — that is the whole point of the announcement
  assert.equal(seeded.startsOn, null);
  // What the page's Event markup reads: the end hour (none yet) and when it was added
  assert.equal(seeded.endHour, null);
  assert.ok(!Number.isNaN(Date.parse(seeded.createdAt)), 'createdAt is not a date');

  const uk = await app.inject({
    method: 'GET',
    url: '/api/tournaments/pyramid-tournament?locale=uk'
  });
  assert.equal(uk.statusCode, 200);
  assert.equal(uk.json().title, 'Турнір з піраміди');

  // Unknown locale falls back to the default locale's copy, not a crash
  const bogus = await app.inject({
    method: 'GET',
    url: '/api/tournaments/pyramid-tournament?locale=xx'
  });
  assert.equal(bogus.json().title, 'Turniej piramidy');

  const missing = await app.inject({ method: 'GET', url: '/api/tournaments/no-such-cup' });
  assert.equal(missing.statusCode, 404);
});

test('sign-up holds a pending seat, staff confirm it, duplicates are refused', async () => {
  const ip = { 'x-forwarded-for': '198.51.100.20' };
  const otherIp = { 'x-forwarded-for': '198.51.100.21' };
  const created = await createTournament('198.51.100.20', {
    slug: 'seat-counting-cup',
    registrationDeadline: nextDate(5),
    minPlayers: 2,
    maxPlayers: 2
  });
  assert.equal(created.registrationState, 'open');

  const first = await app.inject({
    method: 'POST',
    url: '/api/tournaments/seat-counting-cup/register',
    headers: ip,
    payload: { name: '  Anna Nowak  ', phone: '512 300 300' }
  });
  assert.equal(first.statusCode, 201);
  assert.equal(first.json().status, 'pending');
  assert.equal(first.json().tournament.pendingCount, 1);
  assert.equal(first.json().tournament.confirmedCount, 0);

  // Same player, national format this time — the E.164 normalization must catch it
  const duplicate = await app.inject({
    method: 'POST',
    url: '/api/tournaments/seat-counting-cup/register',
    headers: ip,
    payload: { name: 'Anna Nowak', phone: '+48512300300' }
  });
  assert.equal(duplicate.statusCode, 409);
  assert.equal(duplicate.json().error, 'already_registered');

  const badPhone = await app.inject({
    method: 'POST',
    url: '/api/tournaments/seat-counting-cup/register',
    headers: ip,
    payload: { name: 'Anna Nowak', phone: '12345' }
  });
  assert.equal(badPhone.statusCode, 422);
  assert.equal(badPhone.json().error, 'invalid_phone');

  // The roster — names and phones — is staff-only, and the name arrived trimmed
  const roster = await app.inject({
    method: 'GET',
    url: `/api/admin/tournaments/${created.id}/registrations`,
    headers: staff('198.51.100.20')
  });
  assert.equal(roster.statusCode, 200);
  assert.equal(roster.json().length, 1);
  assert.equal(roster.json()[0].name, 'Anna Nowak');
  assert.equal(roster.json()[0].phone, '+48512300300');
  assert.equal(roster.json()[0].status, 'pending');

  const confirmed = await app.inject({
    method: 'PATCH',
    url: `/api/admin/tournaments/${created.id}/registrations/${roster.json()[0].id}`,
    headers: staff('198.51.100.20'),
    payload: { status: 'confirmed' }
  });
  assert.equal(confirmed.statusCode, 200);

  const afterConfirm = await app.inject({
    method: 'GET',
    url: '/api/tournaments/seat-counting-cup'
  });
  assert.equal(afterConfirm.json().confirmedCount, 1);
  assert.equal(afterConfirm.json().pendingCount, 0);

  // Second seat fills the roster; the third finds it full
  const second = await app.inject({
    method: 'POST',
    url: '/api/tournaments/seat-counting-cup/register',
    headers: otherIp,
    payload: { name: 'Piotr Lis', phone: '512 300 301' }
  });
  assert.equal(second.statusCode, 201);
  assert.equal(second.json().tournament.registrationState, 'full');

  const third = await app.inject({
    method: 'POST',
    url: '/api/tournaments/seat-counting-cup/register',
    headers: otherIp,
    payload: { name: 'Late Comer', phone: '512 300 302' }
  });
  assert.equal(third.statusCode, 409);
  assert.equal(third.json().error, 'tournament_full');
});

test('drafts stay private and a passed deadline shuts sign-ups', async () => {
  const ip = { 'x-forwarded-for': '198.51.100.22' };
  const draft = await createTournament('198.51.100.22', { slug: 'secret-cup', status: 'draft' });
  assert.equal(draft.status, 'draft');

  const list = await app.inject({ method: 'GET', url: '/api/tournaments' });
  assert.ok(!list.json().some((t: { slug: string }) => t.slug === 'secret-cup'));
  const direct = await app.inject({ method: 'GET', url: '/api/tournaments/secret-cup' });
  assert.equal(direct.statusCode, 404);
  // A draft is invisible even to a would-be registrant, not merely unlisted
  const blind = await app.inject({
    method: 'POST',
    url: '/api/tournaments/secret-cup/register',
    headers: ip,
    payload: { name: 'Sneaky', phone: '512 400 400' }
  });
  assert.equal(blind.statusCode, 404);

  const expired = await createTournament('198.51.100.22', {
    slug: 'expired-cup',
    registrationDeadline: pastDate(3)
  });
  assert.equal(expired.registrationState, 'deadline_passed');
  const late = await app.inject({
    method: 'POST',
    url: '/api/tournaments/expired-cup/register',
    headers: ip,
    payload: { name: 'Too Late', phone: '512 400 401' }
  });
  assert.equal(late.statusCode, 409);
  assert.equal(late.json().error, 'registration_closed');

  // Sign-ups that close after the first ball is struck are a data-entry slip
  const backwards = await app.inject({
    method: 'POST',
    url: '/api/admin/tournaments',
    headers: staff('198.51.100.22'),
    payload: {
      slug: 'backwards-cup',
      startsOn: '2026-09-01',
      registrationDeadline: '2026-09-05',
      translations: [{ locale: 'en', title: 'Backwards cup' }]
    }
  });
  assert.equal(backwards.statusCode, 422);
  assert.equal(backwards.json().error, 'deadline_after_start');
});

test('a refused tournament edit leaves the row untouched', async () => {
  const headers = staff('198.51.100.23');
  const created = await app.inject({
    method: 'POST',
    url: '/api/admin/tournaments',
    headers,
    payload: {
      slug: 'rollback-cup',
      startsOn: '2027-03-10',
      registrationDeadline: '2027-03-01',
      translations: [{ locale: 'en', title: 'Rollback cup' }]
    }
  });
  assert.equal(created.statusCode, 201);
  const id = created.json().id;

  // Moving only the deadline past the (unchanged) start is judged against the
  // merged row — and the refusal must not have been saved anyway
  const patched = await app.inject({
    method: 'PATCH',
    url: `/api/admin/tournaments/${id}`,
    headers,
    payload: {
      registrationDeadline: '2027-03-20',
      translations: [{ locale: 'en', title: 'Renamed cup' }]
    }
  });
  assert.equal(patched.statusCode, 422);
  assert.equal(patched.json().error, 'deadline_after_start');

  const list = await app.inject({ method: 'GET', url: '/api/admin/tournaments', headers });
  const stored = list.json().find((t: { id: number }) => t.id === id);
  assert.equal(stored.registrationDeadline, '2027-03-01');
  assert.equal(stored.title, 'Rollback cup');
});

test('admin roster: walk-ins, the delete guard, and cancelling frees a seat', async () => {
  const created = await createTournament('198.51.100.24', {
    slug: 'walk-in-cup',
    registrationDeadline: nextDate(5),
    minPlayers: 4
  });

  // Someone at the desk with the fee in hand: staff add them already confirmed
  const walkIn = await app.inject({
    method: 'POST',
    url: `/api/admin/tournaments/${created.id}/registrations`,
    headers: staff('198.51.100.24'),
    payload: { name: 'Desk Player', phone: '512 500 500' }
  });
  assert.equal(walkIn.statusCode, 201);
  assert.equal(walkIn.json().status, 'confirmed');
  assert.equal(walkIn.json().userId, null);

  const dupe = await app.inject({
    method: 'POST',
    url: `/api/admin/tournaments/${created.id}/registrations`,
    headers: staff('198.51.100.24'),
    payload: { name: 'Desk Player', phone: '+48512500500' }
  });
  assert.equal(dupe.statusCode, 409);

  const withSeat = await app.inject({ method: 'GET', url: '/api/tournaments/walk-in-cup' });
  assert.equal(withSeat.json().confirmedCount, 1);

  // Deleting would cascade the roster away — refuse while anyone holds a seat
  const guarded = await app.inject({
    method: 'DELETE',
    url: `/api/admin/tournaments/${created.id}`,
    headers: staff('198.51.100.24')
  });
  assert.equal(guarded.statusCode, 409);
  assert.equal(guarded.json().error, 'has_registrations');

  const cancelled = await app.inject({
    method: 'PATCH',
    url: `/api/admin/tournaments/${created.id}/registrations/${walkIn.json().id}`,
    headers: staff('198.51.100.24'),
    payload: { status: 'cancelled' }
  });
  assert.equal(cancelled.statusCode, 200);
  const freed = await app.inject({ method: 'GET', url: '/api/tournaments/walk-in-cup' });
  assert.equal(freed.json().confirmedCount, 0);

  const deleted = await app.inject({
    method: 'DELETE',
    url: `/api/admin/tournaments/${created.id}`,
    headers: staff('198.51.100.24')
  });
  assert.equal(deleted.statusCode, 200);
  const gone = await app.inject({ method: 'GET', url: '/api/tournaments/walk-in-cup' });
  assert.equal(gone.statusCode, 404);

  // The roster requires a session, the storefront counters do not
  const unauthorized = await app.inject({ method: 'GET', url: '/api/admin/tournaments' });
  assert.equal(unauthorized.statusCode, 401);
});

test('a cancelled seat can be taken again by the same player', async () => {
  const ip = { 'x-forwarded-for': '198.51.100.23' };
  const created = await createTournament('198.51.100.23', {
    slug: 'second-chance-cup',
    registrationDeadline: nextDate(5)
  });

  const first = await app.inject({
    method: 'POST',
    url: '/api/tournaments/second-chance-cup/register',
    headers: ip,
    payload: { name: 'Returning Player', phone: '512 600 600' }
  });
  assert.equal(first.statusCode, 201);

  const roster = await app.inject({
    method: 'GET',
    url: `/api/admin/tournaments/${created.id}/registrations`,
    headers: staff('198.51.100.23')
  });
  await app.inject({
    method: 'PATCH',
    url: `/api/admin/tournaments/${created.id}/registrations/${roster.json()[0].id}`,
    headers: staff('198.51.100.23'),
    payload: { status: 'cancelled' }
  });

  // Re-registering reuses the row rather than tripping the unique index
  const again = await app.inject({
    method: 'POST',
    url: '/api/tournaments/second-chance-cup/register',
    headers: ip,
    payload: { name: 'Returning Player', phone: '512 600 600' }
  });
  assert.equal(again.statusCode, 201);
  assert.equal(again.json().tournament.pendingCount, 1);

  const stillOne = await app.inject({
    method: 'GET',
    url: `/api/admin/tournaments/${created.id}/registrations`,
    headers: staff('198.51.100.23')
  });
  assert.equal(stillOne.json().length, 1);
});

test('an unpaid sign-up stops holding its seat after the hold period', async () => {
  const ip = { 'x-forwarded-for': '198.51.100.43' };
  const created = await createTournament('198.51.100.43', {
    slug: 'lapsing-cup',
    registrationDeadline: nextDate(5),
    maxPlayers: 2
  });
  const register = (name: string, phone: string) =>
    app.inject({
      method: 'POST',
      url: '/api/tournaments/lapsing-cup/register',
      headers: ip,
      payload: { name, phone }
    });

  assert.equal((await register('First', '512 700 001')).statusCode, 201);
  const second = await register('Second', '512 700 002');
  assert.equal(second.json().tournament.registrationState, 'full');

  // The first sign-up was never paid and has outlived its hold
  const { db, pool } = createDb(TEST_URL);
  await db
    .update(tournamentRegistrations)
    .set({ createdAt: new Date(Date.now() - PENDING_SEAT_HOLD_MS - 60_000) })
    .where(eq(tournamentRegistrations.phone, '+48512700001'));
  await pool.end();

  const page = await app.inject({ method: 'GET', url: '/api/tournaments/lapsing-cup' });
  assert.equal(page.json().registrationState, 'open');
  assert.equal(page.json().pendingCount, 1);

  // The lapsed number can sign up again — over its own row, not a second one
  const again = await register('First', '512 700 001');
  assert.equal(again.statusCode, 201);
  assert.equal(again.json().tournament.registrationState, 'full');

  const roster = await app.inject({
    method: 'GET',
    url: `/api/admin/tournaments/${created.id}/registrations`,
    headers: staff('198.51.100.43')
  });
  assert.equal(roster.json().length, 2);
});

test('tournament sign-up is rate limited', async () => {
  // Fastify's inject gives every request the same source address, so this bucket
  // is shared with the sign-ups above rather than isolated by IP — hence a
  // generous loop rather than an exact count.
  let limited = false;
  for (let i = 0; i < 25 && !limited; i++) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/tournaments/pyramid-tournament/register',
      headers: { 'x-forwarded-for': '198.51.100.25' },
      payload: { name: `Flooder ${i}`, phone: `51270${String(i).padStart(4, '0')}` }
    });
    if (res.statusCode === 429) limited = true;
  }
  assert.ok(limited, 'expected a 429 from repeated sign-ups');
});

/* Admin CRM edits. Bookings arrive by phone and messenger, so staff need to
 * move, retable and re-price one after the fact — and to run the food tab. */

/** Hours a booking DTO spans, from the instants it reports. */
function spanHours(booking: { startsAt: string; endsAt: string }): number {
  return (Date.parse(booking.endsAt) - Date.parse(booking.startsAt)) / 3_600_000;
}

test('admin edits a booking: duration, table, customer, cards, restore', async () => {
  const headers = staff('198.51.100.30');
  const created = await app.inject({
    method: 'POST',
    url: '/api/admin/bookings',
    headers,
    payload: {
      tableId: TABLE_12FT_ID,
      date: SATURDAY,
      startMinute: 15 * 60,
      durationMinutes: 60,
      customerName: 'Phone Caller',
      customerPhone: '+48512700700'
    }
  });
  assert.equal(created.statusCode, 201);
  const id = created.json().id;
  assert.equal(created.json().tableTotalGrosz, BILLIARD_12FT_HOUR);

  // Duration alone moves; date, hour and table hold their current values
  const longer = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${id}`,
    headers,
    payload: { durationMinutes: 120 }
  });
  assert.equal(longer.statusCode, 200);
  assert.equal(spanHours(longer.json()), 2);
  assert.equal(longer.json().tableTotalGrosz, BILLIARD_12FT_HOUR * 2);
  assert.equal(longer.json().startsAt, created.json().startsAt);

  // "Move me to 18:00 on a different table", the commonest phone call
  const moved = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${id}`,
    headers,
    payload: { startMinute: 18 * 60, tableId: TABLE_12FT_ID + 1 }
  });
  assert.equal(moved.statusCode, 200);
  assert.equal(moved.json().tableId, TABLE_12FT_ID + 1);
  assert.equal(spanHours(moved.json()), 2);

  // A card was declared after the fact — the discount is recomputed, not stale
  const withCard = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${id}`,
    headers,
    payload: { sportCardCount: 1 }
  });
  assert.equal(withCard.json().discountGrosz, SPORT_CARD_DISCOUNT_GROSZ);
  assert.equal(withCard.json().totalGrosz, BILLIARD_12FT_HOUR * 2 - SPORT_CARD_DISCOUNT_GROSZ);

  // Name and phone are correctable, and the phone is normalized like everywhere
  const renamed = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${id}`,
    headers,
    payload: { customerName: '  Corrected Name  ', customerPhone: '512 700 701' }
  });
  assert.equal(renamed.json().customerName, 'Corrected Name');
  assert.equal(renamed.json().customerPhone, '+48512700701');

  const badPhone = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${id}`,
    headers,
    payload: { customerPhone: '12345' }
  });
  assert.equal(badPhone.statusCode, 422);
  assert.equal(badPhone.json().error, 'invalid_phone');

  // Closing time still binds: 22:00 + 2h runs past the 23:00 Saturday close
  const tooLate = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${id}`,
    headers,
    payload: { startMinute: 22 * 60 }
  });
  assert.equal(tooLate.statusCode, 422);
  assert.equal(tooLate.json().error, 'outside_operating_hours');

  const empty = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${id}`,
    headers,
    payload: {}
  });
  assert.equal(empty.statusCode, 400);

  // A second booking in the way makes the move a 409, never a double-booking
  const neighbour = await app.inject({
    method: 'POST',
    url: '/api/admin/bookings',
    headers,
    payload: {
      tableId: TABLE_12FT_ID + 2,
      date: SATURDAY,
      startMinute: 18 * 60,
      durationMinutes: 120,
      customerName: 'Neighbour',
      customerPhone: '+48512700702'
    }
  });
  assert.equal(neighbour.statusCode, 201);
  const collide = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${id}`,
    headers,
    payload: { tableId: TABLE_12FT_ID + 2 }
  });
  assert.equal(collide.statusCode, 409);
  assert.equal(collide.json().error, 'slot_taken');

  // Cancelled by mistake, then restored — the overlap guard applies on the way back
  const cancelled = await app.inject({
    method: 'POST',
    url: `/api/admin/bookings/${id}/cancel`,
    headers
  });
  assert.equal(cancelled.json().status, 'cancelled');
  const restored = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${id}`,
    headers,
    payload: { status: 'confirmed' }
  });
  assert.equal(restored.statusCode, 200);
  assert.equal(restored.json().status, 'confirmed');
});

test('admin runs the food tab: add lines, fix a quantity, strike one', async () => {
  const headers = staff('198.51.100.31');
  const created = await app.inject({
    method: 'POST',
    url: '/api/admin/bookings',
    headers,
    payload: {
      tableId: TABLE_12FT_ID + 3,
      date: SATURDAY,
      startMinute: 16 * 60,
      durationMinutes: 60,
      customerName: 'Tab Runner',
      customerPhone: '+48512700800'
    }
  });
  assert.equal(created.statusCode, 201);
  const id = created.json().id;

  const menu = await app.inject({ method: 'GET', url: '/api/menu?locale=en' });
  const cola = menu.json().find((i: { slug: string }) => i.slug === 'cola');
  const fries = menu.json().find((i: { slug: string }) => i.slug === 'fries');

  const added = await app.inject({
    method: 'POST',
    url: `/api/admin/bookings/${id}/items`,
    headers,
    payload: {
      items: [
        { foodItemId: cola.id, quantity: 2 },
        { foodItemId: fries.id, quantity: 1 }
      ]
    }
  });
  assert.equal(added.statusCode, 200);
  assert.equal(added.json().foodTotalGrosz, cola.priceGrosz * 2 + fries.priceGrosz);

  const colaLine = added.json().items.find((i: { slug: string }) => i.slug === 'cola');
  const fixed = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${id}/items/${colaLine.id}`,
    headers,
    payload: { quantity: 5 }
  });
  assert.equal(fixed.statusCode, 200);
  const fixedLine = fixed.json().items.find((i: { id: string }) => i.id === colaLine.id);
  assert.equal(fixedLine.quantity, 5);
  // The line keeps the price it was sold at, whatever the menu says later
  assert.equal(fixedLine.unitPriceGrosz, colaLine.unitPriceGrosz);
  assert.equal(fixed.json().foodTotalGrosz, cola.priceGrosz * 5 + fries.priceGrosz);

  const struck = await app.inject({
    method: 'DELETE',
    url: `/api/admin/bookings/${id}/items/${colaLine.id}`,
    headers
  });
  assert.equal(struck.statusCode, 200);
  assert.equal(struck.json().items.length, 1);
  assert.equal(struck.json().foodTotalGrosz, fries.priceGrosz);

  // A line belonging to another booking is not reachable through this one
  const foreign = await app.inject({
    method: 'DELETE',
    url: `/api/admin/bookings/${id}/items/${colaLine.id}`,
    headers
  });
  assert.equal(foreign.statusCode, 404);

  // Nothing is ordered onto a cancelled booking
  await app.inject({ method: 'POST', url: `/api/admin/bookings/${id}/cancel`, headers });
  const onCancelled = await app.inject({
    method: 'POST',
    url: `/api/admin/bookings/${id}/items`,
    headers,
    payload: { items: [{ foodItemId: cola.id, quantity: 1 }] }
  });
  assert.equal(onCancelled.statusCode, 409);
  assert.equal(onCancelled.json().error, 'booking_cancelled');
});

/* Venue config. Rates and opening hours are staff-editable, and the point of
 * locking the rate onto a booking is that repricing never rewrites history. */

test('venue config is public, editable by staff, and drives the window rules', async () => {
  const headers = staff('198.51.100.32');

  const initial = await app.inject({ method: 'GET', url: '/api/venue-config' });
  assert.equal(initial.statusCode, 200);
  assert.deepEqual(initial.json().rates, DEFAULT_HOURLY_RATE_GROSZ);
  assert.equal(initial.json().hours.length, 7);
  // Index is the JS weekday: 1 = Monday, published as 16:00-21:00
  assert.deepEqual(initial.json().hours[1], { open: 16, close: 21 });

  const week = initial.json().hours;
  // Monday opens an hour earlier, and the 9ft tables go up to 60 zł
  const saved = await app.inject({
    method: 'PUT',
    url: '/api/admin/venue-config',
    headers,
    payload: {
      rates: { ...DEFAULT_HOURLY_RATE_GROSZ, '9ft': 60_00 },
      hours: week.map((day: { open: number; close: number }, weekday: number) =>
        weekday === 1 ? { open: 15, close: 21 } : day
      )
    }
  });
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.json().rates['9ft'], 60_00);

  // The storefront and the availability grid both move immediately
  const republished = await app.inject({ method: 'GET', url: '/api/venue-config' });
  assert.equal(republished.json().hours[1].open, 15);
  const availability = await app.inject({
    method: 'GET',
    url: `/api/availability?date=${MONDAY}`
  });
  assert.equal(availability.json().open, 15);
  assert.equal(availability.json().tables[0].slots[0].startMinute, 15 * 60);

  // A booking in the newly opened hour is now accepted where it would have been
  // outside_operating_hours a moment ago
  const early = await app.inject({
    method: 'POST',
    url: '/api/admin/bookings',
    headers,
    payload: {
      tableId: 2,
      date: MONDAY,
      startMinute: 15 * 60,
      durationMinutes: 60,
      customerName: 'Early Bird',
      customerPhone: '+48512900900'
    }
  });
  assert.equal(early.statusCode, 201);
  // ...and it is billed at the new 9ft rate
  assert.equal(early.json().tableTotalGrosz, 60_00);

  // Repricing again leaves the booking already written exactly as it was quoted
  const repriced = await app.inject({
    method: 'PUT',
    url: '/api/admin/venue-config',
    headers,
    payload: {
      rates: { ...DEFAULT_HOURLY_RATE_GROSZ, '9ft': 90_00 },
      hours: republished.json().hours
    }
  });
  assert.equal(repriced.statusCode, 200);
  const unchanged = await app.inject({
    method: 'GET',
    url: `/api/admin/bookings?date=${MONDAY}`,
    headers
  });
  const stillSixty = unchanged.json().find((b: { id: string }) => b.id === early.json().id);
  assert.equal(stillSixty.tableTotalGrosz, 60_00);

  // Restore the published config so later assertions keep their footing
  const restored = await app.inject({
    method: 'PUT',
    url: '/api/admin/venue-config',
    headers,
    payload: { rates: DEFAULT_HOURLY_RATE_GROSZ, hours: week }
  });
  assert.equal(restored.statusCode, 200);
  assert.deepEqual(restored.json().hours[1], { open: 16, close: 21 });

  const unauthorized = await app.inject({ method: 'GET', url: '/api/admin/venue-config' });
  assert.equal(unauthorized.statusCode, 401);
});

test('a day closed in the config takes no bookings', async () => {
  const headers = staff('198.51.100.33');
  const published = await app.inject({ method: 'GET', url: '/api/venue-config' });
  const week = published.json().hours;
  const wednesday = nextDate(3);

  await app.inject({
    method: 'PUT',
    url: '/api/admin/venue-config',
    headers,
    payload: {
      rates: published.json().rates,
      // open === close leaves no bookable hour at all
      hours: week.map((day: { open: number; close: number }, weekday: number) =>
        weekday === 3 ? { open: 0, close: 0 } : day
      )
    }
  });

  const shut = await app.inject({ method: 'GET', url: `/api/availability?date=${wednesday}` });
  assert.equal(shut.statusCode, 200);
  assert.deepEqual(shut.json().tables[0].slots, []);

  const refused = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    headers: { 'x-forwarded-for': '198.51.100.33' },
    payload: {
      tableId: 1,
      date: wednesday,
      startMinute: 18 * 60,
      durationMinutes: 60,
      customerName: 'Closed Day',
      customerPhone: '+48512901000'
    }
  });
  assert.equal(refused.statusCode, 422);
  assert.equal(refused.json().error, 'outside_operating_hours');

  await app.inject({
    method: 'PUT',
    url: '/api/admin/venue-config',
    headers,
    payload: { rates: published.json().rates, hours: week }
  });
});

test('game choice: 9ft tables take either, 12ft is pyramid-only, dartboards take none', async () => {
  const ip = { 'x-forwarded-for': '198.51.100.40' };

  // Hall 1 is racked for both, so an explicit pool request is honoured
  const pool = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    headers: ip,
    payload: {
      tableId: 2,
      date: SATURDAY,
      startMinute: 16 * 60,
      durationMinutes: 60,
      customerName: 'Pool Player',
      customerPhone: '+48512800100',
      game: 'pool'
    }
  });
  assert.equal(pool.statusCode, 201);
  assert.equal(pool.json().game, 'pool');
  // The game is a note for staff, never a price: 9ft bills 9ft either way
  assert.equal(pool.json().tableTotalGrosz, BILLIARD_HOUR);

  // Saying nothing leaves the guest with the table's first offered game
  const implied = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    headers: ip,
    payload: {
      tableId: 3,
      date: SATURDAY,
      startMinute: 16 * 60,
      durationMinutes: 60,
      customerName: 'No Preference',
      customerPhone: '+48512800101'
    }
  });
  assert.equal(implied.statusCode, 201);
  assert.equal(implied.json().game, 'piramida');

  // Hall 2's cloth has no pool pockets — the request is refused, not coerced
  const wrongTable = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    headers: ip,
    payload: {
      tableId: TABLE_12FT_ID,
      date: SATURDAY,
      startMinute: 16 * 60,
      durationMinutes: 60,
      customerName: 'Pool On 12ft',
      customerPhone: '+48512800102',
      game: 'pool'
    }
  });
  assert.equal(wrongTable.statusCode, 422);
  assert.equal(wrongTable.json().error, 'game_not_available');

  // A dartboard has no cue game at all, and none is stored for it
  const darts = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    headers: ip,
    payload: {
      tableId: DARTBOARD_ID,
      date: SATURDAY,
      startMinute: 16 * 60,
      durationMinutes: 60,
      customerName: 'Darts Player',
      customerPhone: '+48512800103'
    }
  });
  assert.equal(darts.statusCode, 201);
  assert.equal(darts.json().game, null);

  const dartsWithGame = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    headers: ip,
    payload: {
      tableId: DARTBOARD_ID,
      date: SATURDAY,
      startMinute: 18 * 60,
      durationMinutes: 60,
      customerName: 'Darts Pool',
      customerPhone: '+48512800104',
      game: 'pool'
    }
  });
  assert.equal(dartsWithGame.statusCode, 422);
  assert.equal(dartsWithGame.json().error, 'game_not_available');
});

test('staff edit the game, and a move to a 12ft table settles it to pyramid', async () => {
  const headers = staff('198.51.100.41');
  const created = await app.inject({
    method: 'POST',
    url: '/api/admin/bookings',
    headers,
    payload: {
      tableId: 4,
      date: SATURDAY,
      startMinute: 20 * 60,
      durationMinutes: 60,
      customerName: 'Walk In',
      customerPhone: '+48512800200',
      game: 'pool'
    }
  });
  assert.equal(created.statusCode, 201);
  assert.equal(created.json().game, 'pool');
  const id = created.json().id;

  // "They actually want pyramid" — the commonest correction
  const switched = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${id}`,
    headers,
    payload: { game: 'piramida' }
  });
  assert.equal(switched.statusCode, 200);
  assert.equal(switched.json().game, 'piramida');

  // An unrelated edit must not disturb the stored game
  const backToPool = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${id}`,
    headers,
    payload: { game: 'pool' }
  });
  assert.equal(backToPool.json().game, 'pool');
  const longer = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${id}`,
    headers,
    payload: { durationMinutes: 120 }
  });
  assert.equal(longer.statusCode, 200);
  assert.equal(longer.json().game, 'pool');

  // Moved to hall 2, where pool cannot be played: the edit goes through and
  // the game settles to what that table can actually host
  const moved = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${id}`,
    headers,
    payload: { tableId: TABLE_12FT_ID + 1, startMinute: 20 * 60 }
  });
  assert.equal(moved.statusCode, 200);
  assert.equal(moved.json().tableId, TABLE_12FT_ID + 1);
  assert.equal(moved.json().game, 'piramida');

  // Asking outright for pool there is still a refusal, not a silent downgrade
  const refused = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${id}`,
    headers,
    payload: { game: 'pool' }
  });
  assert.equal(refused.statusCode, 422);
  assert.equal(refused.json().error, 'game_not_available');
});

test('a signed-in guest manages their own bookings from any device, others cannot', async () => {
  const ip = { 'x-forwarded-for': '198.51.100.46' };
  const register = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers: ip,
    payload: { phone: '+48 602 900 100', name: 'Owner', password: 'owner-pass-1' }
  });
  assert.equal(register.statusCode, 201);
  const session = register.cookies.find(c => c.name === 'token');
  assert.ok(session);
  const owner = { ...ip, cookie: `token=${session.value}` };

  const created = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    headers: owner,
    payload: {
      tableId: 5,
      date: nextDate(2),
      startMinute: 20 * 60,
      durationMinutes: 60,
      customerName: 'Owner',
      customerPhone: '+48 602 900 100'
    }
  });
  assert.equal(created.statusCode, 201);
  const { id } = created.json();

  // No secret needed: the account that booked it is enough…
  const mine = await app.inject({ method: 'GET', url: '/api/bookings/mine', headers: owner });
  assert.equal(mine.statusCode, 200);
  assert.ok(mine.json().some((b: { id: string }) => b.id === id));
  const viewed = await app.inject({ method: 'GET', url: `/api/bookings/${id}`, headers: owner });
  assert.equal(viewed.statusCode, 200);

  // …while an anonymous caller with the id gets nothing
  const stranger = await app.inject({
    method: 'POST',
    url: `/api/bookings/${id}/cancel`,
    headers: ip
  });
  assert.equal(stranger.statusCode, 404);
  const anonymousMine = await app.inject({ method: 'GET', url: '/api/bookings/mine', headers: ip });
  assert.equal(anonymousMine.statusCode, 401);

  const cancelled = await app.inject({
    method: 'POST',
    url: `/api/bookings/${id}/cancel`,
    headers: owner
  });
  assert.equal(cancelled.statusCode, 200);
});

test('staff corrections: re-add a cancelled player, fix a name after hours change, net spend', async () => {
  const headers = staff('198.51.100.47');

  // A walk-in whose seat was cancelled can be put back on the roster
  const cup = await createTournament('198.51.100.47', { slug: 'readd-cup' });
  const first = await app.inject({
    method: 'POST',
    url: `/api/admin/tournaments/${cup.id}/registrations`,
    headers,
    payload: { name: 'Ann', phone: '+48 603 111 999' }
  });
  await app.inject({
    method: 'PATCH',
    url: `/api/admin/tournaments/${cup.id}/registrations/${first.json().id}`,
    headers,
    payload: { status: 'cancelled' }
  });
  const again = await app.inject({
    method: 'POST',
    url: `/api/admin/tournaments/${cup.id}/registrations`,
    headers,
    payload: { name: 'Ann', phone: '+48 603 111 999' }
  });
  assert.equal(again.statusCode, 201);
  assert.equal(again.json().status, 'confirmed');
  // …while a live seat is still a duplicate
  const dupe = await app.inject({
    method: 'POST',
    url: `/api/admin/tournaments/${cup.id}/registrations`,
    headers,
    payload: { name: 'Ann', phone: '+48 603 111 999' }
  });
  assert.equal(dupe.statusCode, 409);

  // Opening after closing is a typo, not a shut day
  const config = (await app.inject({ method: 'GET', url: '/api/venue-config' })).json();
  const backwards = structuredClone(config);
  backwards.hours[2] = { open: 20, close: 10 };
  const refused = await app.inject({
    method: 'PUT',
    url: '/api/admin/venue-config',
    headers,
    payload: backwards
  });
  assert.equal(refused.statusCode, 422);
});

test('day ranges follow local midnights across DST', async () => {
  const { clubDayRange } = await import('../src/lib/time.ts');
  // No late nights: each club day runs midnight to midnight. Not start + 24 h:
  // the two DST days are 23 and 25 hours long.
  const week = [0, 1, 2, 3, 4, 5, 6].map(() => ({ open: 16, close: 22 })) as WeeklyHours;
  const hours = (date: IsoDate) => {
    const [start, end] = clubDayRange(date, week);
    return (end.getTime() - start.getTime()) / 3_600_000;
  };
  assert.equal(hours('2026-10-25'), 25); // fall back
  assert.equal(hours('2027-03-28'), 23); // spring forward
  assert.equal(hours('2026-11-01'), 24);
});

test('one client cannot hold unlimited live-availability sockets', async () => {
  if (!app.server.listening) await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');

  const sockets: WebSocket[] = [];
  const closeCodes: number[] = [];
  for (let i = 0; i < 21; i++) {
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/api/ws`);
    ws.addEventListener('close', event => closeCodes.push(event.code));
    await new Promise<void>(resolve => {
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', () => resolve());
    });
    sockets.push(ws);
  }
  await new Promise(resolve => setTimeout(resolve, 200));
  // The 21st from the same address is closed with "policy violation"
  assert.deepEqual(closeCodes, [1008]);

  for (const ws of sockets) ws.close();
  await new Promise(resolve => setTimeout(resolve, 200));
  // Closing frees the slots again
  const again = new WebSocket(`ws://127.0.0.1:${address.port}/api/ws`);
  const opened = await new Promise<boolean>(resolve => {
    again.addEventListener('open', () => resolve(true));
    again.addEventListener('close', () => resolve(false));
  });
  assert.equal(opened, true);
  again.close();
});

const WEDNESDAY = nextDate(3);

test('black list: a no-show blocks online booking, frees the slot, staff can forgive', async () => {
  const headers = staff('198.51.100.90');
  const guestHeaders = { 'x-forwarded-for': '198.51.100.91' };
  const phone = '+48512971971';
  const HOUR = 3_600_000;

  // Bookings written straight to the table: the API refuses starts in the
  // past. Hour-aligned, like everything the API writes.
  const hourStart = Math.floor(Date.now() / HOUR) * HOUR - HOUR;
  const { db, pool } = createDb(TEST_URL);
  const [played] = await db
    .insert(bookings)
    .values({
      tableId: 5,
      customerName: 'Ghost Guest',
      customerPhone: phone,
      startsAt: new Date(hourStart),
      endsAt: new Date(hourStart + 2 * HOUR),
      hourlyRateGrosz: BILLIARD_HOUR
    })
    .returning({ id: bookings.id });
  const [notYet] = await db
    .insert(bookings)
    .values({
      tableId: 5,
      customerName: 'Ghost Guest',
      customerPhone: phone,
      startsAt: new Date(hourStart + 3 * 24 * HOUR),
      endsAt: new Date(hourStart + 3 * 24 * HOUR + HOUR),
      hourlyRateGrosz: BILLIARD_HOUR
    })
    .returning({ id: bookings.id });
  assert.ok(played && notYet);

  // Before the start it is just a late arrival
  const early = await app.inject({
    method: 'POST',
    url: `/api/admin/bookings/${notYet.id}/no-show`,
    headers
  });
  assert.equal(early.statusCode, 409);
  assert.equal(early.json().error, 'booking_not_started');

  const marked = await app.inject({
    method: 'POST',
    url: `/api/admin/bookings/${played.id}/no-show`,
    headers
  });
  assert.equal(marked.statusCode, 200);
  assert.equal(marked.json().status, 'no_show');
  assert.equal(marked.json().phase, 'no_show');
  const twice = await app.inject({
    method: 'POST',
    url: `/api/admin/bookings/${played.id}/no-show`,
    headers
  });
  assert.equal(twice.json().error, 'booking_no_show');

  // The number is on the black list, with its history
  const list = await app.inject({ method: 'GET', url: '/api/admin/blacklist', headers });
  assert.equal(list.statusCode, 200);
  const entry = list.json().find((e: { phone: string }) => e.phone === phone);
  assert.ok(entry);
  assert.equal(entry.reason, 'no_show');
  assert.equal(entry.bookingId, played.id);
  assert.equal(entry.name, 'Ghost Guest');
  assert.equal(entry.noShowCount, 1);

  // Online booking is refused; the desk can still book for them
  const booking = {
    tableId: 3,
    date: WEDNESDAY,
    startMinute: 17 * 60,
    durationMinutes: 60,
    customerName: 'Ghost Guest',
    customerPhone: '+48 512 971 971'
  };
  const guest = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    headers: guestHeaders,
    payload: booking
  });
  assert.equal(guest.statusCode, 403);
  assert.equal(guest.json().error, 'phone_blocked');
  const desk = await app.inject({
    method: 'POST',
    url: '/api/admin/bookings',
    headers,
    payload: booking
  });
  assert.equal(desk.statusCode, 201);

  // Customers show it
  const customers = await app.inject({
    method: 'GET',
    url: '/api/admin/customers?phone=512971971',
    headers
  });
  const customer = customers.json()[0];
  assert.equal(customer.blacklisted, true);
  assert.equal(customer.noShowCount, 1);

  // The no-show no longer holds its table: a walk-in takes it
  const [walkIn] = await db
    .insert(bookings)
    .values({
      tableId: 5,
      customerName: 'Walk In',
      customerPhone: '+48512971972',
      startsAt: new Date(hourStart),
      endsAt: new Date(hourStart + 2 * HOUR),
      hourlyRateGrosz: BILLIARD_HOUR
    })
    .returning({ id: bookings.id });
  assert.ok(walkIn);

  // "Came after all" cannot restore onto the walk-in's slot…
  const clash = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${played.id}`,
    headers,
    payload: { status: 'confirmed' }
  });
  assert.equal(clash.statusCode, 409);
  assert.equal(clash.json().error, 'slot_taken');
  const stillListed = await app.inject({ method: 'GET', url: '/api/admin/blacklist', headers });
  assert.ok(stillListed.json().some((e: { phone: string }) => e.phone === phone));

  // …but once that is gone it can, and the black-list entry it made goes too
  await db.delete(bookings).where(eq(bookings.id, walkIn.id));
  await pool.end();
  const restored = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${played.id}`,
    headers,
    payload: { status: 'confirmed' }
  });
  assert.equal(restored.statusCode, 200);
  assert.equal(restored.json().status, 'confirmed');
  assert.equal(restored.json().startsAt, new Date(hourStart).toISOString());
  const afterRestore = await app.inject({ method: 'GET', url: '/api/admin/blacklist', headers });
  assert.equal(
    afterRestore.json().some((e: { phone: string }) => e.phone === phone),
    false
  );
  // Off the list it books online again (once under the 3-upcoming cap)
  await app.inject({ method: 'POST', url: `/api/admin/bookings/${notYet.id}/cancel`, headers });
  const again = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    headers: guestHeaders,
    payload: { ...booking, startMinute: 19 * 60 }
  });
  assert.equal(again.statusCode, 201, again.body);
});

test('black list: staff add and remove numbers by hand', async () => {
  const headers = staff('198.51.100.92');

  const added = await app.inject({
    method: 'POST',
    url: '/api/admin/blacklist',
    headers,
    payload: { phone: '+48 601 234 777', note: '  rude to staff  ' }
  });
  assert.equal(added.statusCode, 201);
  assert.equal(added.json().phone, '+48601234777');
  assert.equal(added.json().reason, 'manual');
  assert.equal(added.json().note, 'rude to staff');
  assert.equal(added.json().bookingId, null);
  assert.equal(added.json().name, null);

  const duplicate = await app.inject({
    method: 'POST',
    url: '/api/admin/blacklist',
    headers,
    payload: { phone: '601 234 777' }
  });
  assert.equal(duplicate.statusCode, 409);
  assert.equal(duplicate.json().error, 'already_blacklisted');

  const invalid = await app.inject({
    method: 'POST',
    url: '/api/admin/blacklist',
    headers,
    payload: { phone: '12345' }
  });
  assert.equal(invalid.statusCode, 422);

  const anonymous = await app.inject({ method: 'GET', url: '/api/admin/blacklist' });
  assert.equal(anonymous.statusCode, 401);

  const removed = await app.inject({
    method: 'DELETE',
    url: '/api/admin/blacklist',
    headers,
    payload: { phone: '+48 601 234 777' }
  });
  assert.equal(removed.statusCode, 200);
  const gone = await app.inject({
    method: 'DELETE',
    url: '/api/admin/blacklist',
    headers,
    payload: { phone: '+48 601 234 777' }
  });
  assert.equal(gone.statusCode, 404);
});

/** No other test books a Sunday: the closures below cannot trip anyone else's. */
const SUNDAY = nextDate(0);

test('closures: refused over bookings, close slots, block every way of booking into them', async () => {
  const headers = { 'x-admin-token': 'test-admin-token' };
  const sundayClosure = (over: Record<string, unknown>) => ({
    startDate: SUNDAY,
    startHour: 18,
    endDate: SUNDAY,
    endHour: 21,
    tableIds: null,
    reason: 'Приватний захід',
    ...over
  });

  const guest = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: {
      tableId: 2,
      date: SUNDAY,
      startMinute: 17 * 60,
      durationMinutes: 120,
      customerName: 'Closure Guest',
      customerPhone: '+48601555001'
    }
  });
  assert.equal(guest.statusCode, 201);
  const booking = guest.json();

  // The form asks first: the evening would land on that booking
  const conflicts = await app.inject({
    method: 'GET',
    url: `/api/admin/closures/conflicts?startDate=${SUNDAY}&startHour=18&endDate=${SUNDAY}&endHour=21`,
    headers
  });
  assert.equal(conflicts.statusCode, 200);
  assert.deepEqual(
    conflicts.json().map((c: { bookingId: string }) => c.bookingId),
    [booking.id]
  );
  // …but not on other spots
  const elsewhere = await app.inject({
    method: 'GET',
    url: `/api/admin/closures/conflicts?startDate=${SUNDAY}&startHour=18&endDate=${SUNDAY}&endHour=21&tableIds=4,5`,
    headers
  });
  assert.deepEqual(elsewhere.json(), []);

  // …and saving is refused while it stands
  const refused = await app.inject({
    method: 'POST',
    url: '/api/admin/closures',
    headers,
    payload: sundayClosure({})
  });
  assert.equal(refused.statusCode, 409);
  assert.equal(refused.json().error, 'closure_conflicts');

  // One table can close around it
  const table4 = await app.inject({
    method: 'POST',
    url: '/api/admin/closures',
    headers,
    payload: sundayClosure({ tableIds: [4], reason: 'Заміна сукна' })
  });
  assert.equal(table4.statusCode, 201);
  const table4Closure = table4.json();
  assert.deepEqual(
    [table4Closure.startHour, table4Closure.endHour, table4Closure.tableIds],
    [18, 21, [4]]
  );

  const avail = await app.inject({ method: 'GET', url: `/api/availability?date=${SUNDAY}` });
  const slotsOf = (id: number) =>
    avail
      .json()
      .tables.find((t: { tableId: number }) => t.tableId === id)
      // The slots on the hour, 17:00 … 21:00
      .slots.filter(
        (s: { startMinute: number }) =>
          s.startMinute % 60 === 0 && s.startMinute >= 17 * 60 && s.startMinute <= 21 * 60
      );
  assert.deepEqual(
    slotsOf(4).map((s: { closed: boolean; available: boolean }) => [s.closed, s.available]),
    [
      [false, true],
      [true, false],
      [true, false],
      [true, false],
      [false, true]
    ]
  );
  assert.ok(slotsOf(3).every((s: { closed: boolean }) => !s.closed));

  // Neither a guest nor the desk books into it
  const guestInto = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: {
      tableId: 4,
      date: SUNDAY,
      startMinute: 17 * 60,
      durationMinutes: 120,
      customerName: 'Too Late',
      customerPhone: '+48601555002'
    }
  });
  assert.equal(guestInto.statusCode, 409);
  assert.equal(guestInto.json().error, 'slot_closed');
  const deskInto = await app.inject({
    method: 'POST',
    url: '/api/admin/bookings',
    headers,
    payload: {
      tableId: 4,
      date: SUNDAY,
      startMinute: 20 * 60,
      durationMinutes: 60,
      customerName: 'Desk',
      customerPhone: '+48601555003'
    }
  });
  assert.equal(deskInto.statusCode, 409);
  assert.equal(deskInto.json().error, 'slot_closed');
  // Nor moves a booking onto it
  const moved = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${booking.id}`,
    headers,
    payload: { tableId: 4 }
  });
  assert.equal(moved.statusCode, 409);
  assert.equal(moved.json().error, 'slot_closed');

  // Staff cancel the guest's booking: now the whole club can close
  const cancel = await app.inject({
    method: 'POST',
    url: `/api/admin/bookings/${booking.id}/cancel`,
    headers
  });
  assert.equal(cancel.statusCode, 200);
  const club = await app.inject({
    method: 'POST',
    url: '/api/admin/closures',
    headers,
    payload: sundayClosure({ reason: '  Приватний захід  ' })
  });
  assert.equal(club.statusCode, 201);
  const clubClosure = club.json();
  assert.equal(clubClosure.reason, 'Приватний захід');

  // Guests learn of the club's closure, never of a single table's
  const config = await app.inject({ method: 'GET', url: '/api/venue-config' });
  assert.deepEqual(
    config.json().closures.map((c: { id: string }) => c.id),
    [clubClosure.id]
  );
  const listed = await app.inject({ method: 'GET', url: '/api/admin/closures', headers });
  assert.deepEqual(
    listed
      .json()
      .map((c: { id: string }) => c.id)
      .sort(),
    [clubClosure.id, table4Closure.id].sort()
  );

  // Restoring the cancelled booking would put it inside the closure
  const restore = { method: 'PATCH', headers, payload: { status: 'confirmed' } } as const;
  const blocked = await app.inject({ ...restore, url: `/api/admin/bookings/${booking.id}` });
  assert.equal(blocked.statusCode, 409);
  assert.equal(blocked.json().error, 'slot_closed');

  // Moved to start at 20:00, the closure frees the booking's hours
  const edited = await app.inject({
    method: 'PUT',
    url: `/api/admin/closures/${clubClosure.id}`,
    headers,
    payload: sundayClosure({ startHour: 20 })
  });
  assert.equal(edited.statusCode, 200);
  assert.equal(edited.json().startHour, 20);
  const restored = await app.inject({ ...restore, url: `/api/admin/bookings/${booking.id}` });
  assert.equal(restored.statusCode, 200);

  // The guest can't stretch the game into it: 19–20 is free, 20–21 is not
  const manage = { 'x-booking-token': booking.manageToken };
  const stretch = () =>
    app.inject({
      method: 'POST',
      url: `/api/bookings/${booking.id}/extend`,
      headers: manage,
      payload: { additionalMinutes: 30 }
    });
  assert.equal((await stretch()).statusCode, 200); // to 19:30
  assert.equal((await stretch()).statusCode, 200); // to 20:00
  const stretched = await stretch();
  assert.equal(stretched.statusCode, 409);
  assert.equal(stretched.json().error, 'slot_closed');

  // Opening again
  for (const id of [clubClosure.id, table4Closure.id]) {
    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/admin/closures/${id}`,
      headers
    });
    assert.equal(removed.statusCode, 200);
  }
  const gone = await app.inject({
    method: 'DELETE',
    url: `/api/admin/closures/${table4Closure.id}`,
    headers
  });
  assert.equal(gone.statusCode, 404);
  const reopened = await app.inject({ method: 'GET', url: '/api/venue-config' });
  assert.deepEqual(reopened.json().closures, []);
  const cleanup = await app.inject({
    method: 'POST',
    url: `/api/admin/bookings/${booking.id}/cancel`,
    headers
  });
  assert.equal(cleanup.statusCode, 200);
});

test('closures: whole days close every slot; nonsense is refused', async () => {
  const headers = { 'x-admin-token': 'test-admin-token' };
  // A week past SUNDAY: the DST test books the nearest one (2026-10-25)
  const day = new Date(`${SUNDAY}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + 7);
  const LATER_SUNDAY = day.toISOString().slice(0, 10);
  const nextDay = new Date(`${LATER_SUNDAY}T00:00:00Z`);
  nextDay.setUTCDate(nextDay.getUTCDate() + 1);
  const wholeDay = {
    startDate: LATER_SUNDAY,
    startHour: 0,
    endDate: nextDay.toISOString().slice(0, 10),
    endHour: 0,
    tableIds: null,
    reason: null
  };
  const created = await app.inject({
    method: 'POST',
    url: '/api/admin/closures',
    headers,
    payload: wholeDay
  });
  assert.equal(created.statusCode, 201);
  const avail = await app.inject({ method: 'GET', url: `/api/availability?date=${LATER_SUNDAY}` });
  for (const table of avail.json().tables) {
    assert.ok(
      table.slots.every((s: { closed: boolean; available: boolean }) => s.closed && !s.available)
    );
  }
  const removed = await app.inject({
    method: 'DELETE',
    url: `/api/admin/closures/${created.json().id}`,
    headers
  });
  assert.equal(removed.statusCode, 200);

  const post = (payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/api/admin/closures',
      headers,
      payload: { ...wholeDay, ...payload }
    });
  const backwards = await post({ endDate: LATER_SUNDAY, startHour: 20, endHour: 18 });
  assert.equal(backwards.statusCode, 422);
  assert.equal(backwards.json().error, 'invalid_closure');
  // Past the highest spot id the schema refuses it outright
  const unknown = await post({ tableIds: [99] });
  assert.equal(unknown.statusCode, 400);
  const past = await post({
    startDate: pastDate(0),
    endDate: pastDate(0),
    startHour: 15,
    endHour: 18
  });
  assert.equal(past.statusCode, 422);
  assert.equal(past.json().error, 'closure_in_past');
  const anonymous = await app.inject({ method: 'GET', url: '/api/admin/closures' });
  assert.equal(anonymous.statusCode, 401);
});

test('a night past midnight: book into the small hours, listed under the evening', async () => {
  const headers = staff('198.51.100.40');
  const published = await app.inject({ method: 'GET', url: '/api/venue-config' });
  const { rates, hours: week } = published.json();
  type Day = { open: number; close: number };
  const thursday = nextDate(4);
  const morningAfter = new Date(`${thursday}T00:00:00Z`);
  morningAfter.setUTCDate(morningAfter.getUTCDate() + 1);
  const friday = morningAfter.toISOString().slice(0, 10);
  const save = (hours: Day[]) =>
    app.inject({
      method: 'PUT',
      url: '/api/admin/venue-config',
      headers,
      payload: { rates, hours }
    });
  const withDays = (days: Record<number, Day>) =>
    week.map((day: Day, weekday: number) => days[weekday] ?? day);

  // Later than 02:00 is refused, and so is a night that runs into the next day's opening
  assert.equal((await save(withDays({ 4: { open: 16, close: 27 } }))).statusCode, 400);
  const clash = await save(withDays({ 4: { open: 16, close: 25 }, 5: { open: 0, close: 23 } }));
  assert.equal(clash.statusCode, 422);
  assert.equal(clash.json().error, 'invalid_hours');

  // Thursday 16:00–01:00
  const saved = await save(withDays({ 4: { open: 16, close: 25 } }));
  assert.equal(saved.statusCode, 200);
  assert.deepEqual(saved.json().hours[4], { open: 16, close: 25 });

  // The grid runs on past midnight: the last half hour is 00:30–01:00
  const avail = await app.inject({ method: 'GET', url: `/api/availability?date=${thursday}` });
  assert.equal(avail.json().close, 25);
  assert.equal(avail.json().tables[0].slots.at(-1).startMinute, 24 * 60 + 30);

  // The desk books 23:30 for 1:30, across midnight, to 01:00 on Friday
  const late = await app.inject({
    method: 'POST',
    url: '/api/admin/bookings',
    headers,
    payload: {
      tableId: 3,
      date: thursday,
      startMinute: 23 * 60 + 30,
      durationMinutes: 90,
      customerName: 'Nocny Marek',
      customerPhone: '+48512600600'
    }
  });
  assert.equal(late.statusCode, 201);
  const lateBooking = late.json();
  assert.equal(lateBooking.tableTotalGrosz, 1.5 * BILLIARD_HOUR);
  const warsaw = (instant: string) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Warsaw',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }).format(new Date(instant));
  assert.equal(warsaw(lateBooking.startsAt), `${thursday}, 23:30`);
  assert.equal(warsaw(lateBooking.endsAt), `${friday}, 01:00`);

  // A guest takes the last start of the night, 00:00 for an hour…
  const guest = (payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/api/bookings',
      headers: { 'x-forwarded-for': '198.51.100.41' },
      payload: {
        date: thursday,
        customerName: 'Nocna Ola',
        customerPhone: '+48512600601',
        ...payload
      }
    });
  const midnight = await guest({ tableId: 4, startMinute: 24 * 60, durationMinutes: 60 });
  assert.equal(midnight.statusCode, 201);
  assert.equal(warsaw(midnight.json().startsAt), `${friday}, 00:00`);
  // …but nothing that would end after 01:00
  const tooLate = await guest({ tableId: 5, startMinute: 24 * 60 + 30, durationMinutes: 60 });
  assert.equal(tooLate.statusCode, 422);
  assert.equal(tooLate.json().error, 'outside_operating_hours');

  // Neither can be stretched past closing time
  const stretch = await app.inject({
    method: 'POST',
    url: `/api/bookings/${midnight.json().id}/extend`,
    headers: {
      'x-forwarded-for': '198.51.100.41',
      'x-booking-token': midnight.json().manageToken
    },
    payload: { additionalMinutes: 30 }
  });
  assert.equal(stretch.statusCode, 422);
  assert.equal(stretch.json().error, 'past_closing_time');
  const longer = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${lateBooking.id}`,
    headers,
    payload: { durationMinutes: 120 }
  });
  assert.equal(longer.statusCode, 422);

  // A new name keeps it where it was: Thursday night at 23:30
  const renamed = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${lateBooking.id}`,
    headers,
    payload: { customerName: 'Nocny Marek K.' }
  });
  assert.equal(renamed.statusCode, 200);
  assert.equal(renamed.json().startsAt, lateBooking.startsAt);
  assert.equal(renamed.json().endsAt, lateBooking.endsAt);

  // Both are on Thursday's list and grid; Friday's list has neither
  const ids = async (date: string) =>
    (await app.inject({ method: 'GET', url: `/api/admin/bookings?date=${date}`, headers }))
      .json()
      .map((b: { id: string }) => b.id);
  const thursdayIds = await ids(thursday);
  assert.ok(thursdayIds.includes(lateBooking.id));
  assert.ok(thursdayIds.includes(midnight.json().id));
  const fridayIds = await ids(friday);
  assert.ok(!fridayIds.includes(lateBooking.id));
  assert.ok(!fridayIds.includes(midnight.json().id));
  const grid = await app.inject({ method: 'GET', url: `/api/availability?date=${thursday}` });
  const table4 = grid.json().tables.find((t: { tableId: number }) => t.tableId === 4);
  assert.equal(
    table4.slots.find((s: { startMinute: number }) => s.startMinute === 24 * 60).booked,
    true
  );

  // Back to the published week, the bookings out of the way
  for (const id of [lateBooking.id, midnight.json().id]) {
    const cancelled = await app.inject({
      method: 'POST',
      url: `/api/admin/bookings/${id}/cancel`,
      headers
    });
    assert.equal(cancelled.statusCode, 200);
  }
  assert.equal((await save(week)).statusCode, 200);
});

test('offline client: the desk books with no name or phone, guests cannot', async () => {
  const headers = staff('198.51.100.120');
  const friday = nextDate(5);
  const window = { tableId: 4, date: friday, durationMinutes: 60 };

  // Walked in to play: nothing to write down
  const created = await app.inject({
    method: 'POST',
    url: '/api/admin/bookings',
    headers,
    payload: { ...window, startMinute: 18 * 60 }
  });
  assert.equal(created.statusCode, 201);
  const offline = created.json();
  assert.equal(offline.customerName, null);
  assert.equal(offline.customerPhone, null);
  assert.equal(offline.tableTotalGrosz, BILLIARD_HOUR);

  // Half a contact is refused either way round
  const nameOnly = await app.inject({
    method: 'POST',
    url: '/api/admin/bookings',
    headers,
    payload: { ...window, startMinute: 20 * 60, customerName: 'Just A Name' }
  });
  assert.equal(nameOnly.statusCode, 422);
  assert.equal(nameOnly.json().error, 'invalid_phone');
  const phoneOnly = await app.inject({
    method: 'POST',
    url: '/api/admin/bookings',
    headers,
    payload: { ...window, startMinute: 20 * 60, customerPhone: '+48 600 700 811' }
  });
  assert.equal(phoneOnly.statusCode, 422);
  assert.equal(phoneOnly.json().error, 'invalid_name');

  // A guest on the site always leaves both
  const guest = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    headers: { 'x-forwarded-for': '198.51.100.121' },
    payload: { ...window, startMinute: 20 * 60 }
  });
  assert.equal(guest.statusCode, 400);

  // Listed with the day's bookings, but nobody's customer record
  const day = await app.inject({
    method: 'GET',
    url: `/api/admin/bookings?date=${friday}`,
    headers
  });
  assert.ok(day.json().some((b: { id: string }) => b.id === offline.id));
  const customers = await app.inject({ method: 'GET', url: '/api/admin/customers', headers });
  assert.equal(customers.statusCode, 200);
  assert.ok(customers.json().every((c: { phone: unknown }) => typeof c.phone === 'string'));

  // Edits that leave the details alone keep it offline
  const moved = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${offline.id}`,
    headers,
    payload: { durationMinutes: 90 }
  });
  assert.equal(moved.statusCode, 200);
  assert.equal(moved.json().customerPhone, null);

  // Details that turn up later come as a pair
  const halfLater = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${offline.id}`,
    headers,
    payload: { customerName: 'Found Later' }
  });
  assert.equal(halfLater.statusCode, 422);
  assert.equal(halfLater.json().error, 'invalid_phone');
  const known = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${offline.id}`,
    headers,
    payload: { customerName: 'Found Later', customerPhone: '+48 600 700 812' }
  });
  assert.equal(known.statusCode, 200);
  assert.equal(known.json().customerName, 'Found Later');
  assert.equal(known.json().customerPhone, '+48600700812');

  // An offline no-show leaves no number for the black list
  const HOUR = 3_600_000;
  const hourStart = Math.floor(Date.now() / HOUR) * HOUR - 2 * HOUR;
  const { db, pool } = createDb(TEST_URL);
  try {
    const [played] = await db
      .insert(bookings)
      .values({
        tableId: 3,
        startsAt: new Date(hourStart),
        endsAt: new Date(hourStart + HOUR),
        hourlyRateGrosz: BILLIARD_HOUR
      })
      .returning({ id: bookings.id });
    assert.ok(played);
    const listedBefore = (
      await app.inject({ method: 'GET', url: '/api/admin/blacklist', headers })
    ).json().length;
    const noShow = await app.inject({
      method: 'POST',
      url: `/api/admin/bookings/${played.id}/no-show`,
      headers
    });
    assert.equal(noShow.statusCode, 200);
    assert.equal(noShow.json().status, 'no_show');
    const listedAfter = (
      await app.inject({ method: 'GET', url: '/api/admin/blacklist', headers })
    ).json();
    assert.equal(listedAfter.length, listedBefore);

    // The table holds the pair rule, and a site booking always has someone to reach
    await assert.rejects(
      db.insert(bookings).values({
        tableId: 3,
        customerName: 'Half',
        startsAt: new Date(hourStart + 30 * 24 * HOUR),
        endsAt: new Date(hourStart + 30 * 24 * HOUR + HOUR),
        hourlyRateGrosz: BILLIARD_HOUR
      })
    );
    await assert.rejects(
      db.insert(bookings).values({
        tableId: 3,
        startsAt: new Date(hourStart + 31 * 24 * HOUR),
        endsAt: new Date(hourStart + 31 * 24 * HOUR + HOUR),
        hourlyRateGrosz: BILLIARD_HOUR,
        manageTokenHash: 'x'
      })
    );
  } finally {
    await pool.end();
  }
});

test('monthly revenue: every month listed, rental net of cards plus the bar', async () => {
  const headers = staff('198.51.100.130');
  type Month = {
    month: string;
    bookings: number;
    rentalGrosz: number;
    foodGrosz: number;
    revenueGrosz: number;
  };
  const fetchMonths = async (query = '') => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/admin/analytics/monthly${query}`,
      headers
    });
    assert.equal(res.statusCode, 200);
    return res.json() as Month[];
  };

  const HOUR = 3_600_000;
  const monthsBefore = await fetchMonths();
  assert.equal(monthsBefore.length, 12);
  // Oldest first, ending with the month in progress. Read from the answer, not
  // the test's clock: in UTC a Warsaw month starts an hour or two late.
  const [year, month] = (monthsBefore.at(-2)?.month ?? '').split('-').map(Number) as [
    number,
    number
  ];
  const lastMonthStart = new Date(Date.UTC(year, month - 1, 15, 17));
  const nextIndex = year * 12 + month;
  assert.equal(
    monthsBefore.at(-1)?.month,
    `${Math.floor(nextIndex / 12)}-${String((nextIndex % 12) + 1).padStart(2, '0')}`
  );
  assert.ok(Math.abs(Date.now() - lastMonthStart.getTime()) < 62 * 24 * HOUR);
  assert.deepEqual(
    monthsBefore.map(m => m.month),
    monthsBefore.map(m => m.month).toSorted()
  );

  const { db, pool } = createDb(TEST_URL);
  try {
    // Last month: two hours on a 9ft table with one sport card, and a drink
    const [played] = await db
      .insert(bookings)
      .values({
        tableId: 2,
        startsAt: lastMonthStart,
        endsAt: new Date(lastMonthStart.getTime() + 2 * HOUR),
        hourlyRateGrosz: BILLIARD_HOUR,
        sportCardCount: 1,
        discountGrosz: SPORT_CARD_DISCOUNT_GROSZ
      })
      .returning({ id: bookings.id });
    assert.ok(played);
    await db
      .insert(orderItems)
      .values({ bookingId: played.id, foodItemId: 1, quantity: 2, unitPriceGrosz: 1_000 });
    // Cancelled takings are no takings
    await db.insert(bookings).values({
      tableId: 2,
      startsAt: new Date(lastMonthStart.getTime() + 3 * HOUR),
      endsAt: new Date(lastMonthStart.getTime() + 4 * HOUR),
      hourlyRateGrosz: BILLIARD_HOUR,
      status: 'cancelled'
    });
  } finally {
    await pool.end();
  }

  const monthsAfter = await fetchMonths();
  const delta = (key: keyof Omit<Month, 'month'>) =>
    (monthsAfter.at(-2)?.[key] ?? 0) - (monthsBefore.at(-2)?.[key] ?? 0);
  assert.equal(delta('bookings'), 1);
  assert.equal(delta('rentalGrosz'), 2 * BILLIARD_HOUR - SPORT_CARD_DISCOUNT_GROSZ);
  assert.equal(delta('foodGrosz'), 2_000);
  assert.equal(delta('revenueGrosz'), 2 * BILLIARD_HOUR - SPORT_CARD_DISCOUNT_GROSZ + 2_000);
  assert.deepEqual(monthsAfter.at(-1), monthsBefore.at(-1));

  assert.equal((await fetchMonths('?months=3')).length, 3);
  const tooMany = await app.inject({
    method: 'GET',
    url: '/api/admin/analytics/monthly?months=37',
    headers
  });
  assert.equal(tooMany.statusCode, 400);
});

test('a guest order is capped per booking; the desk is not held to the cap', async () => {
  const ip = { 'x-forwarded-for': '198.51.100.60' };
  const menu = await app.inject({ method: 'GET', url: '/api/menu?locale=en' });
  const fries = menu.json().find((i: { slug: string }) => i.slug === 'fries');
  const order = (quantity: number) => [{ foodItemId: fries.id, quantity }];
  const base = {
    tableId: 5,
    date: nextDate(2),
    startMinute: 19 * 60 + 30,
    durationMinutes: 60,
    customerName: 'Order Cap',
    customerPhone: '+48 602 555 010'
  };

  // More than the cap in the booking itself is refused whole
  const tooMuch = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    headers: ip,
    payload: {
      ...base,
      items: Array.from({ length: 5 }, () => ({
        foodItemId: fries.id,
        quantity: MAX_ORDER_ITEM_QUANTITY
      }))
    }
  });
  assert.equal(tooMuch.statusCode, 422);
  assert.equal(tooMuch.json().error, 'too_many_items');

  // …leaving no booking behind: the same slot is still there to take
  const create = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    headers: ip,
    payload: { ...base, items: order(MAX_ORDER_ITEM_QUANTITY) }
  });
  assert.equal(create.statusCode, 201, create.body);
  const booking = create.json();
  const add = (quantity: number) =>
    app.inject({
      method: 'POST',
      url: `/api/bookings/${booking.id}/items`,
      headers: { ...ip, 'x-booking-token': booking.manageToken },
      payload: { items: order(quantity) }
    });

  // Up to the cap, in as many requests as it takes…
  const room = MAX_ORDER_UNITS_PER_BOOKING - MAX_ORDER_ITEM_QUANTITY;
  for (let added = 0; added < room; added += MAX_ORDER_ITEM_QUANTITY) {
    assert.equal((await add(MAX_ORDER_ITEM_QUANTITY)).statusCode, 200);
  }
  // …and not one dish past it
  const over = await add(1);
  assert.equal(over.statusCode, 422);
  assert.equal(over.json().error, 'too_many_items');

  // A big party's tab is the desk's to run
  const desk = await app.inject({
    method: 'POST',
    url: `/api/admin/bookings/${booking.id}/items`,
    headers: staff('198.51.100.60'),
    payload: { items: order(1) }
  });
  assert.equal(desk.statusCode, 200);
  assert.equal(desk.json().foodTotalGrosz, (MAX_ORDER_UNITS_PER_BOOKING + 1) * fries.priceGrosz);
});

test('a tournament hour or fee left blank stays blank, and a real 0 stays 0', async () => {
  // The validator coerces types: as a union of an integer and a null schema,
  // null was turned into 0 — a blank start showed as 00:00, a blank fee as free
  const blank = await createTournament('198.51.100.61', {
    slug: 'blank-hour-cup',
    startsOn: nextDate(6),
    startHour: null,
    entryFeeGrosz: null,
    maxPlayers: null
  });
  assert.equal(blank.startHour, null);
  assert.equal(blank.entryFeeGrosz, null);
  assert.equal(blank.maxPlayers, null);

  const zero = await createTournament('198.51.100.61', {
    slug: 'midnight-free-cup',
    startsOn: nextDate(6),
    startHour: 0,
    entryFeeGrosz: 0
  });
  assert.equal(zero.startHour, 0);
  assert.equal(zero.entryFeeGrosz, 0);

  const cleared = await app.inject({
    method: 'PATCH',
    url: `/api/admin/tournaments/${zero.id}`,
    headers: staff('198.51.100.61'),
    payload: { startHour: null, entryFeeGrosz: null }
  });
  assert.equal(cleared.statusCode, 200, cleared.body);
  assert.equal(cleared.json().startHour, null);
  assert.equal(cleared.json().entryFeeGrosz, null);
});

test('slugs keep accented words whole, and a title used many times still saves', async () => {
  const headers = staff('198.51.100.62');
  const create = (title: string) =>
    app.inject({
      method: 'POST',
      url: '/api/admin/news',
      headers,
      payload: { isPublished: false, translations: [{ locale: 'pl', title }] }
    });

  const accented = await create('Wieczór świąteczny już w sobotę');
  assert.equal(accented.statusCode, 201, accented.body);
  assert.equal(accented.json().slug, 'wieczor-swiateczny-juz-w-sobote');

  // base, base-2 … base-20, then a random suffix instead of a 500
  const slugs = new Set<string>();
  for (let i = 0; i < 23; i++) {
    const res = await create('Turniej cotygodniowy');
    assert.equal(res.statusCode, 201, res.body);
    slugs.add(res.json().slug);
  }
  assert.equal(slugs.size, 23);
  assert.ok(slugs.has('turniej-cotygodniowy-20'));
});

test('guessing one account password is throttled whatever address it comes from', async () => {
  const phone = '+48 600 700 901';
  const registered = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers: { 'x-forwarded-for': '198.51.100.63' },
    payload: { phone, name: 'Throttle Test', password: 'secret-pass-9' }
  });
  assert.equal(registered.statusCode, 201);
  const login = (ip: string, password: string, number = phone) =>
    app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': ip },
      payload: { phone: number, password }
    });

  // A fresh address for each guess walks around the per-address limit…
  for (let i = 0; i < 10; i++) {
    assert.equal((await login(`203.0.113.${10 + i}`, `wrong-pass-${i}`)).statusCode, 401);
  }
  // …but not around the account's own
  const blocked = await login('203.0.113.30', 'wrong-pass-x');
  assert.equal(blocked.statusCode, 429);
  assert.equal(blocked.json().error, 'rate_limited');
  // Even the right password waits out the window
  assert.equal((await login('203.0.113.31', 'secret-pass-9')).statusCode, 429);

  // Another account is unaffected, and a success clears its count
  const other = '+48 600 700 902';
  await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers: { 'x-forwarded-for': '198.51.100.64' },
    payload: { phone: other, name: 'Other Account', password: 'secret-pass-9' }
  });
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < 4; i++) {
      const res = await login(`203.0.113.${40 + round * 10 + i}`, 'wrong-pass', other);
      assert.equal(res.statusCode, 401);
    }
    const ok = await login(`203.0.113.${48 + round * 10}`, 'secret-pass-9', other);
    assert.equal(ok.statusCode, 200);
  }
});

test('moving a booking to another table of the same size keeps its locked rate', async () => {
  const headers = staff('198.51.100.65');
  const created = await app.inject({
    method: 'POST',
    url: '/api/admin/bookings',
    headers,
    payload: {
      tableId: 4,
      date: nextDate(5),
      startMinute: 21 * 60 + 30,
      durationMinutes: 60,
      customerName: 'Rate Lock',
      customerPhone: '+48 602 555 011'
    }
  });
  assert.equal(created.statusCode, 201, created.body);
  const booking = created.json();
  assert.equal(booking.tableTotalGrosz, BILLIARD_HOUR);

  const config = (await app.inject({ method: 'GET', url: '/api/venue-config' })).json();
  const save = (rates: Record<string, number>) =>
    app.inject({
      method: 'PUT',
      url: '/api/admin/venue-config',
      headers,
      payload: { rates, hours: config.hours }
    });
  const move = (tableId: number) =>
    app.inject({
      method: 'PATCH',
      url: `/api/admin/bookings/${booking.id}`,
      headers,
      payload: { tableId }
    });
  try {
    const raised = await save({
      ...config.rates,
      '9ft': BILLIARD_HOUR + 10_00,
      '12ft': BILLIARD_12FT_HOUR + 10_00
    });
    assert.equal(raised.statusCode, 200, raised.body);

    // Table 5 is 9ft like table 4: the guest keeps the price they were quoted
    const sameSize = await move(5);
    assert.equal(sameSize.statusCode, 200, sameSize.body);
    assert.equal(sameSize.json().tableId, 5);
    assert.equal(sameSize.json().tableTotalGrosz, BILLIARD_HOUR);

    // A 12ft table is another tier: quoted at what it costs today
    const bigger = await move(TABLE_12FT_ID);
    assert.equal(bigger.statusCode, 200, bigger.body);
    assert.equal(bigger.json().tableTotalGrosz, BILLIARD_12FT_HOUR + 10_00);
  } finally {
    assert.equal((await save(config.rates)).statusCode, 200);
  }
});

test('a seat staff restore to pending is held from the moment it is restored', async () => {
  const headers = staff('198.51.100.66');
  const cup = await createTournament('198.51.100.66', {
    slug: 'restored-seat-cup',
    minPlayers: 2,
    maxPlayers: 2
  });
  const signUp = await app.inject({
    method: 'POST',
    url: '/api/tournaments/restored-seat-cup/register',
    headers: { 'x-forwarded-for': '198.51.100.66' },
    payload: { name: 'Olga Late', phone: '512 300 366' }
  });
  assert.equal(signUp.statusCode, 201, signUp.body);
  const { db, pool } = createDb(TEST_URL);
  try {
    // Signed up long ago, then cancelled by mistake
    await db
      .update(tournamentRegistrations)
      .set({ status: 'cancelled', createdAt: new Date(Date.now() - PENDING_SEAT_HOLD_MS - 60_000) })
      .where(eq(tournamentRegistrations.tournamentId, cup.id));
  } finally {
    await pool.end();
  }
  const roster = await app.inject({
    method: 'GET',
    url: `/api/admin/tournaments/${cup.id}/registrations`,
    headers
  });
  const [seat] = roster.json();
  const restored = await app.inject({
    method: 'PATCH',
    url: `/api/admin/tournaments/${cup.id}/registrations/${seat.id}`,
    headers,
    payload: { status: 'pending' }
  });
  assert.equal(restored.statusCode, 200, restored.body);
  const page = await app.inject({ method: 'GET', url: '/api/tournaments/restored-seat-cup' });
  assert.equal(page.json().pendingCount, 1);
});

test('a tournament closes its tables while it runs, and only through the tournament', async () => {
  const headers = staff('198.51.100.71');
  // Thursday: the other tests book only hall 1 that day
  const DAY = nextDate(4);
  const nextDay = new Date(Date.parse(`${DAY}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const translations = [
    { locale: 'uk', title: 'Кубок залу 2' },
    { locale: 'pl', title: 'Puchar sali 2' },
    { locale: 'en', title: 'Hall 2 Cup' }
  ];
  const tournamentClosure = async (id: number) => {
    const res = await app.inject({ method: 'GET', url: '/api/admin/closures', headers });
    return res.json().find((c: { tournamentId: number | null }) => c.tournamentId === id);
  };

  const guest = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: {
      tableId: 10,
      date: DAY,
      startMinute: 16 * 60,
      durationMinutes: 120,
      customerName: 'Hall Two Guest',
      customerPhone: '+48601555071'
    }
  });
  assert.equal(guest.statusCode, 201, guest.body);

  // Its tables are taken: nothing is saved, the tournament included
  const refused = await app.inject({
    method: 'POST',
    url: '/api/admin/tournaments',
    headers,
    payload: {
      slug: 'hall-two-cup',
      status: 'registration',
      startsOn: DAY,
      startHour: 15,
      endHour: 23,
      tableIds: [11, 10],
      translations
    }
  });
  assert.equal(refused.statusCode, 409);
  assert.equal(refused.json().error, 'closure_conflicts');
  const list = await app.inject({ method: 'GET', url: '/api/admin/tournaments', headers });
  assert.ok(!list.json().some((t: { slug: string }) => t.slug === 'hall-two-cup'));

  const cancelled = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${guest.json().id}`,
    headers,
    payload: { status: 'cancelled' }
  });
  assert.equal(cancelled.statusCode, 200, cancelled.body);

  const created = await createTournament('198.51.100.71', {
    slug: 'hall-two-cup',
    startsOn: DAY,
    startHour: 15,
    endHour: 23,
    tableIds: [11, 10],
    translations
  });
  assert.deepEqual([created.endHour, created.tableIds], [23, [10, 11]]);
  const closure = await tournamentClosure(created.id);
  assert.deepEqual(
    [closure.startDate, closure.startHour, closure.endDate, closure.endHour],
    [DAY, 15, DAY, 23]
  );
  assert.deepEqual(closure.tableIds, [10, 11]);
  assert.equal(closure.reason, 'Кубок залу 2');

  // Guests can't book into it; the hall's other tables stay open
  const into = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: {
      tableId: 11,
      date: DAY,
      startMinute: 20 * 60,
      durationMinutes: 60,
      customerName: 'Too Late',
      customerPhone: '+48601555072'
    }
  });
  assert.equal(into.statusCode, 409);
  assert.equal(into.json().error, 'slot_closed');
  const beside = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    payload: {
      tableId: 9,
      date: DAY,
      startMinute: 20 * 60,
      durationMinutes: 60,
      customerName: 'Next Table',
      customerPhone: '+48601555073'
    }
  });
  assert.equal(beside.statusCode, 201, beside.body);

  // The closure is the tournament's: not edited or reopened on its own
  const edited = await app.inject({
    method: 'PUT',
    url: `/api/admin/closures/${closure.id}`,
    headers,
    payload: {
      startDate: DAY,
      startHour: 15,
      endDate: DAY,
      endHour: 18,
      tableIds: [10],
      reason: null
    }
  });
  assert.equal(edited.statusCode, 409);
  assert.equal(edited.json().error, 'closure_from_tournament');
  const reopened = await app.inject({
    method: 'DELETE',
    url: `/api/admin/closures/${closure.id}`,
    headers
  });
  assert.equal(reopened.statusCode, 409);
  assert.equal(reopened.json().error, 'closure_from_tournament');

  const patch = (payload: Record<string, unknown>) =>
    app.inject({
      method: 'PATCH',
      url: `/api/admin/tournaments/${created.id}`,
      headers,
      payload
    });

  // Past midnight on the club day's scale: 25 is 01:00 the next date
  assert.equal((await patch({ endHour: 25 })).statusCode, 200);
  const late = await tournamentClosure(created.id);
  assert.equal(late.id, closure.id);
  assert.deepEqual([late.endDate, late.endHour], [nextDay, 1]);

  // An end not after the start is refused, and leaves the closure as it was
  const backwards = await patch({ endHour: 14 });
  assert.equal(backwards.statusCode, 422);
  assert.equal(backwards.json().error, 'end_before_start');
  // Moving the start past the end is the same slip
  assert.equal((await patch({ startHour: 23, endHour: 23 })).statusCode, 422);
  assert.equal((await tournamentClosure(created.id)).endHour, 1);

  // Moving onto the table a guest holds is refused like the first save
  const blocked = await patch({ tableIds: [9, 10, 11] });
  assert.equal(blocked.statusCode, 409);
  assert.deepEqual((await tournamentClosure(created.id)).tableIds, [10, 11]);

  // A new title relabels the hatching
  const retitled = await patch({
    translations: [{ locale: 'uk', title: 'Кубок залу 2: фінал' }]
  });
  assert.equal(retitled.statusCode, 200, retitled.body);
  assert.equal((await tournamentClosure(created.id)).reason, 'Кубок залу 2: фінал');

  // Cancelled or back to draft: the tables open; announced again: they close
  assert.equal((await patch({ status: 'cancelled' })).statusCode, 200);
  assert.equal(await tournamentClosure(created.id), undefined);
  assert.equal((await patch({ status: 'draft' })).statusCode, 200);
  assert.equal(await tournamentClosure(created.id), undefined);
  assert.equal((await patch({ status: 'registration' })).statusCode, 200);
  assert.ok(await tournamentClosure(created.id));

  // No tables ticked, or no end: nothing held
  assert.equal((await patch({ tableIds: [] })).statusCode, 200);
  assert.equal(await tournamentClosure(created.id), undefined);
  assert.equal((await patch({ tableIds: [10] })).statusCode, 200);
  assert.deepEqual((await tournamentClosure(created.id)).tableIds, [10]);
  assert.equal((await patch({ endHour: null })).statusCode, 200);
  assert.equal(await tournamentClosure(created.id), undefined);

  // Spots past the venue's ids are refused by the schema
  assert.equal((await patch({ tableIds: [42] })).statusCode, 400);

  // Deleting the tournament frees its tables
  assert.equal((await patch({ endHour: 23 })).statusCode, 200);
  assert.ok(await tournamentClosure(created.id));
  const removed = await app.inject({
    method: 'DELETE',
    url: `/api/admin/tournaments/${created.id}`,
    headers
  });
  assert.equal(removed.statusCode, 200);
  assert.equal(await tournamentClosure(created.id), undefined);
});

/* Two people on one booking. Each check below is made on the row as it was
 * read; the write must land only if it still is that row. */

/** `weeks` after the next Tuesday: far enough ahead to be nobody else's day. */
function tuesdayIn(weeks: number): IsoDate {
  const day = new Date(`${nextDate(2)}T12:00:00Z`);
  day.setUTCDate(day.getUTCDate() + 7 * weeks);
  return day.toISOString().slice(0, 10) as IsoDate;
}

test('a staff edit never undoes an extension that landed while it was being made', async () => {
  const headers = staff('198.51.100.120');
  const secret = 'a-guest-secret-for-the-race';
  const { db, pool } = createDb(TEST_URL);
  const readConfig = app.venueConfig.get.bind(app.venueConfig);
  try {
    const startsAt = warsawInstantAt(tuesdayIn(10), 16 * 60);
    const [booking] = await db
      .insert(bookings)
      .values({
        tableId: 2,
        customerName: 'Race Guest',
        customerPhone: '+48512971120',
        startsAt,
        endsAt: new Date(startsAt.getTime() + 60 * 60_000),
        hourlyRateGrosz: BILLIARD_HOUR,
        manageTokenHash: hashManageToken(secret)
      })
      .returning({ id: bookings.id });
    assert.ok(booking);

    // The edit reads the booking, then the venue's hours, then writes. The
    // guest's half hour is slipped in at the hours: after the read, before
    // the write.
    let extend: Promise<{ statusCode: number }> | undefined;
    app.venueConfig.get = async () => {
      if (extend === undefined) {
        extend = app.inject({
          method: 'POST',
          url: `/api/bookings/${booking.id}/extend`,
          headers: { 'x-booking-token': secret, 'x-forwarded-for': '198.51.100.121' },
          payload: { additionalMinutes: 30 }
        });
        await extend;
      }
      return readConfig();
    };
    const edit = await app.inject({
      method: 'PATCH',
      url: `/api/admin/bookings/${booking.id}`,
      headers,
      payload: { customerName: 'Renamed Guest' }
    });
    assert.ok(extend);
    assert.equal((await extend).statusCode, 200);

    // The guest was told "extended", so it stays extended; staff are told
    // the booking moved under them and try again on the fresh row
    assert.equal(edit.statusCode, 409);
    assert.equal(edit.json().error, 'booking_changed');
    const [row] = await db.select().from(bookings).where(eq(bookings.id, booking.id));
    assert.ok(row);
    assert.equal((row.endsAt.getTime() - row.startsAt.getTime()) / 60_000, 90);
    assert.equal(row.customerName, 'Race Guest');

    app.venueConfig.get = readConfig;
    const again = await app.inject({
      method: 'PATCH',
      url: `/api/admin/bookings/${booking.id}`,
      headers,
      payload: { customerName: 'Renamed Guest' }
    });
    assert.equal(again.statusCode, 200);
    assert.equal(again.json().customerName, 'Renamed Guest');
    assert.equal(spanHours(again.json()), 1.5);
  } finally {
    app.venueConfig.get = readConfig;
    await pool.end();
  }
});

test('a no-show is restored, not cancelled, and a cancelled booking is not marked one', async () => {
  const headers = staff('198.51.100.122');
  const HOUR = 3_600_000;
  const hourStart = Math.floor(Date.now() / HOUR) * HOUR - 2 * HOUR;
  const { db, pool } = createDb(TEST_URL);
  try {
    const [missed] = await db
      .insert(bookings)
      .values({
        tableId: 9,
        customerName: 'Missed Guest',
        customerPhone: '+48512971122',
        startsAt: new Date(hourStart),
        endsAt: new Date(hourStart + HOUR),
        hourlyRateGrosz: BILLIARD_HOUR
      })
      .returning({ id: bookings.id });
    assert.ok(missed);
    const noShow = await app.inject({
      method: 'POST',
      url: `/api/admin/bookings/${missed.id}/no-show`,
      headers
    });
    assert.equal(noShow.statusCode, 200);

    // Cancelling it would leave its black-list entry with nothing to undo it
    const cancelled = await app.inject({
      method: 'PATCH',
      url: `/api/admin/bookings/${missed.id}`,
      headers,
      payload: { status: 'cancelled' }
    });
    assert.equal(cancelled.statusCode, 409);
    assert.equal(cancelled.json().error, 'booking_no_show');
    const listed = async () =>
      (await app.inject({ method: 'GET', url: '/api/admin/blacklist', headers }))
        .json()
        .some((entry: { phone: string }) => entry.phone === '+48512971122');
    assert.equal(await listed(), true);

    // Restoring is the way out, and takes the entry along
    const restored = await app.inject({
      method: 'PATCH',
      url: `/api/admin/bookings/${missed.id}`,
      headers,
      payload: { status: 'confirmed' }
    });
    assert.equal(restored.statusCode, 200);
    assert.equal(await listed(), false);
  } finally {
    await pool.end();
  }
});

test('signing in forgives the wrong keys typed before it', async () => {
  const ip = '198.51.100.123';
  const guess = (token: string) =>
    app.inject({
      method: 'GET',
      url: '/api/admin/blacklist',
      headers: { 'x-admin-token': token, 'x-forwarded-for': ip }
    });
  // One short of the lockout
  for (let i = 0; i < 9; i++) assert.equal((await guess('wrong-key')).statusCode, 401);
  const session = await app.inject({
    method: 'POST',
    url: '/api/admin/session',
    headers: { 'x-forwarded-for': ip },
    payload: { token: 'test-admin-token' }
  });
  assert.equal(session.statusCode, 200);
  // One more slip later in the shift is the first of a new run, not the tenth
  assert.equal((await guess('wrong-key')).statusCode, 401);
  assert.equal((await guess('test-admin-token')).statusCode, 200);
});

test("an unknown path answers in the API's own shape and counts against the limit", async () => {
  const res = await app.inject({ method: 'GET', url: '/api/no-such-thing' });
  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.json(), { error: 'not_found' });
  assert.ok(res.headers['x-ratelimit-remaining'] !== undefined);
});

test("the live socket opens for the site's own pages only", async () => {
  // A page on another site, in a visitor's browser
  await assert.rejects(
    app.injectWS('/api/ws', { headers: { origin: 'https://elsewhere.example' } }),
    /403/
  );
  // The site itself: the origin's host is the host asked
  const own = await app.injectWS('/api/ws', {
    headers: { origin: 'https://club.example', host: 'club.example' }
  });
  own.terminate();
  // On a port the proxy in front does not pass on with the name
  const onPort = await app.injectWS('/api/ws', {
    headers: { origin: 'http://127.0.0.1:8080', host: '127.0.0.1' }
  });
  onPort.terminate();
  // A name that only starts like the site's is another site
  await assert.rejects(
    app.injectWS('/api/ws', {
      headers: { origin: 'https://club.example.evil.test', host: 'club.example' }
    }),
    /403/
  );
  // Not a browser: no origin to check
  const script = await app.injectWS('/api/ws');
  script.terminate();
});

test('a locale named twice in one save is refused, not a server error', async () => {
  const headers = staff('198.51.100.124');
  const twice = [
    { locale: 'pl', name: 'Sernik', title: 'Sernik' },
    { locale: 'pl', name: 'Sernik drugi', title: 'Sernik drugi' }
  ];
  const dish = await app.inject({
    method: 'POST',
    url: '/api/admin/menu',
    headers,
    payload: {
      category: 'dessert',
      priceGrosz: 18_00,
      translations: twice.map(({ locale, name }) => ({ locale, name }))
    }
  });
  assert.equal(dish.statusCode, 422);
  assert.equal(dish.json().error, 'duplicate_locale');
  const news = await app.inject({
    method: 'POST',
    url: '/api/admin/news',
    headers,
    payload: { translations: twice.map(({ locale, title }) => ({ locale, title })) }
  });
  assert.equal(news.statusCode, 422);
  assert.equal(news.json().error, 'duplicate_locale');
  const tournament = await app.inject({
    method: 'POST',
    url: '/api/admin/tournaments',
    headers,
    payload: {
      status: 'registration',
      translations: twice.map(({ locale, title }) => ({ locale, title }))
    }
  });
  assert.equal(tournament.statusCode, 422);
  assert.equal(tournament.json().error, 'duplicate_locale');
});

test('a name of spaces alone does not make an account', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers: { 'x-forwarded-for': '198.51.100.125' },
    payload: { phone: '+48 600 700 825', name: '   ', password: 'secret-pass-1' }
  });
  assert.equal(res.statusCode, 422);
  assert.equal(res.json().error, 'invalid_name');
});

test('a booking logged at the desk opens to staff only, not to whoever has its id', async () => {
  const headers = staff('198.51.100.126');
  const created = await app.inject({
    method: 'POST',
    url: '/api/admin/bookings',
    headers,
    payload: {
      tableId: 3,
      date: tuesdayIn(30),
      startMinute: 17 * 60,
      durationMinutes: 60,
      customerName: 'Desk Guest',
      customerPhone: '+48512971126'
    }
  });
  assert.equal(created.statusCode, 201);
  const { id } = created.json();
  const guest = { 'x-forwarded-for': '198.51.100.127' };

  const view = await app.inject({ method: 'GET', url: `/api/bookings/${id}`, headers: guest });
  assert.equal(view.statusCode, 404);
  const cancel = await app.inject({
    method: 'POST',
    url: `/api/bookings/${id}/cancel`,
    headers: guest
  });
  assert.equal(cancel.statusCode, 404);
  // A made-up secret is no better than none
  const guessed = await app.inject({
    method: 'GET',
    url: `/api/bookings/${id}`,
    headers: { ...guest, 'x-booking-token': 'anything' }
  });
  assert.equal(guessed.statusCode, 404);
});

test('delete my account: the password is asked again, the account goes, its bookings stay', async () => {
  const ip = { 'x-forwarded-for': '198.51.100.71' };
  const phone = '+48 600 700 910';
  const registered = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers: ip,
    payload: { phone, name: 'Delete Me', password: 'secret-pass-10', sportCardType: 'multisport' }
  });
  assert.equal(registered.statusCode, 201);
  const userId: string = registered.json().profile.id;
  const token = registered.cookies.find(c => c.name === 'token')?.value;
  assert.ok(token);
  const cookies = { token };

  const booked = await app.inject({
    method: 'POST',
    url: '/api/bookings',
    headers: ip,
    cookies,
    payload: {
      tableId: 4,
      // Within the two weeks a guest may book ahead
      date: nextDate(4),
      startMinute: 16 * 60,
      durationMinutes: 60,
      customerName: 'Delete Me',
      customerPhone: phone
    }
  });
  assert.equal(booked.statusCode, 201, booked.body);
  const booking = booked.json();
  const [owned] = await app.db.select().from(bookings).where(eq(bookings.id, booking.id));
  assert.equal(owned?.userId, userId);

  const remove = (payload: Record<string, string>, sent: Record<string, string> = cookies) =>
    app.inject({ method: 'DELETE', url: '/api/auth/me', headers: ip, cookies: sent, payload });

  // Not signed in, no password, the wrong one: nothing happens
  assert.equal((await remove({ password: 'secret-pass-10' }, {})).statusCode, 401);
  assert.equal((await remove({})).statusCode, 400);
  const wrong = await remove({ password: 'not-my-password' });
  assert.equal(wrong.statusCode, 403);
  assert.equal(wrong.json().error, 'wrong_password');
  assert.equal(
    (await app.inject({ method: 'GET', url: '/api/auth/me', headers: ip, cookies })).statusCode,
    200
  );

  const removed = await remove({ password: 'secret-pass-10' });
  assert.equal(removed.statusCode, 200, removed.body);
  assert.deepEqual(removed.json(), { ok: true });
  // Both cookies are cleared, as on sign-out
  for (const name of ['token', 'piramida.auth']) {
    const cleared = removed.cookies.find(c => c.name === name);
    assert.ok(cleared && (cleared.value === '' || cleared.maxAge === 0 || cleared.expires), name);
  }

  // The row is gone, and with it the hash and the card
  assert.deepEqual(await app.db.select().from(users).where(eq(users.id, userId)), []);
  // A session left on another device is worth nothing now
  assert.equal(
    (await app.inject({ method: 'GET', url: '/api/auth/me', headers: ip, cookies })).statusCode,
    401
  );
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: ip,
    payload: { phone, password: 'secret-pass-10' }
  });
  assert.equal(login.statusCode, 401);

  // The booking stays a booking: confirmed, with the name and number the
  // club needs, managed with its own secret like any guest's
  const [kept] = await app.db.select().from(bookings).where(eq(bookings.id, booking.id));
  assert.equal(kept?.userId, null);
  assert.equal(kept?.status, 'confirmed');
  assert.equal(kept?.customerPhone, '+48600700910');
  const viewed = await app.inject({
    method: 'GET',
    url: `/api/bookings/${booking.id}`,
    headers: { ...ip, 'x-booking-token': booking.manageToken }
  });
  assert.equal(viewed.statusCode, 200);
  // …and no longer opens for the old session alone
  const bySession = await app.inject({
    method: 'GET',
    url: `/api/bookings/${booking.id}`,
    headers: ip,
    cookies
  });
  assert.equal(bySession.statusCode, 404);

  // The number is free to register again
  const again = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers: { 'x-forwarded-for': '198.51.100.72' },
    payload: { phone, name: 'Back Again', password: 'secret-pass-11' }
  });
  assert.equal(again.statusCode, 201);
  assert.equal(again.json().profile.sportCardType, null);
  // The old booking is not handed to the new account
  const mine = await app.inject({
    method: 'GET',
    url: '/api/bookings/mine',
    headers: { 'x-forwarded-for': '198.51.100.72' },
    cookies: { token: again.cookies.find(c => c.name === 'token')!.value }
  });
  assert.deepEqual(mine.json(), []);
});

test('delete my account: a tournament seat taken while signed in stays on the roster', async () => {
  const ip = '198.51.100.73';
  const created = await createTournament(ip, {
    slug: 'delete-account-cup',
    registrationDeadline: nextDate(5),
    minPlayers: 2,
    maxPlayers: 8
  });
  const phone = '+48 600 700 911';
  const registered = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers: { 'x-forwarded-for': ip },
    payload: { phone, name: 'Seat Keeper', password: 'secret-pass-12' }
  });
  const cookies = { token: registered.cookies.find(c => c.name === 'token')!.value };
  const seat = await app.inject({
    method: 'POST',
    url: '/api/tournaments/delete-account-cup/register',
    headers: { 'x-forwarded-for': ip },
    cookies,
    payload: { name: 'Seat Keeper', phone }
  });
  assert.equal(seat.statusCode, 201, seat.body);

  const removed = await app.inject({
    method: 'DELETE',
    url: '/api/auth/me',
    headers: { 'x-forwarded-for': ip },
    cookies,
    payload: { password: 'secret-pass-12' }
  });
  assert.equal(removed.statusCode, 200, removed.body);

  const roster = await app.inject({
    method: 'GET',
    url: `/api/admin/tournaments/${created.id}/registrations`,
    headers: staff(ip)
  });
  assert.equal(roster.statusCode, 200);
  assert.equal(roster.json().length, 1);
  assert.equal(roster.json()[0].phone, '+48600700911');
  assert.equal(roster.json()[0].userId, null);
});

test('delete my account: wrong passwords count against the account like failed sign-ins', async () => {
  const phone = '+48 600 700 912';
  const registered = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers: { 'x-forwarded-for': '198.51.100.74' },
    payload: { phone, name: 'Guess Guard', password: 'secret-pass-13' }
  });
  const cookies = { token: registered.cookies.find(c => c.name === 'token')!.value };
  const remove = (i: number, password: string) =>
    app.inject({
      method: 'DELETE',
      url: '/api/auth/me',
      headers: { 'x-forwarded-for': `203.0.113.${60 + i}` },
      cookies,
      payload: { password }
    });
  for (let i = 0; i < 10; i++) {
    assert.equal((await remove(i, `wrong-pass-${i}`)).statusCode, 403);
  }
  // Even the right one now waits out the window, and the account is intact
  assert.equal((await remove(11, 'secret-pass-13')).statusCode, 429);
  const me = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { 'x-forwarded-for': '203.0.113.80' },
    cookies
  });
  assert.equal(me.statusCode, 200);
});

test('a booking at the longest length allowed cannot be extended, by the guest or the desk', async () => {
  const secret = 'a-guest-secret-for-the-cap';
  // Written straight to the table: eight hours do not fit the seeded evening
  const startsAt = warsawInstantAt(tuesdayIn(11), 12 * 60);
  const [booking] = await app.db
    .insert(bookings)
    .values({
      tableId: 2,
      customerName: 'Long Game',
      customerPhone: '+48512971130',
      startsAt,
      endsAt: new Date(startsAt.getTime() + MAX_BOOKING_MINUTES * 60_000),
      hourlyRateGrosz: BILLIARD_HOUR,
      manageTokenHash: hashManageToken(secret)
    })
    .returning({ id: bookings.id });
  assert.ok(booking);

  const byGuest = await app.inject({
    method: 'POST',
    url: `/api/bookings/${booking.id}/extend`,
    headers: { 'x-booking-token': secret, 'x-forwarded-for': '198.51.100.130' },
    payload: { additionalMinutes: 30 }
  });
  assert.equal(byGuest.statusCode, 422);
  assert.equal(byGuest.json().error, 'booking_too_long');

  const byStaff = await app.inject({
    method: 'PATCH',
    url: `/api/admin/bookings/${booking.id}`,
    headers: staff('198.51.100.130'),
    payload: { extendMinutes: 30 }
  });
  assert.equal(byStaff.statusCode, 422);
  assert.equal(byStaff.json().error, 'booking_too_long');

  const [unchanged] = await app.db.select().from(bookings).where(eq(bookings.id, booking.id));
  assert.equal(unchanged?.endsAt.getTime(), startsAt.getTime() + MAX_BOOKING_MINUTES * 60_000);
});
