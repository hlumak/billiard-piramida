import type { Locale } from '@repo/shared';

/** Single source for real-world venue facts (contacts page, SEO, JSON-LD). */
export const VENUE = {
  name: 'Piramida',
  /** The club is upstairs — guests who do not know that walk past the door. */
  street: 'ul. Tatrzańska 42/44, 1 piętro',
  postalCode: '93-219',
  city: 'Łódź',
  country: 'PL',
  phone: '+48 602 56 56 55'
} as const;

export const VENUE_ADDRESS = `${VENUE.street}, ${VENUE.postalCode} ${VENUE.city}`;

/**
 * Who runs the club, as the business is registered: the controller named in
 * the privacy policy. Its address is the registered one, which is not word
 * for word the venue's above.
 */
export const BUSINESS = {
  legalName: 'O.H Oleksandr Hlumakov',
  nip: '7252141028',
  address: 'ul. Tatrzańska 42/44, paw. 48, 90-001 Łódź',
  /** Where requests about personal data go */
  email: 'hlumakovolek@gmail.com',
  phone: '+48 889 039 807',
  /** The person behind those contacts, in the case each language's sentence needs */
  contactPerson: {
    pl: 'Oleksandrem Hlumakovem',
    uk: 'Олександра Глумакова',
    en: 'Oleksandr Hlumakov'
  }
} as const;

/** The phone as a tel: link — the spaces are for reading, not for dialling. */
export const VENUE_PHONE_HREF = `tel:${VENUE.phone.replaceAll(' ', '')}`;

/**
 * Google's embed for the club's own Maps listing. The place id inside the `pb`
 * blob is "Klub Bilardowy Piramida" itself, which is the whole reason this
 * replaced a coordinate pin: the club is not a POI in OpenStreetMap, and
 * geocoding the street address lands on a neighbouring building.
 *
 * The blob is Google's own share payload, kept verbatim except for the two
 * language/region fields, which follow the site locale — every locale was
 * checked to return a shell carrying this same place id.
 *
 * Unlike the OSM embed this replaced, Google's talks to Google once it loads,
 * so VenueMap loads it only when the visitor asks for it.
 */
const MAP_EMBED_PB =
  '!1m18!1m12!1m3!1d4940.42048659591!2d19.491529976840894!3d51.74747897186878' +
  '!2m3!1f0!2f0!3f0!3m2!1i1024!2i768!4f13.1' +
  '!3m3!1m2!1s0x471a35059efecc95%3A0x4175fac4554ad079!2sKlub%20Bilardowy%20Piramida!5e0';

export function venueMapEmbedUrl(locale: Locale): string {
  // Region stays pl — the venue's country, not the reader's
  const localeFields = `!1s${locale}!2spl`;
  return `https://www.google.com/maps/embed?pb=${MAP_EMBED_PB}!3m2${localeFields}!5m2${localeFields}`;
}

/**
 * Directions to the listing by name plus address rather than to a point: the
 * club is on the first floor, and Google routes to its own pin better than to
 * a coordinate we would have to keep in sync by hand.
 */
export const VENUE_DIRECTIONS_URL = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(
  `Klub Bilardowy Piramida, ${VENUE_ADDRESS}`
)}`;

/**
 * The club's Google rating, as its Maps listing shows it. Set by hand — there
 * is no API key on this site to fetch it live — so bump both numbers when the
 * listing moves. The link opens the listing (its CID is the second half of the
 * place id in MAP_EMBED_PB), where the reviews are.
 */
export const GOOGLE_RATING = { score: 4.8, count: 196 } as const;
export const GOOGLE_LISTING_URL = 'https://maps.google.com/?cid=4716951905891963001';
