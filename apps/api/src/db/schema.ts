import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid
} from 'drizzle-orm/pg-core';
import { TOURNAMENT_REGISTRATION_STATUSES, TOURNAMENT_STATUSES } from '@repo/shared';

/** no_show: the client booked and never came. Staff mark it once the start
 *  has passed; the slot frees up and the number goes on the black list. */
export const bookingStatusEnum = pgEnum('booking_status', ['confirmed', 'cancelled', 'no_show']);

/** How a number got on the black list: a no-show, or staff adding it by hand. */
export const blacklistReasonEnum = pgEnum('blacklist_reason', ['no_show', 'manual']);

export const sportCardTypeEnum = pgEnum('sport_card_type', [
  'multisport',
  'medicover',
  'fitprofit'
]);

export const activityKindEnum = pgEnum('activity_kind', ['billiard', 'darts']);

/** Which cue game a billiard rental is racked for — see `games` on SpotDef. */
export const billiardGameEnum = pgEnum('billiard_game', ['pool', 'piramida']);

/** Both tournament enums are built from the shared literal tuples, so a new
 *  status is one edit in @repo/shared rather than three that can drift. */
export const tournamentStatusEnum = pgEnum('tournament_status', TOURNAMENT_STATUSES);

export const tournamentRegistrationStatusEnum = pgEnum(
  'tournament_registration_status',
  TOURNAMENT_REGISTRATION_STATUSES
);

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  phone: text('phone').notNull().unique(),
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  /** Self-declared; staff verifies the physical card at the reception desk */
  sportCardType: sportCardTypeEnum('sport_card_type'),
  sportCardNumber: text('sport_card_number'),
  /** Club cards are discontinued — no discount, no UI, no longer in the DTO.
   *  The column stays so the numbers survive if the scheme ever comes back. */
  clubCardNumber: text('club_card_number'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
});

/**
 * Bookable spots. Still called `tables` because `bookings.table_id` is written
 * into the hand-written overlap EXCLUDE constraint — renaming would mean
 * rebuilding that guard for no functional gain. `kind` carries what the spot is.
 */
export const tables = pgTable('tables', {
  id: integer('id').primaryKey(),
  label: text('label').notNull(),
  kind: activityKindEnum('kind').notNull().default('billiard')
});

