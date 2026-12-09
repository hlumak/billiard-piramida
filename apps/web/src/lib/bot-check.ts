import { useState } from 'react';
import { getLocale } from '../paraglide/runtime.js';

/**
 * Cloudflare Turnstile in front of the forms anyone can send without an
 * account. Most guests never see it: the widget only shows itself when
 * Cloudflare wants an interaction. The token it produces rides to our API in
 * a header, and only the API talks to Cloudflare about it.
 *
 * Without a site key (local dev, or a build that has none) there is no
 * widget and no token, and the API — which decides — lets the form through
 * only if it has no secret either.
 */
const SITE_KEY: string = import.meta.env.VITE_TURNSTILE_SITE_KEY ?? '';
const SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

/** The header the API reads the token from (TURNSTILE_HEADER there). */
export const BOT_CHECK_HEADER = 'x-turnstile-token';

/** One per form; the API refuses a token solved for a different one. */
export type BotCheckAction = 'booking' | 'register' | 'tournament';

/** A guest waits this long for the widget at most; then the API has the last word. */
const TOKEN_WAIT_MS = 15_000;

interface TurnstileApi {
  render(element: HTMLElement, options: Record<string, unknown>): string;
  reset(widgetId: string): void;
  remove(widgetId: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

/** Turnstile's 'normal' and 'flexible' widgets are at least this wide. */
const FULL_WIDGET_MIN_WIDTH = 300;

/**
 * 'flexible' fills the form, but never goes under 300px: on a 320px phone
 * the tournament sign-up's widget stuck out of its card and the page
 * scrolled sideways. Narrower than that, the 150px 'compact' widget. The
 * widget's own box is hidden while empty, so the form around it is measured.
 */
function widgetSize(element: HTMLElement): 'flexible' | 'compact' {
  const container = element.parentElement;
  if (!container) return 'flexible';
  const style = getComputedStyle(container);
  const inner =
    container.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  return inner < FULL_WIDGET_MIN_WIDTH ? 'compact' : 'flexible';
}

let script: Promise<TurnstileApi> | null = null;

/** Loaded once, on the first form that needs it, not on every page. */
function loadTurnstile(): Promise<TurnstileApi> {
  script ??= new Promise((resolve, reject) => {
    const element = document.createElement('script');
    element.src = SCRIPT_URL;
    element.async = true;
    element.onload = () =>
      window.turnstile ? resolve(window.turnstile) : reject(new Error('turnstile missing'));
    element.onerror = () => {
      // Blocked or offline: let a later form try again
      script = null;
      element.remove();
      reject(new Error('turnstile failed to load'));
    };
    document.head.append(element);
  });
  return script;
}

/** Headers for the request a form sends; none without a token. */
export function botCheckHeaders(token: string | undefined): Record<string, string> | undefined {
  return token === undefined ? undefined : { [BOT_CHECK_HEADER]: token };
}

class BotCheckController {
  private api: TurnstileApi | null = null;
  private widgetId: string | null = null;
  private current: string | null = null;
  /** The widget gave up (error, blocked script): stop waiting for it */
  private failed = false;
  private readonly waiters = new Set<(token: string | undefined) => void>();
  /** Where the widget goes, while a form shows it */
  private element: HTMLElement | null = null;
  /** start() was called: the widget is drawn whenever there is an element */
  private started = false;
  private undraw: (() => void) | null = null;
  /** The script did not arrive, so there is no widget to reset: draw it anew */
  private unloaded = false;

  private readonly action: BotCheckAction;

  constructor(action: BotCheckAction) {
    this.action = action;
  }

  /**
   * Gives the widget its place; the returned cleanup takes it away. The
   * widget itself waits for start().
   */
  mount(element: HTMLElement): () => void {
    if (SITE_KEY === '') return () => undefined;
    this.element = element;
    if (this.started) this.draw(element);
    return () => {
      this.element = null;
      this.undraw?.();
      this.undraw = null;
    };
  }

  /**
   * Loads Turnstile (about 2 MB from Cloudflare, once per page) and lets it
   * solve. A form calls this when the guest starts on it, so pages that only
   * show the form don't pay for it; token() calls it too, as a fallback.
   */
  start(): void {
    if (SITE_KEY === '' || this.started) return;
    this.started = true;
    if (this.element) this.draw(this.element);
  }

  private draw(element: HTMLElement): void {
    let cancelled = false;
    loadTurnstile()
      .then(api => {
        if (cancelled) return;
        this.api = api;
        this.widgetId = api.render(element, {
          sitekey: SITE_KEY,
          action: this.action,
          theme: 'dark',
          language: getLocale(),
          appearance: 'interaction-only',
          size: widgetSize(element),
          'refresh-expired': 'auto',
          callback: (token: string) => this.settle(token),
          'expired-callback': () => {
            this.current = null;
          },
          'error-callback': () => {
            this.failed = true;
            this.flush(undefined);
          }
        });
      })
      .catch(() => {
        if (cancelled) return;
        this.unloaded = true;
        this.failed = true;
        this.flush(undefined);
      });
    this.undraw = () => {
      cancelled = true;
      if (this.api && this.widgetId !== null) this.api.remove(this.widgetId);
      this.widgetId = null;
      this.current = null;
    };
  }

  /**
   * The token to send, waiting for the widget if it is still working. Resolves
   * undefined when there is no widget or it failed: the API then answers
   * `bot_check_failed`, which the form explains.
   */
  token(): Promise<string | undefined> {
    if (SITE_KEY === '' || this.failed) return Promise.resolve(undefined);
    if (this.current !== null) return Promise.resolve(this.current);
    // Sent before the guest touched the form (autofill + Enter): solve now
    this.start();
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.waiters.delete(done);
        resolve(undefined);
      }, TOKEN_WAIT_MS);
      const done = (token: string | undefined) => {
        clearTimeout(timer);
        resolve(token);
      };
      this.waiters.add(done);
    });
  }

  /** Tokens are single-use: after every attempt, solve for a fresh one. */
  reset(): void {
    this.current = null;
    this.failed = false;
    if (this.api && this.widgetId !== null) {
      this.api.reset(this.widgetId);
    } else if (this.unloaded && this.element) {
      // One dropped request for the script used to leave the form refusing
      // every attempt until the page was reloaded
      this.unloaded = false;
      this.draw(this.element);
    }
  }

  private settle(token: string): void {
    this.current = token;
    this.failed = false;
    this.flush(token);
  }

  private flush(token: string | undefined): void {
    for (const waiter of this.waiters) waiter(token);
    this.waiters.clear();
  }
}

export type BotCheck = Pick<BotCheckController, 'mount' | 'start' | 'token' | 'reset'>;

/** A form's bot check; render its widget with <BotCheckWidget check={…} />. */
export function useBotCheck(action: BotCheckAction): BotCheck {
  const [check] = useState(() => new BotCheckController(action));
  return check;
}
