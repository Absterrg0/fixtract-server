import ContentTranslation from '../models/contentTranslation';
import { CATEGORY_NAMES, SERVICE_NAMES } from '../i18n/catalogNames';
import { escapeRegExp } from './escapeRegExp';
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

/** Lower case without accents, to compare two texts. */
export const plain = (value: string): string =>
  value.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/[’‘łøđıœæßðþ]/g, (letter) => UNDIVIDED[letter]);

/** Characters that are written like another one, but that Unicode does not split into letter and accent. */
const UNDIVIDED: Record<string, string> = {
  '’': "'", '‘': "'", ł: 'l', ø: 'o', đ: 'd', ı: 'i', ð: 'd', œ: 'oe', æ: 'ae', ß: 'ss', þ: 'th',
};

/** Every way to write a letter: "s" also as "ş", "š" and "ś". Covers all Latin letters of Europe, Turkish and Vietnamese. */
const ACCENTS: Record<string, string> = (() => {
  const ways: Record<string, string> = { "'": "'’‘" };
  for (const [from, to] of [[0xc0, 0x24f], [0x1e00, 0x1eff]]) {
    for (let code = from; code <= to; code += 1) {
      const letter = String.fromCharCode(code);
      const base = plain(letter);
      // The searches ignore case; but not for these two capitals.
      if (letter !== letter.toLowerCase() && !'İẞ'.includes(letter)) continue;
      if (/^[a-z]$/.test(base)) ways[base] = (ways[base] ?? base) + letter;
      // One letter for two: "œ" for "oe".
      else if (/^[a-z]{2}$/.test(base)) ways[base] = (ways[base] ?? '') + letter;
    }
  }
  return ways;
})();

/** Longer than any name or title. A pattern of every way to write a longer text would pass the limit of the database. */
const MAX_ACCENT_LENGTH = 150;

const accentPattern = (text: string): string => {
  const typed = plain(text.trim());
  if (typed.length > MAX_ACCENT_LENGTH) return escapeRegExp(text.trim());
  const ways = (letter: string) => {
    if (letter === ' ') return '[-\\s]+';
    return ACCENTS[letter] ? `[${ACCENTS[letter]}][\u0300-\u036f]*` : escapeRegExp(letter);
  };
  // "oeuvre" also finds "œuvre", and "strasse" finds "Straße".
  return typed.replace(/[-\s]+/g, ' ').split(/(oe|ae|ss|th)/).map((part) => {
    const apart = Array.from(part, ways).join('');
    return part.length === 2 && ACCENTS[part] ? `(?:${apart}|[${ACCENTS[part]}][\u0300-\u036f]*)` : apart;
  }).join('');
};

/** Case and accent insensitive "contains", where a hyphen equals a space: "sint niklaas" finds "Sint-Niklaas". */
export const accentInsensitiveRegex = (query: string): RegExp => new RegExp(accentPattern(query), 'i');

/** The same for a whole word: "Mons" finds "7000 Mons", not "Simonsstraat". */
export const wholeWordRegex = (word: string): RegExp =>
  new RegExp(`(^|[^a-zà-ɏḁ-ỿ])${accentPattern(word)}($|[^a-zà-ɏḁ-ỿ])`, 'i');

const NO_MATCHES = { names: [], texts: [] };

export async function findLocalizedMatches(
  query: string,
  locale: ContentLocale | null | undefined,
  options: { texts?: boolean } = {}
): Promise<LocalizedMatches> {
  const catalogue = [...SERVICE_NAMES, ...CATEGORY_NAMES];
  const byStored = new Map(catalogue.map((name) => [name.en.toLowerCase(), locale ? name[locale] : name.en]));
  const nameOf = (stored: string) => byStored.get(stored.trim().toLowerCase()) ?? stored;
  const needle = sameName(query);
  if (!locale || needle.length < 2) return { ...NO_MATCHES, nameOf };

  const names = catalogue
    .filter((name) => [name[locale], ...(name.also?.[locale] ?? [])].some((word) => nameContains(word, needle)))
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
  // Translated texts are stored without the spaces and line breaks around them.
  ...(matches.texts.length > 0
    ? (fields.texts || []).map((field) => ({ $expr: { $in: [{ $trim: { input: `$${field}` } }, { $literal: matches.texts }] } }))
    : []),
];

