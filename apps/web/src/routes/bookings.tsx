import { useEffect, useState } from 'react';
import { Spinner } from '@heroui/react';
import { ChevronRight } from 'lucide-react';
import { useMutation, useQueries, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { formatPln, sizeOf, type BookingDto, type BookingSummaryDto } from '@repo/shared';
import { PageLayout } from '../components/site/PageLayout';
import { DateBadge } from '../components/DateBadge';
import { PHASE_LABELS, PHASE_STYLES, mutationErrorText } from '../components/booking/phase';
import { formatDayLong, intlTag, warsawTime } from '../lib/format';
import { bookingQuery, MY_BOOKINGS_KEY } from '../lib/queries';
import { ApiError, api } from '../lib/api';
import { userAuthFlag } from '../lib/auth';
import { useFlagCookie } from '../lib/hydration';
import { QueryError } from '../components/QueryError';
import { PhoneField } from '../components/PhoneField';
import { forgetBooking, useRecentBookings } from '../lib/recent-bookings';
import { m } from '../paraglide/messages.js';
import { noindexMeta } from '../lib/seo';
import { spotDescription } from '../lib/spots';
import { bookingClubDate, useVenueConfig } from '../lib/venue-config';

export const Route = createFileRoute('/bookings')({
  head: () => ({ meta: noindexMeta(m.seo_title_bookings()) }),
  component: MyBookingsPage
});

/**
 * The guest's bookings: those this browser holds the link to, plus — when
 * signed in — what their account booked on any device. A stored booking the
 * API no longer shows is forgotten. Rendered as they arrive: one slow booking
 * does not hold up the whole list.
 */
function useMyBookings() {
  // localStorage is browser-only: null through SSR and hydration
  const stored = useRecentBookings();
  const signedIn = useFlagCookie(userAuthFlag);

  const results = useQueries({
    queries: (stored ?? []).map(({ id }) => bookingQuery(id))
  });
  // A signed-in guest also sees what their account booked on any device
  const mine = useQuery({
    queryKey: MY_BOOKINGS_KEY,
    queryFn: ({ signal }) => api.myBookings(signal),
    enabled: signedIn
  });

  // A stored booking the API no longer shows us is gone (or never ours): forget it
  const goneIds = results.flatMap((result, index) =>
    result.error instanceof ApiError && result.error.status === 404 && stored?.[index]
      ? [stored[index].id]
      : []
  );
  const goneKey = goneIds.join(',');
  useEffect(() => {
    for (const id of goneKey.split(',')) if (id) forgetBooking(id);
  }, [goneKey]);

  const byId = new Map<string, BookingDto>();
  // The account's list first, so a booking also held in this browser shows as
  // its own entry has it: that one is polled and updated by every change
  for (const booking of [...(mine.data ?? []), ...results.map(result => result.data)]) {
    if (booking) byId.set(booking.id, booking);
  }
  const bookings = [...byId.values()].sort((a, b) => b.startsAt.localeCompare(a.startsAt));

  const isLoading =
    stored == null ||
    (bookings.length === 0 &&
      (results.some(result => result.isPending) || (signedIn && mine.isPending)));
  // A network/5xx failure with nothing to show must not masquerade as "no bookings";
  // the error itself goes along, so a rate limit is said as one
  const failure =
    results.find(
      result => result.error && !(result.error instanceof ApiError && result.error.status === 404)
    )?.error ?? (mine.isError ? mine.error : null);
  const hardFailure = failure !== null;
  const retry = () => {
    results.forEach(result => void result.refetch());
    if (signedIn) void mine.refetch();
  };

  return { bookings, isLoading, hardFailure, failure, retry, signedIn };
}

/**
 * One pass over the newest-first list: what is still ahead (soonest first)
 * and what is over (most recent first).
 */
function splitByPhase(bookings: BookingDto[]): { upcoming: BookingDto[]; past: BookingDto[] } {
  const upcoming: BookingDto[] = [];
  const past: BookingDto[] = [];
  for (const booking of bookings) {
    const ahead = booking.phase === 'upcoming' || booking.phase === 'active';
    (ahead ? upcoming : past).push(booking);
  }
  return { upcoming: upcoming.reverse(), past };
}

/** The guest's bookings in whichever state they are in: loading, failed, none, or grouped. */
function MyBookingsList({
  bookings,
  isLoading,
  hardFailure,
  failure,
  retry
}: Omit<ReturnType<typeof useMyBookings>, 'signedIn'>) {
  if (isLoading) {
    // As tall as the "no bookings" card that follows for most visitors (the
    // same text and button, invisible, with the card's border), so its
    // arrival doesn't push the lookup form down: loading lasts until
    // hydration, seconds on a slow phone, and the 44px jump was the page's
    // whole layout shift
    return (
      <div className="relative flex flex-col items-center gap-5 border border-transparent px-6 py-12 text-center">
        <div aria-hidden className="invisible flex flex-col items-center gap-5">
          <p className="text-lg">{m.no_bookings()}</p>
          <span className="h-12.5" />
        </div>
        <div className="absolute inset-0 flex items-center justify-center">
          <Spinner aria-label={m.loading()} />
        </div>
      </div>
    );
  }
  if (bookings.length === 0) {
    // A network/5xx failure with nothing to show must not masquerade as "no bookings"
    if (hardFailure) return <QueryError error={failure} onRetry={retry} />;
    return (
      <div className="card anim-reveal flex flex-col items-center gap-5 px-6 py-12 text-center">
        <p className="text-lg text-cream-soft">{m.no_bookings()}</p>
        <Link to="/book" className="btn-gold h-12.5 px-7 text-[15px]">
          {m.book_now()}
        </Link>
      </div>
    );
  }
  const { upcoming, past } = splitByPhase(bookings);
  return (
    <div className="flex flex-col gap-10">
      <BookingGroup title={m.bookings_upcoming()} bookings={upcoming} />
      <BookingGroup title={m.bookings_past()} bookings={past} past />
    </div>
  );
}

function MyBookingsPage() {
  const { signedIn, ...list } = useMyBookings();
  return (
    <PageLayout title={m.nav_my_bookings()} width="medium">
      <MyBookingsList {...list} />
      <LookupSection signedIn={signedIn} />
    </PageLayout>
  );
}

function BookingGroup({
  title,
  bookings,
  past = false
}: {
  title: string;
  bookings: BookingDto[];
  past?: boolean;
}) {
  if (bookings.length === 0) return null;
  return (
    <section aria-label={title}>
      <h2 className="text-[15px] font-bold text-golden-light">{title}</h2>
      <ul className="mt-3.5 flex flex-col gap-3">
        {bookings.map(booking => (
          <li key={booking.id} className="anim-stagger-item">
            <Link
              to="/booking/$id"
              params={{ id: booking.id }}
              className="card lift flex items-center gap-4 p-4 md:gap-5 md:p-5"
            >
              <BookingLine booking={booking} muted={past} />
              <span className="flex-none text-right font-bold text-golden-light tabular-nums md:text-lg">
                {formatPln(booking.totalGrosz, intlTag())}
              </span>
              <ChevronRight
                aria-hidden
                className="hidden size-5 flex-none text-grey-cool sm:block"
              />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Day, time, phase and spot — shared by managed bookings and lookup summaries. */
function BookingLine({ booking, muted }: { booking: BookingSummaryDto; muted: boolean }) {
  const { hours } = useVenueConfig();
  // The club day, as the wizard and the booking's own page date it: a 00:30
  // on a late night belongs to the evening before
  const date = bookingClubDate(booking, hours);
  return (
    <>
      <DateBadge date={date} muted={muted} />
      <div className="min-w-0 flex-1">
        <p className="sr-only">{formatDayLong(date)}</p>
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <span className="text-lg font-bold tabular-nums md:text-xl">
            {warsawTime(booking.startsAt)}–{warsawTime(booking.endsAt)}
          </span>
          <span
            className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${PHASE_STYLES[booking.phase]}`}
          >
            {PHASE_LABELS[booking.phase]()}
          </span>
        </div>
        <p className="mt-1 truncate text-sm text-cream-soft">
          {spotDescription(booking.kind, booking.tableLabel, { size: sizeOf(booking.tableId) })}
        </p>
      </div>
    </>
  );
}

/**
 * "Do I have a booking?" from another device, by phone. Summaries only: a
 * phone number is easy to know, so it reveals when — never who, and gives no
 * way to manage the booking (that takes its link, the account, or a call).
 */
function LookupSection({ signedIn }: { signedIn: boolean }) {
  const [phone, setPhone] = useState('');
  const [phoneError, setPhoneError] = useState<string | null>(null);

  // A read, kept as a mutation because it runs on submit: its result is shown
  // from `lookup.data` and no cached query holds it, so nothing to invalidate
  // react-doctor-disable-next-line react-doctor/query-mutation-missing-invalidation
  const lookup = useMutation({
    mutationFn: (value: string) => api.lookupBookings(value)
  });

  const statusMessage = lookup.isError
    ? mutationErrorText(lookup.error)
    : lookup.data?.length === 0
      ? m.find_booking_none()
      : null;

  return (
    <section className="panel mt-12 grid gap-6 p-5 md:mt-14 md:grid-cols-2 md:gap-8 md:p-8">
      <div>
        <h2 className="text-xl font-bold">{m.find_booking_title()}</h2>
        <p className="mt-2 text-sm leading-relaxed text-grey-cool">{m.find_booking_hint()}</p>
        {signedIn ? null : (
          <p className="mt-3 text-sm leading-relaxed text-grey-cool">
            {m.find_booking_signin()}{' '}
            <Link to="/profile" className="font-semibold text-golden-light hover:underline">
              {m.sign_in()}
            </Link>
          </p>
        )}
      </div>
      {/* Needs JavaScript by design: the number is checked in the browser and
          looked up on the separate API service, so there is no server action */}
      {/* react-doctor-disable-next-line react-doctor/no-prevent-default */}
      <form
        className="fields-roomy flex flex-col gap-3"
        // A client-side submission on purpose: the phone check loads its
        // metadata lazily, and the lookup goes to the separate API service
        onSubmit={async event => {
          event.preventDefault();
          if (lookup.isPending) return;
          // The phone metadata is only needed here, on submit: load it then.
          // If it will not load (offline, or a page from before a deploy
          // asking for a file that is gone) the search goes ahead and the API,
          // which checks the number too, answers: before, nothing happened.
          const isValid = await import('@repo/shared/phone').then(
            phones => phones.isValidPhone(phone),
            () => true
          );
          if (!isValid) {
            setPhoneError(m.err_phone_invalid());
            return;
          }
          lookup.mutate(phone.trim());
        }}
      >
        {/* The same field as the booking form, with the country picker: the
            plain field here wanted the number typed differently from there */}
        <PhoneField
          name="phone"
          value={phone}
          onChange={value => {
            setPhone(value);
            setPhoneError(null);
            lookup.reset();
          }}
          isInvalid={phoneError != null}
          errorMessage={phoneError ?? undefined}
        />
        {statusMessage ? (
          <p role="status" className="text-sm text-grey-cool">
            {statusMessage}
          </p>
        ) : null}
        <button
          type="submit"
          // Not disabled while searching: that would drop keyboard focus
          aria-disabled={lookup.isPending || undefined}
          aria-busy={lookup.isPending}
          className="btn-gold h-12.5 w-full text-[15px]"
        >
          {m.btn_find()}
        </button>
      </form>

      {lookup.data && lookup.data.length > 0 ? (
        <div className="md:col-span-2" role="status">
          <ul className="flex flex-col gap-3">
            {lookup.data.map(summary => (
              <li
                key={`${summary.startsAt}-${summary.tableId}`}
                className="card flex items-center gap-4 p-4 md:gap-5"
              >
                <BookingLine booking={summary} muted={false} />
              </li>
            ))}
          </ul>
          <p className="mt-3 text-sm text-grey-cool">{m.find_booking_manage_hint()}</p>
        </div>
      ) : null}
    </section>
  );
}
