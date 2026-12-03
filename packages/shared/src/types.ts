import type { Locale } from './locales.ts';
import type { RateTable } from './pricing.ts';
import type { ClosureDto } from './closures.ts';
import type { IsoDate, WeeklyHours } from './schedule.ts';
import type {
  TournamentRegistrationState,
  TournamentRegistrationStatus,
  TournamentStatus
} from './tournaments.ts';

/** no_show: booked, never came — marked by staff once the start has passed. */
export type BookingStatus = 'confirmed' | 'cancelled' | 'no_show';

/** Derived from status + current time; never stored. */
export type BookingPhase = 'upcoming' | 'active' | 'finished' | 'cancelled' | 'no_show';

/** What a spot is booked for — picks the hourly rate and how it's labelled. */
export type ActivityKind = 'billiard' | 'darts';

/**
 * Cue game a billiard table is racked for. Which games a table can host is a
 * property of the table, not of the booking — see `games` on SpotDef: the 9ft
 * tables in hall 1 take either, the 12ft ones in hall 2 are pyramid-only.
 * Booked per rental so staff know which balls to set out; it does not move the
 * price, which follows cloth size alone.
 */
export type BilliardGame = 'pool' | 'piramida';

/**
 * A bookable spot: a billiard table or a dartboard. Still named "table"
 * throughout the DB and the DTOs — `bookings.table_id` is load-bearing for the
 * hand-written overlap EXCLUDE constraint, so the column keeps its name and
 * `kind` carries the distinction.
 */
export interface TableDto {
  id: number;
  label: string;
  kind: ActivityKind;
}

/** One half-hour slot of a spot's day. */
export interface SlotDto {
  /** Minutes after local Warsaw midnight, e.g. 990 for 16:30 */
  startMinute: number;
  /** Bookable by the public: not taken AND not in the past. */
  available: boolean;
  /** Occupied by a confirmed booking, regardless of pastness. Lets staff log
   *  walk-in games that already started today (which `available` hides). */
  booked: boolean;
  /** Inside a closure staff set for this spot or the whole club: nobody books it. */
  closed: boolean;
}

export interface TableAvailabilityDto {
  tableId: TableDto['id'];
  kind: ActivityKind;
  label: TableDto['label'];
  slots: SlotDto[];
}

export interface AvailabilityDto {
  date: IsoDate;
  open: number;
  close: number;
  tables: TableAvailabilityDto[];
}

/**
 * What the club charges and when it is open — staff-editable, so every screen
 * and every server-side check reads it from here rather than from a constant.
 * Booked rentals are unaffected by a later change: the hourly rate is locked
 * onto the booking when it is written, the way a dish keeps its unit price.
 */
export interface VenueConfigDto {
  rates: RateTable;
  /** Seven days, index = JS weekday (0 = Sunday … 6 = Saturday) */
  hours: WeeklyHours;
  /** The whole club's closures that have not ended yet, soonest first. Ones
   *  for single spots stay staff-side: they show as taken spots instead. */
  closures: ClosureDto[];
}

export interface MenuItemDto {
  id: number;
  slug: string;
  category: string;
  priceGrosz: number;
  name: string;
  description: string | null;
}

export interface OrderItemDto {
  id: string;
  foodItemId: MenuItemDto['id'];
  slug: MenuItemDto['slug'];
  quantity: number;
  unitPriceGrosz: number;
}

export interface BookingDto {
  id: string;
  tableId: TableDto['id'];
  kind: ActivityKind;
  /** Null on a dartboard, and on billiard bookings taken before the club
   *  started asking — never assume "no game" means pool. */
  game: BilliardGame | null;
  /** Number within the kind ("Table 3", "Dartboard 1") — not the global id */
  tableLabel: TableDto['label'];
  /** Both null for an offline client the desk logged without a name or
   *  number; a booking made on the site always has both. */
  customerName: string | null;
  customerPhone: string | null;
  startsAt: string;
  endsAt: string;
  status: BookingStatus;
  phase: BookingPhase;
  items: OrderItemDto[];
  /** Rental of the booked spot — billiard table or dartboard */
  tableTotalGrosz: number;
  foodTotalGrosz: number;
  /** Partner sport cards declared at booking time, one per player */
  sportCardCount: number;
  /** Sport-card discount locked in at booking time */
  discountGrosz: number;
  totalGrosz: number;
}

/**
 * What the guest gets back when a booking is made: the booking plus the
 * secret that manages it. The secret is returned this once and only its hash
 * is stored — whoever holds it (or the signed-in owner) may view, extend,
 * add food to or cancel the booking. Sent back as the `x-booking-token` header.
 */
export interface CreatedBookingDto extends BookingDto {
  manageToken: string;
}

