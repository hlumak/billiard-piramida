import { Link } from '@tanstack/react-router';
import { BrandLogo } from '../BrandLogo';
import { LocaleSwitcher } from '../LocaleSwitcher';
import { wallHour, weekdayName, warsawToday } from '../../lib/format';
import { VENUE, VENUE_ADDRESS, VENUE_PHONE_HREF } from '../../lib/venue';
import { groupWeeklyHours, useVenueConfig } from '../../lib/venue-config';
import { m } from '../../paraglide/messages.js';
import { FOOTER_CLUB_LINKS, FOOTER_PLAYER_LINKS } from './nav';

/** "пн–чт 16–21 · пт 16–23 · сб–нд 15–23" from the live opening hours. */
function useHoursLine(): string {
  const { hours } = useVenueConfig();
  return groupWeeklyHours(hours)
    .map(group => {
      const first = group.weekdays[0] ?? 0;
      const last = group.weekdays.at(-1) ?? first;
      const days =
        first === last
          ? weekdayName(first, 'short')
          : `${weekdayName(first, 'short')}–${weekdayName(last, 'short')}`;
      return group.closed
        ? `${days} ${m.hours_closed()}`
        : `${days} ${group.hours.open}–${wallHour(group.hours.close)}`;
    })
    .join(' · ');
}

const CREDIT_EMAIL = 'vglumakov@gmail.com';
const CREDIT_LINKEDIN = 'https://www.linkedin.com/in/hlumak/';

function FooterCredit() {
  return (
    <p className="text-[13px] text-grey-cool">
      {m.footer_credit_made()}{' '}
      <a
        href={CREDIT_LINKEDIN}
        target="_blank"
        rel="noopener noreferrer"
        className="text-cream-soft underline decoration-grey-cool underline-offset-4 transition-colors hover:text-golden hover:decoration-golden"
      >
        Vladyslav Hlumakov
      </a>
      .
      <br />
      {m.footer_credit_bugs()}{' '}
      <a
        href={`mailto:${CREDIT_EMAIL}`}
        className="whitespace-nowrap text-cream-soft underline decoration-grey-cool underline-offset-4 transition-colors hover:text-golden hover:decoration-golden"
      >
        {CREDIT_EMAIL}
      </a>
    </p>
  );
}

function PrivacyLink() {
  return (
    <Link to="/privacy" className="transition-colors hover:text-golden">
      {m.privacy_title()}
    </Link>
  );
}

function FooterColumn({
  title,
  links
}: {
  title: string;
  links: readonly { to: string; label: () => string }[];
}) {
  return (
    <nav aria-label={title}>
      <p className="mb-4 text-sm font-bold text-golden-light">{title}</p>
      <ul className="flex flex-col gap-3 text-[15px]">
        {links.map(link => (
          <li key={link.to}>
            <Link to={link.to} className="text-creme transition-colors hover:text-golden">
              {link.label()}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/**
 * `full` closes the home page: the club in a line, every section, the contacts
 * and the languages, on the deepest green. Every other page ends on the
 * `compact` strip. The footer grows to fill whatever height the page leaves, so
 * a short page never shows a band of the page colour under it.
 */
export function SiteFooter({ variant = 'compact' }: { variant?: 'full' | 'compact' }) {
  const year = warsawToday().slice(0, 4);

  if (variant === 'compact') {
    return (
      <footer className="mt-24 flex-1 border-t border-line">
        <div className="mx-auto flex w-full max-w-[1240px] flex-wrap items-center justify-between gap-4 px-5 pt-6 pb-28 text-[13px] text-grey-cool md:px-10">
          <div className="flex flex-col gap-1.5">
            <span>
              © {year} Piramida · {VENUE.street}, {VENUE.city} ·{' '}
              <a
                href={VENUE_PHONE_HREF}
                className="whitespace-nowrap transition-colors hover:text-golden"
              >
                {VENUE.phone}
              </a>{' '}
              · <PrivacyLink />
            </span>
            <FooterCredit />
          </div>
          <LocaleSwitcher />
        </div>
      </footer>
    );
  }
  return <FullFooter year={year} />;
}

function FullFooter({ year }: { year: string }) {
  const hoursLine = useHoursLine();
  return (
    <footer className="mt-24 flex-1 bg-club-green-deepest md:mt-30">
      <div className="mx-auto grid w-full max-w-[1240px] gap-10 px-5 pt-14 md:px-10 lg:grid-cols-[4fr_2fr_2fr_4fr]">
        <div>
          <BrandLogo className="h-14 w-auto md:h-16" />
          <p className="mt-4 max-w-75 text-sm leading-relaxed text-grey-cool">
            {m.footer_tagline()}
          </p>
        </div>
        <div className="grid grid-cols-2 gap-6 lg:contents">
          <FooterColumn title={m.footer_players()} links={FOOTER_PLAYER_LINKS} />
          <FooterColumn title={m.footer_club()} links={FOOTER_CLUB_LINKS} />
        </div>
        <div className="flex flex-col gap-2.5 text-[15px] text-cream-soft">
          <p className="mb-1.5 text-sm font-bold text-golden-light">{m.nav_contacts()}</p>
          <span>{VENUE_ADDRESS}</span>
          <a
            href={VENUE_PHONE_HREF}
            className="text-cream-soft transition-colors hover:text-golden"
          >
            {VENUE.phone}
          </a>
          <span className="first-letter:uppercase">{hoursLine}</span>
        </div>
      </div>
      {/* The bottom padding keeps the language switcher clear of the fixed
          back-to-top button (24–32 px up, 52–56 px tall) at the end of a page */}
      <div className="mx-auto mt-12 flex w-full max-w-[1240px] flex-wrap items-center justify-between gap-4 border-t border-line px-5 pt-6 pb-28 md:px-10">
        <div className="flex flex-col gap-1.5">
          <span className="text-[13px] text-grey-cool">
            © {year} Piramida · <PrivacyLink />
          </span>
          <FooterCredit />
        </div>
        <LocaleSwitcher />
      </div>
    </footer>
  );
}
