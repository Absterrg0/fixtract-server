import ContentTranslation from '../models/contentTranslation';
import { CATEGORY_NAMES, SERVICE_NAMES } from '../i18n/catalogNames';
import type { ContentLocale } from './contentTranslation/texts';

/**
 * Search in the visitor's language.
 *
 * Services and categories are stored in English and projects in the language
 * the professional wrote them in, while the visitor sees translations. A search
 * therefore also looks for stored values whose translation contains the words
 * the visitor typed.
 */
export interface LocalizedMatches {
  /** Stored service and category names whose translated name matches. */
  names: string[];
  /** Stored project texts whose translation matches. */
  texts: string[];
  /** Stored name -> name in the visitor's language. */
  nameOf: (stored: string) => string;
}

/** Longest list of stored texts one search looks for; a very common word stops there. */
const MAX_TEXTS = 1_000;

export const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const plain = (value: string): string => value.normalize('NFD').replace(/\p{M}/gu, '').replace(/[’‘]/g, "'").toLowerCase();

const ACCENTS: Record<string, string> = {
  a: 'aàáâãäå', c: 'cç', e: 'eèéêë', i: 'iìíîï', n: 'nñ', o: 'oòóôõö', u: 'uùúûü', y: 'yýÿ', "'": "'’‘",
};

/** Case and accent insensitive "contains": "electricite" finds "Électricité". */
export const accentInsensitiveRegex = (query: string): RegExp =>
  new RegExp(
    Array.from(plain(query.trim()), (letter) => (ACCENTS[letter] ? `[${ACCENTS[letter]}]` : escapeRegExp(letter))).join(''),
    'i'
  );

const NO_MATCHES = { names: [], texts: [] };

export async function findLocalizedMatches(
  query: string,
  locale: ContentLocale | null | undefined,
  options: { texts?: boolean } = {}
): Promise<LocalizedMatches> {
  const catalogue = [...SERVICE_NAMES, ...CATEGORY_NAMES];
  const byStored = new Map(catalogue.map((name) => [name.en.toLowerCase(), locale ? name[locale] : name.en]));
  const nameOf = (stored: string) => byStored.get(stored.trim().toLowerCase()) ?? stored;
  const needle = plain(query.trim());
  if (!locale || needle.length < 2) return { ...NO_MATCHES, nameOf };

  const names = catalogue
    .filter((name) => [name[locale], ...(name.also?.[locale] ?? [])].some((word) => plain(word).includes(needle)))
    .map((name) => name.en);
  if (options.texts === false) return { names, texts: [], nameOf };

  try {
    const rows = await ContentTranslation.find({
      [`translations.${locale}`]: accentInsensitiveRegex(query),
      from: { $ne: locale },
    })
      .select('text')
      .limit(MAX_TEXTS)
      .lean();
    return { names, texts: rows.map((row) => row.text), nameOf };
  } catch (error) {
    // The search still works on the stored text without the translations.
    console.error('[localizedSearch] translation lookup failed:', error);
    return { names, texts: [], nameOf };
  }
}

/** Extra `$or` alternatives for the given fields; empty when nothing matches. */
export const localizedAlternatives = (
  matches: Pick<LocalizedMatches, 'names' | 'texts'>,
  fields: { names?: string[]; texts?: string[] }
): Array<Record<string, unknown>> => [
  ...(matches.names.length > 0 ? (fields.names || []).map((field) => ({ [field]: { $in: matches.names } })) : []),
  ...(matches.texts.length > 0 ? (fields.texts || []).map((field) => ({ [field]: { $in: matches.texts } })) : []),
];

/** Towns with a different name in Dutch, French or English. */
const CITY_NAMES: readonly string[][] = [
  ['Brussel', 'Bruxelles', 'Brussels'], ['Antwerpen', 'Anvers', 'Antwerp'], ['Gent', 'Gand', 'Ghent'],
  ['Brugge', 'Bruges'], ['Luik', 'Liège'], ['Leuven', 'Louvain'], ['Mechelen', 'Malines'], ['Namen', 'Namur'],
  ['Bergen', 'Mons'], ['Kortrijk', 'Courtrai'], ['Oostende', 'Ostende', 'Ostend'], ['Doornik', 'Tournai'],
  ['Aalst', 'Alost'], ['Ieper', 'Ypres'], ['Waver', 'Wavre'], ['Nijvel', 'Nivelles'], ['Aarlen', 'Arlon'],
  ['Den Haag', 'La Haye', 'The Hague'], ['Rijsel', 'Lille'], ['Parijs', 'Paris'],
];

let countryNames: Array<{ code: string; names: string[] }> | null = null;
const allCountries = () => {
  if (countryNames) return countryNames;
  const letters = Array.from({ length: 26 }, (_, index) => String.fromCharCode(65 + index));
  const inLanguage = ['en', 'nl', 'fr'].map((language) => new Intl.DisplayNames([language], { type: 'region', fallback: 'none' }));
  countryNames = letters.flatMap((first) => letters.map((second) => first + second)).flatMap((code) => {
    const names = inLanguage.map((language) => language.of(code)).filter((name): name is string => Boolean(name));
    return names.length > 0 ? [{ code, names }] : [];
  });
  return countryNames;
};

/** The typed place in the other languages: "Bruxelles" also gives "Brussel", "Belgique" also "België". */
export const placeNames = (place: string): { names: string[]; countryCodes: string[] } => {
  const typed = plain(place.trim());
  if (typed.length < 3) return { names: [], countryCodes: [] };
  const is = (name: string) => plain(name) === typed;
  const cities = CITY_NAMES.filter((names) => names.some(is)).flat();
  const countries = allCountries().filter((country) => country.names.some(is));
  return {
    names: Array.from(new Set([...cities, ...countries.flatMap((country) => country.names)])).filter((name) => !is(name)),
    countryCodes: countries.map((country) => country.code),
  };
};

/** `$or` alternatives that find a typed place in the given fields, in any of the languages. */
export const placeAlternatives = (place: string, fields: string[], countryField: string): Array<Record<string, unknown>> => {
  const { names, countryCodes } = placeNames(place);
  return [
    ...[place, ...names].flatMap((name) => [...fields, countryField].map((field) => ({ [field]: accentInsensitiveRegex(name) }))),
    ...(countryCodes.length > 0 ? [{ [countryField]: new RegExp(`^(${countryCodes.join('|')})$`, 'i') }] : []),
  ];
};