/** Towns with a different name in Dutch, French or English: Belgian ones, and larger ones nearby. */
const CITY_NAMES: readonly string[][] = [
  ['Brussel', 'Bruxelles', 'Brussels'], ['Antwerpen', 'Anvers', 'Antwerp'], ['Gent', 'Gand', 'Ghent'],
  ['Brugge', 'Bruges'], ['Luik', 'Liège'], ['Leuven', 'Louvain'], ['Mechelen', 'Malines'], ['Namen', 'Namur'],
  ['Bergen', 'Mons'], ['Kortrijk', 'Courtrai'], ['Oostende', 'Ostende', 'Ostend'], ['Doornik', 'Tournai'],
  ['Aalst', 'Alost'], ['Ieper', 'Ypres'], ['Waver', 'Wavre'], ['Nijvel', 'Nivelles'], ['Aarlen', 'Arlon'],
  // Brussels region
  ['Oudergem', 'Auderghem'], ['Sint-Agatha-Berchem', 'Berchem-Sainte-Agathe'], ['Vorst', 'Forest'], ['Elsene', 'Ixelles'],
  ['Sint-Jans-Molenbeek', 'Molenbeek-Saint-Jean'], ['Sint-Gillis', 'Saint-Gilles'], ['Sint-Joost-ten-Node', 'Saint-Josse-ten-Noode'],
  ['Schaarbeek', 'Schaerbeek'], ['Ukkel', 'Uccle'], ['Watermaal-Bosvoorde', 'Watermael-Boitsfort'], ['Laken', 'Laeken'],
  ['Sint-Lambrechts-Woluwe', 'Woluwe-Saint-Lambert'], ['Sint-Pieters-Woluwe', 'Woluwe-Saint-Pierre'],
  // Rest of Belgium
  ['Roeselare', 'Roulers'], ['Sint-Truiden', 'Saint-Trond'], ['Sint-Niklaas', 'Saint-Nicolas'], ['Temse', 'Tamise'], ['Moeskroen', 'Mouscron'], ['Dendermonde', 'Termonde'],
  ['Halle', 'Hal'], ['Vilvoorde', 'Vilvorde'], ['Tienen', 'Tirlemont'], ['Tongeren', 'Tongres'], ['Lier', 'Lierre'],
  ['Oudenaarde', 'Audenarde'], ['Geraardsbergen', 'Grammont'], ['Ronse', 'Renaix'], ['Veurne', 'Furnes'],
  ['Diksmuide', 'Dixmude'], ['Menen', 'Menin'], ['Mesen', 'Messines'], ['Nieuwpoort', 'Nieuport'], ['De Panne', 'La Panne'],
  ['Komen-Waasten', 'Comines-Warneton'], ['Zoutleeuw', 'Léau'], ['Geldenaken', 'Jodoigne'], ['Eigenbrakel', "Braine-l'Alleud"],
  ['Kasteelbrakel', 'Braine-le-Château'], ["'s-Gravenbrakel", 'Braine-le-Comte'], ['Tubeke', 'Tubize'],
  ['Terhulpen', 'La Hulpe'], ['Edingen', 'Enghien'], ['Zinnik', 'Soignies'], ['Aat', 'Ath'], ['Hoei', 'Huy'],
  ['Borgworm', 'Waremme'], ['Bitsingen', 'Bassenge'], ['Bastenaken', 'Bastogne'], ['Wezet', 'Visé'],
  ['Vloesberg', 'Flobecq'], ['Lessen', 'Lessines'], ['Elzele', 'Ellezelles'], ['Sint-Genesius-Rode', 'Rhode-Saint-Genèse'],
  // Nearby
  ['Den Haag', 'La Haye', 'The Hague'], ['Rijsel', 'Lille'], ['Parijs', 'Paris'], ['Duinkerke', 'Dunkerque', 'Dunkirk'],
  ['Keulen', 'Cologne', 'Köln'], ['Aken', 'Aix-la-Chapelle', 'Aachen'],
];

