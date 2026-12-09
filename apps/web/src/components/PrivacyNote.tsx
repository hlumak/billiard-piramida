import { Link } from '@tanstack/react-router';
import { m } from '../paraglide/messages.js';

/**
 * One line under a form that takes a name and a phone number: where to read
 * what happens to them. Opens in a new tab, so a half-filled form is not lost.
 */
export function PrivacyNote({ className = '' }: { className?: string }) {
  return (
    <p className={`text-[13px] leading-normal text-grey-cool ${className}`}>
      {m.privacy_note()}{' '}
      <Link
        to="/privacy"
        target="_blank"
        className="text-cream-soft underline decoration-grey-cool underline-offset-4 transition-colors hover:text-golden hover:decoration-golden"
      >
        {m.privacy_title()}
      </Link>
    </p>
  );
}