/**
 * Phone lookup result: enough to tell a guest "you have a booking on Friday
 * at 18:00", but no id, name or phone — knowing a number must not be enough to
 * see who booked or to manage the booking.
 */
export interface BookingSummaryDto {
  startsAt: BookingDto['startsAt'];
  endsAt: BookingDto['endsAt'];
  tableId: BookingDto['tableId'];
  kind: BookingDto['kind'];
  tableLabel: BookingDto['tableLabel'];
  phase: BookingDto['phase'];
}

export type SportCardType = 'multisport' | 'medicover' | 'fitprofit';

export interface UserProfileDto {
  id: string;
  phone: string;
  name: string;
  sportCardType: SportCardType | null;
  sportCardNumber: string | null;
}

/** The session itself travels only as an HttpOnly cookie — never in a body script can read. */
export interface AuthResponseDto {
  profile: UserProfileDto;
}

/** Derived from the DTOs (Pick, not re-declared) so drift breaks the build. */
export interface NewOrderItem extends Pick<OrderItemDto, 'foodItemId' | 'quantity'> {}

/**
 * A booking a guest made on the site (not at the desk): what the staff
 * panel's bell lists and alerts about.
 */
export interface AdminOnlineBookingDto extends Pick<
  BookingDto,
  'id' | 'kind' | 'game' | 'tableLabel' | 'startsAt' | 'endsAt' | 'status'
> {
  /** A guest always leaves both */
  customerName: string;
  customerPhone: string;
  createdAt: string;
}

/** A customer aggregated from their bookings — there are no accounts, phone is the key. */
export interface AdminCustomerDto {
  phone: string;
  /** Name from the most recent booking */
  name: string;
  bookingsCount: number;
  cancelledCount: number;
  /** Bookings staff marked as "didn't come" */
  noShowCount: number;
  /** On the black list: cannot book online */
  blacklisted: boolean;
  firstSeen: string;
  lastSeen: string;
  /** Table rental + food across confirmed bookings */
  totalSpentGrosz: number;
}

/** A number on the black list. Name and counts come from its bookings. */
export interface AdminBlacklistEntryDto {
  phone: string;
  reason: 'no_show' | 'manual';
  note: string | null;
  createdAt: string;
  /** The no-show booking that put it here; null for a manual entry */
  bookingId: BookingDto['id'] | null;
  /** Name from the most recent booking with this number, if any */
  name: string | null;
  noShowCount: number;
  lastNoShowAt: string | null;
}

export interface AdminTopItemDto {
  foodItemId: MenuItemDto['id'];
  slug: MenuItemDto['slug'];
  totalQuantity: number;
}

export interface MenuTranslationDto {
  locale: Locale;
  name: string;
  description: string | null;
}

/** Menu row for staff: includes hidden items (uk display name) + all translations. */
export interface AdminMenuItemDto extends MenuItemDto {
  isAvailable: boolean;
  translations: MenuTranslationDto[];
}

/**
 * A staff-uploaded picture. `url` is app-relative (`/api/uploads/<hash>.<ext>`)
 * so it passes `isSafeUrl` and can be stored in any `imageUrl` column as-is.
 */
export interface UploadedImageDto {
  url: string;
}

/** One card of the home-screen carousel, already resolved to a single locale. */
export interface NewsItemDto {
  id: number;
  /** URL key of the item's own page — /news/:slug */
  slug: string;
  title: string;
  /** One-line teaser */
  body: string | null;
  /** App-relative path or absolute http(s) URL — see `isSafeUrl`; doubles as the article cover */
  imageUrl: string | null;
  /** Explicit target the card links to; when null the card opens its page if it has an article */
  linkUrl: string | null;
  /** ISO instant the item was created — the date shown on the page */
  publishedAt: string;
  /** True when the resolved locale has article content — the card then links to /news/:slug */
  hasArticle: boolean;
}

/** The item's own page: the card plus its full text in the light article markup. */
export interface NewsArticleDto extends NewsItemDto {
  content: string | null;
}

export interface NewsTranslationDto {
  locale: Locale;
  title: string;
  body: string | null;
  /** Article body (see `parseArticle` in the web app); null = card only */
  content: string | null;
}

/** News row for staff: includes hidden items (uk display copy) + all translations. */
export interface AdminNewsItemDto extends NewsItemDto {
  isPublished: boolean;
  /** Ascending carousel position; ties break by newest first. */
  sortOrder: number;
  translations: NewsTranslationDto[];
}

/**
 * A club tournament, already resolved to a single locale. Dates are venue-local
 * calendar values rather than instants: the whole app speaks Warsaw wall clock
 * (see `hoursForDate`), and a tournament whose date is still unknown has none.
 */