/**
 * Belgian provinces and regions with the start of their postcodes. A record
 * holds a town and a postcode, never its province. Antwerp, Liège, Namur and
 * Luxembourg alone mean the town (or the country).
 */
const BELGIAN_AREAS: ReadonlyArray<{ names: readonly string[]; postcodes: string }> = [
  { names: ['Oost-Vlaanderen', 'Flandre-Orientale', 'East Flanders'], postcodes: '9' },
  { names: ['West-Vlaanderen', 'Flandre-Occidentale', 'West Flanders'], postcodes: '8' },
  { names: ['Vlaams-Brabant', 'Brabant flamand', 'Flemish Brabant'], postcodes: '1[5-9]|3[0-4]' },
  { names: ['Waals-Brabant', 'Brabant wallon', 'Walloon Brabant'], postcodes: '1[34]' },
  { names: ['Henegouwen', 'Hainaut'], postcodes: '6[0-5]|7' },
  { names: ['Limburg', 'Limbourg'], postcodes: '3[5-9]' },
  { names: ['Provincie Antwerpen', "Province d'Anvers", 'Antwerp Province'], postcodes: '2' },
  { names: ['Provincie Luik', 'Province de Liège', 'Liège Province'], postcodes: '4' },
  { names: ['Provincie Namen', 'Province de Namur', 'Namur Province'], postcodes: '5' },
  { names: ['Provincie Luxemburg', 'Province de Luxembourg', 'Luxembourg Province'], postcodes: '6[6-9]' },
  { names: ['Brussels Hoofdstedelijk Gewest', 'Région de Bruxelles-Capitale', 'Brussels-Capital Region'], postcodes: '1[0-2]' },
  { names: ['Vlaanderen', 'Vlaams Gewest', 'Flandre', 'Région flamande', 'Flanders'], postcodes: '1[5-9]|[2389]' },
  { names: ['Wallonië', 'Waals Gewest', 'Wallonie', 'Région wallonne', 'Wallonia'], postcodes: '1[34]|[4-7]' },
];

const sameName = (name: string): string => plain(name.trim()).replace(/[-\s]+/g, ' ');

/** "zonnepanelen en batterij" also finds "Zonnepanelen & Batterij", and the other way round. */
const withAmpersand = (name: string): string => name.replace(/ (?:en|et|and)(?= |$)/g, ' &');

const nameContains = (name: string, needle: string): boolean => {
  const stored = sameName(name);
  return stored.includes(needle) || withAmpersand(stored).includes(withAmpersand(needle));
};

/** Pattern of the postcodes in a Belgian province or region, or null when the place is not one. */
const areaPostcodes = (place: string): string | null => {
  const typed = sameName(place);
  const area = BELGIAN_AREAS.find(({ names }) => names.some((name) => sameName(name) === typed));
  return area ? `(?=\\d{4}\\b)(?:${area.postcodes})\\d+` : null;
};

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
  const typed = sameName(place);
  if (typed.length < 3) return { names: [], countryCodes: [] };
  const is = (name: string) => sameName(name) === typed;
  const cities = CITY_NAMES.filter((names) => names.some(is)).flat();
  const countries = allCountries().filter((country) => country.names.some(is));
  return {
    names: Array.from(new Set([...cities, ...countries.flatMap((country) => country.names)])).filter((name) => !is(name)),
    countryCodes: countries.map((country) => country.code),
  };
};