export const bookings = pgTable(
  'bookings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tableId: integer('table_id')
      .notNull()
      .references(() => tables.id),
    /** Null on a dartboard, and on the billiard rentals written before the club
     *  started asking — deliberately not backfilled to 'piramida', which would
     *  invent a fact about games nobody recorded. */
    game: billiardGameEnum('game'),
    /** Both null for an offline client: someone who walked in and played,
     *  logged by the desk without a name or number. Guests always give both. */
    customerName: text('customer_name'),
    customerPhone: text('customer_phone'),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
    status: bookingStatusEnum('status').notNull().default('confirmed'),
    /** Set when a signed-in client booked — enables history */
    userId: uuid('user_id').references(() => users.id),
    /** Partner sport cards declared for this booking, one per player. Guests
     *  can claim them too — the discount is not tied to an account. */
    sportCardCount: integer('sport_card_count').notNull().default(0),
    /** Rate locked in when the booking was written, exactly like an order
     *  line's unit price: repricing the club must not rewrite old receipts. */
    hourlyRateGrosz: integer('hourly_rate_grosz').notNull(),
    discountGrosz: integer('discount_grosz').notNull().default(0),
    /**
     * SHA-256 of the secret handed to the guest once, at creation: holding it
     * (or being the signed-in owner) is what lets someone view, extend, add to
     * or cancel the booking. Null on bookings logged at the desk, which only
     * staff (and the account they were made for, if any) can reach.
     */
    manageTokenHash: text('manage_token_hash'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  t => [
    // Hot paths: availability window scan (status, starts_at), phone lookup, and
    // the user-id FK used by history/discount queries.
    index('bookings_status_starts_at_idx').on(t.status, t.startsAt),
    index('bookings_customer_phone_idx').on(t.customerPhone),
    index('bookings_user_id_idx').on(t.userId),
    // The staff bell: bookings made on the site (they alone carry a secret),
    // newest first. Polled every half minute by every open panel, and without
    // this each poll read and sorted the whole table.
    index('bookings_online_created_at_idx')
      .on(t.createdAt)
      .where(sql`${t.manageTokenHash} is not null`),
    // Every writer validates these, but the database is the last word: a
    // zero-length booking would slip past the overlap guard (an empty range
    // overlaps nothing), and negative money would corrupt every total
    check('bookings_ends_after_start', sql`${t.endsAt} > ${t.startsAt}`),
    // The half-hour grid: starts on :00 or :30 and runs whole half hours,
    // an hour at least. Epoch seconds work because Warsaw is a whole number
    // of hours off UTC, so local :00/:30 is UTC :00/:30 too
    check(
      'bookings_on_half_hour_grid',
      sql`extract(epoch from ${t.startsAt}) % 1800 = 0 and extract(epoch from ${t.endsAt}) % 1800 = 0 and ${t.endsAt} - ${t.startsAt} >= interval '1 hour'`
    ),
    check('bookings_sport_card_count_non_negative', sql`${t.sportCardCount} >= 0`),
    check('bookings_hourly_rate_non_negative', sql`${t.hourlyRateGrosz} >= 0`),
    check('bookings_discount_non_negative', sql`${t.discountGrosz} >= 0`),
    // A client is either known (name and number) or offline (neither): half a
    // contact would slip out of the customer list and the black list alike
    check(
      'bookings_customer_both_or_neither',
      sql`(${t.customerName} is null) = (${t.customerPhone} is null)`
    ),
    // Only the desk logs offline clients; a booking made on the site carries
    // a manage secret and always has someone to reach
    check(
      'bookings_online_has_customer',
      sql`${t.manageTokenHash} is null or ${t.customerPhone} is not null`
    )
  ]
);

/**
 * Phone numbers (E.164, as bookings store them) that may not book online:
 * guests booked and did not come. The desk can still book for them. One row
 * per number; removing it is how staff forgive.
 */
export const blacklist = pgTable('blacklist', {
  phone: text('phone').primaryKey(),
  reason: blacklistReasonEnum('reason').notNull(),
  /** The no-show that put the number here. Restoring that booking ("came
   *  after all") removes the entry; null for a manual entry. */
  bookingId: uuid('booking_id').references(() => bookings.id, { onDelete: 'set null' }),
  note: text('note'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
});

/**
 * Hourly rate per tier, staff-editable. Three rows, keyed by the shared
 * `RateTier` ('9ft' | '12ft' | 'darts') — a text key rather than an enum so a
 * new cloth size is a seed row, not a migration plus a deploy.
 */
export const venueRates = pgTable(
  'venue_rates',
  {
    tier: text('tier').primaryKey(),
    hourlyGrosz: integer('hourly_grosz').notNull()
  },
  t => [check('venue_rates_hourly_non_negative', sql`${t.hourlyGrosz} >= 0`)]
);

/**
 * Opening hours, one row per weekday (0 = Sunday … 6 = Saturday). A day with
 * `opens >= closes` is shut: no slot survives the window arithmetic.
 */
export const venueHours = pgTable(
  'venue_hours',
  {
    weekday: integer('weekday').primaryKey(),
    opens: integer('opens').notNull(),
    closes: integer('closes').notNull()
  },
  t => [
    check('venue_hours_weekday_range', sql`${t.weekday} between 0 and 6`),
    check('venue_hours_opens_range', sql`${t.opens} between 0 and 24`),
    // Past 24 is the next morning, to 02:00 at the latest (MAX_CLOSE_HOUR)
    check('venue_hours_closes_range', sql`${t.closes} between 0 and 26`)
  ]
);

/**
 * Time the club, or some of its spots, takes no bookings: a private event, a
 * holiday, a table having its cloth changed. On top of the weekly hours, never
 * instead of them. Bookings and closures check each other under one advisory
 * lock (services/closures.ts), so neither can slip in under the other.
 */
export const closures = pgTable(
  'closures',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
    /** The spots it closes; null closes the whole club */
    tableIds: integer('table_ids').array(),
    /** Shown to guests when the whole club is closed */
    reason: text('reason'),
    /**
     * Set when a tournament holds these spots: the closure is written, moved
     * and removed with the tournament (admin-tournaments), never by hand.
     */
    tournamentId: integer('tournament_id').references(() => tournaments.id, {
      onDelete: 'cascade'
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  t => [
    // Every reader asks for the ones not over yet
    index('closures_ends_at_idx').on(t.endsAt),
    // One closure per tournament; also the lookup when it is synced
    uniqueIndex('closures_tournament_id_idx').on(t.tournamentId),
    check('closures_ends_after_start', sql`${t.endsAt} > ${t.startsAt}`)
  ]
);

export const foodItems = pgTable(
  'food_items',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    slug: text('slug').notNull().unique(),
    category: text('category').notNull(),
    priceGrosz: integer('price_grosz').notNull(),
    isAvailable: boolean('is_available').notNull().default(true)
  },
  t => [check('food_items_price_non_negative', sql`${t.priceGrosz} >= 0`)]
);

export const foodItemTranslations = pgTable(
  'food_item_translations',
  {
    foodItemId: integer('food_item_id')
      .notNull()
      .references(() => foodItems.id, { onDelete: 'cascade' }),
    locale: text('locale').notNull(),
    name: text('name').notNull(),
    description: text('description')
  },
  t => [primaryKey({ columns: [t.foodItemId, t.locale] })]
);

/**
 * Home-screen news carousel, managed from the admin panel. Everything
 * locale-independent lives here; the copy is per-locale in
 * `news_item_translations`, same split as food items.
 */
export const newsItems = pgTable(
  'news_items',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    /** URL key of the item's own page — /news/:slug; stable once published */
    slug: text('slug').notNull().unique(),
    /** Optional illustration (also the article's cover): app-relative path or http(s) URL */
    imageUrl: text('image_url'),
    /** Optional target the card links to instead of its own page */
    linkUrl: text('link_url'),
    isPublished: boolean('is_published').notNull().default(true),
    /** Staff-controlled carousel position, ascending */
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  // The public carousel reads exactly this slice on every home-page render
  t => [index('news_items_published_sort_idx').on(t.isPublished, t.sortOrder)]
);

export const newsItemTranslations = pgTable(
  'news_item_translations',
  {
    newsItemId: integer('news_item_id')
      .notNull()
      .references(() => newsItems.id, { onDelete: 'cascade' }),
    locale: text('locale').notNull(),
    title: text('title').notNull(),
    /** One-line teaser for the carousel card */
    body: text('body'),
    /** Full article for /news/:slug in the light markup `parseArticle` reads; null = card only */
    content: text('content')
  },
  t => [primaryKey({ columns: [t.newsItemId, t.locale] })]
);

/**
 * Club tournaments. Dates are stored as venue-local calendar values, not
 * instants: the rest of the app already speaks Warsaw wall clock (see
 * `hoursForDate`), and an announced tournament often has no date at all until
 * the roster fills — `starts_on` stays null until it does.
 */
export const tournaments = pgTable(
  'tournaments',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    /** URL key, stable once announced — /tournaments/:slug */
    slug: text('slug').notNull().unique(),
    startsOn: date('starts_on'),
    /** Venue-local start hour, same convention as a booking slot */
    startHour: integer('start_hour'),
    /**
     * Venue-local end hour on the club day's scale: past 24 is the morning
     * after (25 = 01:00), as with the weekly closing hour. Always after
     * `start_hour`; the spots in `table_ids` are closed in between.
     */
    endHour: integer('end_hour'),
    /** Spots the tournament is played on; closed to bookings while it runs */
    tableIds: integer('table_ids')
      .array()
      .notNull()
      .default(sql`'{}'::integer[]`),
    /** Last day sign-ups are accepted, inclusive */
    registrationDeadline: date('registration_deadline'),
    /** Paid in person at the reception desk — the site never takes money */
    entryFeeGrosz: integer('entry_fee_grosz'),
    /** Players needed before the bracket is played; 0 = no threshold */
    minPlayers: integer('min_players').notNull().default(0),
    /** Hard cap on the roster; null = uncapped */
    maxPlayers: integer('max_players'),
    status: tournamentStatusEnum('status').notNull().default('draft'),
    /** Optional poster: app-relative path or absolute http(s) URL */
    imageUrl: text('image_url'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  // The public list reads exactly this slice: everything but drafts, soonest first
  t => [
    index('tournaments_status_starts_on_idx').on(t.status, t.startsOn),
    check('tournaments_min_players_non_negative', sql`${t.minPlayers} >= 0`),
    check('tournaments_start_hour_range', sql`${t.startHour} between 0 and 23`),
    check('tournaments_end_hour_range', sql`${t.endHour} between 1 and 26`),
    check('tournaments_entry_fee_non_negative', sql`${t.entryFeeGrosz} >= 0`)
  ]
);

export const tournamentTranslations = pgTable(
  'tournament_translations',
  {
    tournamentId: integer('tournament_id')
      .notNull()
      .references(() => tournaments.id, { onDelete: 'cascade' }),
    locale: text('locale').notNull(),
    title: text('title').notNull(),
    summary: text('summary'),
    details: text('details')
  },
  t => [primaryKey({ columns: [t.tournamentId, t.locale] })]
);

/**
 * One seat on a tournament roster. Accounts stay optional throughout the app, so
 * the phone — not a user id — is the identity of a sign-up, and the unique index
 * on (tournament, phone) is what stops one player taking two seats. `user_id` is
 * filled in opportunistically when a signed-in customer registers.
 */
export const tournamentRegistrations = pgTable(
  'tournament_registrations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tournamentId: integer('tournament_id')
      .notNull()
      .references(() => tournaments.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** Normalized to E.164 on write, like every other phone in the schema */
    phone: text('phone').notNull(),
    userId: uuid('user_id').references(() => users.id),
    /** pending until staff take the entry fee at the reception desk */
    status: tournamentRegistrationStatusEnum('status').notNull().default('pending'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  t => [
    uniqueIndex('tournament_registrations_tournament_phone_idx').on(t.tournamentId, t.phone),
    // Seat counts group by exactly this pair on every tournament read
    index('tournament_registrations_tournament_status_idx').on(t.tournamentId, t.status)
  ]
);

export const orderItems = pgTable(
  'order_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    bookingId: uuid('booking_id')
      .notNull()
      .references(() => bookings.id, { onDelete: 'cascade' }),
    foodItemId: integer('food_item_id')
      .notNull()
      .references(() => foodItems.id),
    quantity: integer('quantity').notNull(),
    unitPriceGrosz: integer('unit_price_grosz').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  // Every DTO load fetches order items by booking_id — avoid the seq scan.
  t => [
    index('order_items_booking_id_idx').on(t.bookingId),
    check('order_items_quantity_positive', sql`${t.quantity} > 0`),
    check('order_items_unit_price_non_negative', sql`${t.unitPriceGrosz} >= 0`)
  ]
);
