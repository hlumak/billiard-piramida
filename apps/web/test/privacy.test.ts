import { expect, test } from 'vitest';
import { POLICY_DATE, privacyPolicy, type PolicyBlock } from '../src/content/privacy';
import { BUSINESS } from '../src/lib/venue';

const LOCALES = ['pl', 'uk', 'en'] as const;

/** A policy as its outline: what kind of block sits where, and how big. */
const outline = (blocks: PolicyBlock[]) =>
  blocks.map(block => {
    if (block.kind === 'list') return `list×${block.items.length}`;
    if (block.kind === 'cards')
      return `cards×${block.cards.map(card => card.facts.length).join('+')}`;
    return block.kind;
  });

const everyWord = (locale: (typeof LOCALES)[number]) => JSON.stringify(privacyPolicy(locale));

test('the three languages say the same policy, block for block', () => {
  const polish = privacyPolicy('pl').sections.map(section => outline(section.blocks));
  expect(polish).toHaveLength(9);
  for (const locale of ['uk', 'en'] as const) {
    expect(privacyPolicy(locale).sections.map(section => outline(section.blocks))).toEqual(polish);
  }
});

test('Polish is the binding text and the translations say so', () => {
  expect(privacyPolicy('pl').note).toBeNull();
  expect(privacyPolicy('uk').note).not.toBeNull();
  expect(privacyPolicy('en').note).not.toBeNull();
});

test('each language names the controller and offers the contact for data requests', () => {
  for (const locale of LOCALES) {
    const words = everyWord(locale);
    expect(words).toContain(BUSINESS.legalName);
    expect(words).toContain(`NIP ${BUSINESS.nip}`);
    expect(words).toContain(BUSINESS.address);
    expect(privacyPolicy(locale).sections[0]!.blocks.some(block => block.kind === 'contact')).toBe(
      true
    );
  }
});

test('each language lists what the site really keeps in the browser', () => {
  // The names the code uses: cookies.ts, locale-choice.ts, recent-bookings.ts
  for (const locale of LOCALES) {
    const words = everyWord(locale);
    for (const name of ['token', 'piramida.auth', 'piramida.lang', 'piramida.bookings']) {
      expect(words, `${locale}: ${name}`).toContain(name);
    }
    for (const recipient of ['Hetzner Online GmbH', 'Cloudflare, Inc.', 'Google Ireland Ltd.']) {
      expect(words, `${locale}: ${recipient}`).toContain(recipient);
    }
  }
});

test('the version date is a real calendar day', () => {
  expect(POLICY_DATE).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(new Date(`${POLICY_DATE}T00:00:00Z`).toISOString().slice(0, 10)).toBe(POLICY_DATE);
});