/** Codes of the country behind a town. "Arlon, Luxembourg" may also mean the Belgian province. */
const countryCodesOf = (place: string): string[] => {
  const { countryCodes } = placeNames(place);
  return countryCodes.includes('LU') ? [...countryCodes, 'BE'] : countryCodes;
};

/** "Wetstraat 16" is a street, "1000 Brussel" a town. */
const isStreet = (part: string): boolean => /\d/.test(part.replace(/^(B-?)?\d{4}\s+/i, ''));

/**
 * Whether a full address (a project's) lies in the typed place: that very
 * address, or its town, area or country in any of the languages. Only the
 * first part that is not a street counts. The rest of "Gent, Oost-Vlaanderen,
 * België" says where that town is, not what else to find.
 */
export const addressInPlace = (place: string): ((address: string, countryCode?: string | null) => boolean) => {
  const parts = place.split(',').map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return () => false;
  const streets = parts.filter(isStreet);
  const area = parts.find((part, index) => !isStreet(part)
    && (index === 0 || placeNames(part).countryCodes.length === 0))?.replace(/^(B-?)?\d{4}\s+/i, '');
  const { names, countryCodes } = area ? placeNames(area) : { names: [], countryCodes: [] };
  const patterns = [...[place, ...streets, ...(area ? [area] : [])].map(accentInsensitiveRegex), ...names.map(wholeWordRegex)];
  const postcodes = area ? areaPostcodes(area) : null;
  const last = parts[parts.length - 1];
  // "Luxembourg, Luxembourg" is the city, not a street of that name in Belgium.
  const country = parts.length < 2 ? [] : countryCodes.includes('LU') ? placeNames(last).countryCodes : countryCodesOf(last);
  const inArea = postcodes ? new RegExp(`\\b${postcodes}\\s+\\p{L}`, 'u') : null;
  return (address, countryCode) => {
    const code = countryCode?.toUpperCase();
    if (code && country.length > 0 && !country.includes(code)) return false;
    return patterns.some((pattern) => pattern.test(address))
      || Boolean(code && countryCodes.includes(code))
      || Boolean(inArea?.test(address) && (!code || code === 'BE'));
  };
};

type PlaceFields = { town: string[]; country: string; postcode: string };

const IN_BELGIUM = { $in: [null, '', /^(BE|Belgi[uë]m?|Belgie|Belgique)$/i] };

const placeMatch = (place: string, { town, country, postcode }: PlaceFields): Array<Record<string, unknown>> => {
  const { names, countryCodes } = placeNames(place);
  const postcodes = areaPostcodes(place);
  const patterns = [accentInsensitiveRegex(place), ...names.map(wholeWordRegex)];
  return [
    ...patterns.flatMap((pattern) => [...town, country].map((field) => ({ [field]: pattern }))),
    ...(countryCodes.length > 0 ? [{ [country]: new RegExp(`^(${countryCodes.join('|')})$`, 'i') }] : []),
    ...(postcodes ? [{ [postcode]: new RegExp(`^\\s*(?:B-?\\s*)?${postcodes}`, 'i'), [country]: IN_BELGIUM }] : []),
  ];
};

/**
 * `$or` alternatives that find a place in the given fields, in any of the
 * languages. A picked suggestion ("Gent, Oost-Vlaanderen, België") names the
 * town first and the country last; records without a country match on the town.
 */
export const placeAlternatives = (place: string, fields: PlaceFields): Array<Record<string, unknown>> => {
  const parts = place.split(',').map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2) return placeMatch(place, fields);
  return [
    ...placeMatch(place, fields),
    { $and: [
      { $or: placeMatch(parts[0], fields) },
      { $or: [
        ...placeMatch(parts[parts.length - 1], fields),
        { [fields.country]: { $in: [null, ''] } },
        ...(countryCodesOf(parts[parts.length - 1]).includes('BE') ? [{ [fields.country]: IN_BELGIUM }] : []),
      ] },
    ] },
  ];
};
