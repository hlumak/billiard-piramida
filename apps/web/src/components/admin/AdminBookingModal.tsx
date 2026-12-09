import { memo, useReducer, useState, type Dispatch } from 'react';
import { Minus, Pencil, Plus } from 'lucide-react';
import { Button, Input, Label, Modal, Spinner, TextField } from '@heroui/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  MAX_BOOKING_MINUTES,
  MAX_SPORT_CARDS_PER_BOOKING,
  MIN_BOOKING_MINUTES,
  SLOT_MINUTES,
  defaultGameFor,
  gamesFor,
  maxDurationAt,
  slotStartsForDate,
  type BilliardGame,
  type BookingDto,
  type IsoDate,
  type TableAvailabilityDto,
  type WeeklyHours
} from '@repo/shared';
import { isValidPhone } from '@repo/shared/phone';
import { adminApi, adminBlacklistQuery, type AdminBookingPatch } from '../../lib/admin-api';
import { ApiError } from '../../lib/api';
import { bookingMinutes, formatClock, formatDuration } from '../../lib/format';
import { availabilityQuery } from '../../lib/queries';
import { gameName, spotName } from '../../lib/spots';
import { m } from '../../paraglide/messages.js';
import { AdminDatePicker } from './AdminDatePicker';
import { PhoneField } from '../PhoneField';
import { AdminSwitch } from './AdminSwitch';
import { bookingClubDate, clubMoment, useVenueConfig } from '../../lib/venue-config';

const chip = (selected: boolean, disabled = false) =>
  `h-9 min-w-14 rounded-[10px] px-2.5 text-sm font-semibold transition-colors ${
    selected
      ? 'bg-golden text-btn-text'
      : disabled
        ? 'bg-club-green text-grey-cool opacity-40'
        : 'bg-club-green text-creme hover:bg-surface-hover'
  }`;

/** A slot picked elsewhere (e.g. the schedule grid) that seeds the form. */
export interface NewBookingPrefill {
  date: IsoDate;
  /** Minutes after local midnight */
  startMinute: number;
  tableId: number;
}

interface FormState {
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

type FormAction =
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

interface FormSeed {
  prefill?: NewBookingPrefill | undefined;
  /** Present in edit mode: the booking whose window the form starts from */
  booking?: BookingDto | undefined;
  /** The week in force: a booking in a late night's small hours is the evening's */
  hours: WeeklyHours;
}

function initialForm({ prefill, booking, hours }: FormSeed): FormState {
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
function formReducer(state: FormState, action: FormAction): FormState {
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

function submitErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'slot_taken') return m.err_slot_taken();
    if (err.code === 'slot_closed') return m.err_slot_closed();
    if (err.code === 'invalid_phone') return m.err_phone_invalid();
    if (err.code === 'outside_operating_hours') return m.err_outside_hours();
    if (err.code === 'booking_too_long') return m.err_booking_too_long();
  }
  return m.err_generic();
}

