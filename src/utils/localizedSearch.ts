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

const plain = (value: string): string => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

const ACCENTS: Record<string, string> = {
  a: 'aàáâãäå', c: 'cç', e: 'eèéêë', i: 'iìíîï', n: 'nñ', o: 'oòóôõö', u: 'uùúûü', y: 'yýÿ',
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