export interface TournamentDto {
  id: number;
  /** URL key — /tournaments/:slug */
  slug: string;
  title: string;
  /** One-line pitch for the carousel and the list page */
  summary: string | null;
  /** Full announcement: format, rules, prizes */
  details: string | null;
  imageUrl: string | null;
  status: TournamentStatus;
  /** null while the date depends on filling the roster */
  startsOn: IsoDate | null;
  /** Venue-local start hour (18 = 18:00); null when only the date is settled */
  startHour: number | null;
  /** On the club day's scale (25 = 01:00 the morning after); null until staff set it */
  endHour: number | null;
  /** Last day sign-ups are accepted, inclusive */
  registrationDeadline: IsoDate | null;
  /** Paid at the reception desk; null when the club has not priced it yet */
  entryFeeGrosz: number | null;
  /** Players needed before the bracket is played; 0 = no threshold */
  minPlayers: number;
  /** Hard cap on the roster; null = uncapped */
  maxPlayers: number | null;
  /** Fee paid at the reception desk */
  confirmedCount: number;
  /** Signed up online, fee not paid yet */
  pendingCount: number;
  /** Derived from status + play day + deadline + capacity — see `registrationStateOf` */
  registrationState: TournamentRegistrationState;
  /** When staff added the tournament (ISO instant); sign-ups never opened before it */
  createdAt: string;
}

/** What a visitor submits to hold a seat. */
export interface TournamentRegistrationInput {
  name: string;
  /** Any format libphonenumber accepts; stored normalized to E.164 */
  phone: string;
}

/** The seat that was just taken, plus the tournament with its counters refreshed. */
export interface TournamentRegistrationResultDto {
  status: TournamentRegistrationStatus;
  tournament: TournamentDto;
}

export interface TournamentTranslationDto {
  locale: Locale;
  title: string;
  summary: string | null;
  details: string | null;
}

/** Tournament row for staff: includes drafts (uk display copy) + all translations. */
export interface AdminTournamentDto extends TournamentDto {
  translations: TournamentTranslationDto[];
  /** Spots the tournament is played on, ascending; empty = none held */
  tableIds: number[];
}

/** One roster entry, staff view — the only place sign-up names and phones appear. */
export interface AdminTournamentRegistrationDto {
  id: string;
  tournamentId: TournamentDto['id'];
  name: string;
  phone: string;
  status: TournamentRegistrationStatus;
  /** Set when a signed-in customer registered — sign-ups do not require an account */
  userId: string | null;
  createdAt: string;
}

export interface AdminDailyStatDto {
  date: IsoDate;
  bookings: number;
  /** Net revenue: table rental + food − discounts, confirmed bookings only */
  revenueGrosz: number;
}

export interface AdminTableUtilizationDto {
  tableId: TableDto['id'];
  kind: ActivityKind;
  /** Number within the kind — what the bar is captioned with, never the id */
  label: TableDto['label'];
  bookedHours: number;
  openHours: number;
}

export interface AdminStartHourDto {
  hour: number;
  bookings: number;
}

export interface AdminAnalyticsDto {
  days: number;
  daily: AdminDailyStatDto[];
  tables: AdminTableUtilizationDto[];
  startHours: AdminStartHourDto[];
}

/** One calendar month of takings: confirmed bookings, by the club's day. */
export interface AdminMonthlyRevenueDto {
  /** 'YYYY-MM'. A late night's small hours count on the evening, so 00:30
   *  on 1 December is November's. */
  month: string;
  bookings: number;
  /** Table rental net of sport-card discounts */
  rentalGrosz: number;
  foodGrosz: number;
  /** rentalGrosz + foodGrosz: the same net figure the daily chart sums */
  revenueGrosz: number;
}

export interface AdminStatsDto {
  date: IsoDate;
  todayBookings: number;
  activeNow: number;
  upcomingToday: number;
  todayRevenueGrosz: number;
  /** Rolling 7 days ending today (venue timezone) */
  weekRevenueGrosz: number;
  /** Most ordered food over the last 30 days */
  topItems: AdminTopItemDto[];
}

export interface CreateBookingInput {
  tableId: TableDto['id'];
  date: IsoDate;
  /** Minutes after local midnight, on the half-hour grid (18:30 = 1110) */
  startMinute: number;
  /** At least an hour, in half-hour steps (90 = 1:30) */
  durationMinutes: number;
  customerName: string;
  customerPhone: string;
  /** Self-declared, guests included — staff verify the physical cards on site */
  sportCardCount?: number;
  items?: NewOrderItem[];
  /** Omitted on a dartboard; omitted on a billiard table it defaults to the
   *  spot's first offered game (pyramid everywhere today). */
  game?: BilliardGame;
}