interface SlotWindow {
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
function isFreeForWindow(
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

/** Reception desk: create a booking for a walk-in / phone client. */
export function AdminNewBooking() {
  const [isOpen, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="btn-gold h-11 flex-none rounded-xl px-3.5 text-sm sm:px-4.5 sm:text-[15px]"
      >
        <Plus aria-hidden className="size-4.5" strokeWidth={2.4} />
        <span className="sm:hidden">{m.admin_book_short()}</span>
        <span className="hidden sm:inline">{m.admin_new_booking()}</span>
      </button>
      {/* Mounted only while open: the button lives in the panel's header for
          the whole shift, and each booking starts from today with an empty form */}
      {isOpen ? <AdminBookingModal isOpen={isOpen} onOpenChange={setOpen} /> : null}
    </>
  );
}

/** Row action: reopen an existing booking to move, retable or re-price it. */
export function AdminEditBooking({ booking }: { booking: BookingDto }) {
  const [isOpen, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        title={m.admin_edit_tip()}
        onClick={() => setOpen(true)}
        className="btn-outline h-9 rounded-[10px] border-creme/25 px-3 text-[13px]"
      >
        <Pencil aria-hidden className="size-3.5" strokeWidth={2.2} />
        {m.admin_edit_btn()}
      </button>
      {/* Keyed so reopening after a change starts from the saved window */}
      {isOpen ? (
        <AdminBookingModal
          key={`${booking.startsAt}:${booking.tableId}`}
          isOpen={isOpen}
          onOpenChange={setOpen}
          booking={booking}
        />
      ) : null}
    </>
  );
}

/**
 * The first thing the form still needs, said under the disabled button
 * rather than leaving staff to work out why it does nothing; null when
 * the booking can be saved.
 */
function firstMissing({ startMinute, tableId, offline, name, phone }: FormState): string | null {
  if (startMinute === null) return m.missing_start();
  if (tableId === null) return m.missing_table();
  if (offline) return null;
  if (name.trim().length === 0) return m.missing_name();
  if (!isValidPhone(phone)) return m.missing_phone();
  return null;
}

/**
 * The spots for the picked window. Until a start is picked none can be
 * judged free, and a row of greyed-out buttons gave no reason why, so the
 * picker says what it is waiting for instead.
 */
function SpotPicker({
  tables,
  slotWindow,
  booking,
  venueHours,
  tableId,
  onPick
}: {
  tables: TableAvailabilityDto[] | undefined;
  slotWindow: SlotWindow | null;
  booking: BookingDto | undefined;
  venueHours: WeeklyHours;
  tableId: number | null;
  onPick: (tableId: number) => void;
}) {
  if (!tables) return <Spinner size="sm" aria-label={m.loading()} />;
  if (slotWindow === null) {
    return (
      <p className="rounded-xl border border-dashed border-creme/20 px-3 py-2.5 text-sm text-grey-cool">
        {m.admin_pick_start_first()}
      </p>
    );
  }
  return (
    <div className="flex flex-wrap gap-1.5">
      {tables.map(table => {
        const free = isFreeForWindow(table, slotWindow, booking, venueHours);
        return (
          <button
            key={table.tableId}
            type="button"
            disabled={!free}
            aria-pressed={tableId === table.tableId}
            onClick={() => onPick(table.tableId)}
            className={chip(tableId === table.tableId, !free)}
          >
            {spotName(table.kind, table.label)}
          </button>
        );
      })}
    </div>
  );
}

const stepper =
  'flex size-9 items-center justify-center rounded-full border-[1.5px] transition-colors hover:bg-creme/6 disabled:cursor-not-allowed disabled:opacity-40';

/** Sport cards shown at the desk: a counter, not eleven numbered chips. */
function CardCounter({ value, onChange }: { value: number; onChange: (next: number) => void }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-xl bg-club-green px-3.5 py-2.5">
      <span className="text-sm text-creme">{m.admin_sport_cards()}</span>
      <div className="flex items-center gap-3">
        <button
          type="button"
          aria-label={`${m.admin_sport_cards()} −`}
          disabled={value <= 0}
          onClick={() => onChange(value - 1)}
          className={`${stepper} border-creme/35 text-creme`}
        >
          <Minus aria-hidden className="size-4" />
        </button>
        <output
          aria-live="polite"
          className="min-w-5 text-center text-lg font-bold text-golden tabular-nums"
        >
          {value}
        </output>
        <button
          type="button"
          aria-label={`${m.admin_sport_cards()} +`}
          disabled={value >= MAX_SPORT_CARDS_PER_BOOKING}
          onClick={() => onChange(value + 1)}
          className={`${stepper} border-golden text-golden`}
        >
          <Plus aria-hidden className="size-4" />
        </button>
      </div>
    </div>
  );
}

/**
 * The name and phone inputs. Memoised: the switch beside them re-renders the
 * form, and these need not follow — re-rendering the phone field walks its
 * 245-country list again.
 */
const ContactInputs = memo(function ContactInputs({
  name,
  phone,
  dispatch
}: {
  name: string;
  phone: string;
  dispatch: Dispatch<FormAction>;
}) {
  return (
    <>
      <TextField
        name="customerName"
        value={name}
        onChange={value => dispatch({ type: 'name', name: value })}
      >
        <Label>{m.name_label()}</Label>
        <Input placeholder={m.admin_guest_name_placeholder()} />
      </TextField>
      <PhoneField
        name="customerPhone"
        value={phone}
        onChange={value => dispatch({ type: 'phone', phone: value })}
      />
    </>
  );
});

/**
 * Who the booking is for: a name and number, or an offline client with
 * neither. Mounted only while the dialog is open, like the rest of its body.
 */
function ClientFields({
  offline,
  canBeOffline,
  name,
  phone,
  dispatch
}: {
  offline: boolean;
  canBeOffline: boolean;
  name: string;
  phone: string;
  dispatch: Dispatch<FormAction>;
}) {
  // The desk may book a black-listed number; it should know it is doing so
  const { data: blacklist } = useQuery(adminBlacklistQuery());
  const phoneBlacklisted = !offline && (blacklist?.some(entry => entry.phone === phone) ?? false);
  return (
    <>
      {canBeOffline ? (
        <div className="flex flex-col gap-1">
          <AdminSwitch
            isSelected={offline}
            onChange={next => dispatch({ type: 'offline', offline: next })}
            className="self-start"
          >
            {m.admin_offline_client()}
          </AdminSwitch>
          {offline ? (
            <p className="text-sm text-grey-cool">{m.admin_offline_client_hint()}</p>
          ) : null}
        </div>
      ) : null}
      {/* Hidden, not unmounted: creating the phone field builds its whole
          country list, which held the switch's animation up by 50–300 ms.
          Typed details also survive a switch flicked by mistake. */}
      <div hidden={offline} className="flex flex-col gap-4">
        <ContactInputs name={name} phone={phone} dispatch={dispatch} />
      </div>
      {phoneBlacklisted ? (
        <p role="status" className="text-sm text-danger-soft-foreground">
          {m.admin_blacklisted_warning()}
        </p>
      ) : null}
    </>
  );
}

/**
 * One modal for both jobs: `booking` present means edit, absent means create.
 * The two differ only in what submit calls and in which slots count as free —
 * everything else (window rules, spot picker, card stepper) is the same form.
 */
export function AdminBookingModal({
  isOpen,
  onOpenChange,
  prefill,
  booking
}: {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  prefill?: NewBookingPrefill;
  booking?: BookingDto;
}) {
  const queryClient = useQueryClient();
  // Remounted by the caller on a prefill/booking change (keyed), so the initial
  // state never needs syncing back from props.
  const { hours: venueHours } = useVenueConfig();
  // What the form opened with. An edit is told apart from it, not from the
  // booking as the list has it by now: the list refetches under an open
  // dialog, and a guest's extension arriving that way read as staff having
  // shortened the booking back.
  const [opened] = useState(() => initialForm({ prefill, booking, hours: venueHours }));
  const [form, dispatch] = useReducer(formReducer, opened);
  const { date, startMinute, duration, tableId, offline, name, phone, sportCards, game } = form;

  const { data: availability } = useQuery({ ...availabilityQuery(date), enabled: isOpen });

  // Bounded by closing time rather than a fixed list: a 15:00 start on a day
  // that runs to 23:00 can legitimately be booked for eight hours, and the API
  // accepts exactly that. Picking a new start can leave the stored duration
  // over the limit, so the clamped value — not `duration` — drives the form.
  const maxDuration =
    startMinute === null
      ? MAX_BOOKING_MINUTES
      : Math.min(maxDurationAt(date, startMinute, venueHours), MAX_BOOKING_MINUTES);
  const effectiveDuration = Math.min(duration, Math.max(maxDuration, MIN_BOOKING_MINUTES));
  const lengths: number[] = [];
  for (let n = MIN_BOOKING_MINUTES; n <= maxDuration; n += SLOT_MINUTES) lengths.push(n);

  const create = useMutation({
    mutationFn: () => {
      // Left out for an offline client, which the API takes as "nobody to reach"
      const contact = offline ? {} : { customerName: name.trim(), customerPhone: phone.trim() };
      if (!booking) {
        return adminApi.createBooking({
          tableId: tableId!,
          date,
          startMinute: startMinute!,
          durationMinutes: effectiveDuration,
          ...contact,
          sportCardCount: sportCards,
          // Left out on a dartboard, which the API refuses a game for
          ...(game === null ? {} : { game })
        });
      }
      // An edit sends only what staff changed. The API judges a booking
      // against today's hours and closures whenever its date, start or length
      // is in the request — so with all three sent every time, correcting a
      // name was refused on a booking that no longer fitted, silently
      // shortened one to the length this form had clamped it to, and undid
      // an extension made while the dialog was open.
      const was = opened;
      const moved =
        date !== was.date || startMinute !== was.startMinute || duration !== was.duration;
      const patch: AdminBookingPatch = {
        ...(tableId !== null && tableId !== was.tableId ? { tableId } : {}),
        ...(moved && startMinute !== null
          ? { date, startMinute, durationMinutes: effectiveDuration }
          : {}),
        ...(!offline && (name.trim() !== was.name || phone.trim() !== was.phone) ? contact : {}),
        ...(sportCards !== was.sportCards ? { sportCardCount: sportCards } : {}),
        ...(game !== null && game !== was.game ? { game } : {})
      };
      // Saved with nothing changed: there is nothing to ask the API for
      if (Object.keys(patch).length === 0) return Promise.resolve(booking);
      return adminApi.updateBooking(booking.id, patch);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin'] });
      queryClient.invalidateQueries({ queryKey: availabilityQuery(date).queryKey });
      // An edit can move a booking off its old day, leaving that grid stale
      if (booking) {
        queryClient.invalidateQueries({
          queryKey: availabilityQuery(bookingClubDate(booking, venueHours)).queryKey
        });
      }
      onOpenChange(false);
      dispatch({ type: 'created' });
    }
  });

  const starts = slotStartsForDate(date, venueHours);
  // No spot can be judged free until a start is picked
  const slotWindow: SlotWindow | null =
    startMinute === null ? null : { date, startMinute, duration: effectiveDuration };

  // The first thing still missing, said next to the disabled button rather
  // than leaving staff to work out why it does nothing
  const missing = firstMissing(form);
  const canSubmit = missing === null;

  return (
    <Modal.Backdrop isOpen={isOpen} onOpenChange={onOpenChange}>
      <Modal.Container scroll="inside">
        {/* Hung from the top below the two-column width. Pinned to the bottom
            (phones) or centred, the dialog moved its top edge whenever the
            form changed height, and the offline switch slid 58 px away under
            the finger that had just tapped it. */}
        <Modal.Dialog className="max-lg:mt-0 sm:max-w-lg lg:max-w-4xl">
          <Modal.CloseTrigger />
          <Modal.Header>
            <Modal.Heading>
              {booking ? m.admin_edit_booking() : m.admin_new_booking()}
            </Modal.Heading>
          </Modal.Header>
          <Modal.Body>
            {/* Two columns on a wide screen: when and where on the left, who on
                  the right, so the phone field no longer sits below the fold */}
            <div className="grid gap-x-8 gap-y-4 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
              <div className="flex flex-col gap-4">
                <AdminDatePicker
                  value={date}
                  onChange={next =>
                    dispatch({
                      type: 'date',
                      date: next ?? clubMoment(venueHours).date
                    })
                  }
                />

                <div>
                  <p className="mb-2 text-sm text-grey-cool">{m.admin_start_time()}</p>
                  <div className="flex flex-wrap gap-1.5">
                    {starts.map(start => (
                      <button
                        key={start}
                        type="button"
                        aria-pressed={startMinute === start}
                        onClick={() => dispatch({ type: 'startMinute', startMinute: start })}
                        className={chip(startMinute === start)}
                      >
                        {formatClock(start)}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <p className="mb-2 text-sm text-grey-cool">{m.time_duration()}</p>
                  <div className="flex flex-wrap gap-1.5">
                    {lengths.map(n => (
                      <button
                        key={n}
                        type="button"
                        aria-pressed={effectiveDuration === n}
                        onClick={() => dispatch({ type: 'duration', duration: n })}
                        className={chip(effectiveDuration === n)}
                      >
                        {formatDuration(n)}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <p className="mb-2 text-sm text-grey-cool">{m.admin_pick_table()}</p>
                  <SpotPicker
                    tables={availability?.tables}
                    slotWindow={slotWindow}
                    booking={booking}
                    venueHours={venueHours}
                    tableId={tableId}
                    onPick={next => dispatch({ type: 'tableId', tableId: next })}
                  />
                </div>

                {/* Only where the room actually offers a choice — hall 2's 12ft
                    cloth and the dartboards have nothing to pick between. */}
                {tableId !== null && gamesFor(tableId).length > 1 ? (
                  <div>
                    <p className="mb-2 text-sm text-grey-cool">{m.game_label()}</p>
                    <div className="flex flex-wrap gap-1.5">
                      {gamesFor(tableId).map(option => (
                        <button
                          key={option}
                          type="button"
                          aria-pressed={game === option}
                          onClick={() => dispatch({ type: 'game', game: option })}
                          className={chip(game === option, false)}
                        >
                          {gameName(option)}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>

              <div className="flex flex-col gap-4">
                <ClientFields
                  offline={offline}
                  // Offering "offline" on a booking that has a name and number
                  // would mean wiping them; the switch is for new walk-ins and
                  // for an offline client whose details turn up later
                  canBeOffline={booking === undefined || booking.customerPhone === null}
                  name={name}
                  phone={phone}
                  dispatch={dispatch}
                />

                <CardCounter
                  value={sportCards}
                  onChange={next => dispatch({ type: 'sportCards', sportCards: next })}
                />

                {create.error ? (
                  <p className="text-sm text-danger-soft-foreground">
                    {submitErrorMessage(create.error)}
                  </p>
                ) : null}
              </div>
            </div>
          </Modal.Body>
          <Modal.Footer className="flex-col items-stretch gap-2">
            {missing ? (
              <p role="status" className="text-center text-sm text-grey-cool">
                {missing}
              </p>
            ) : null}
            <Button
              className="w-full font-bold"
              isDisabled={!canSubmit}
              isPending={create.isPending}
              onPress={() => create.mutate()}
            >
              {booking ? m.btn_save() : m.admin_create_btn()}
            </Button>
          </Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
