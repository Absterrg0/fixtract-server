import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Final Touches Part 5, 1: search finds words in the visitor's language.
vi.mock('../../handlers/Stripe/payment', () => ({
  captureAndTransferPayment: vi.fn(),
  executeRefund: vi.fn(),
  RefundError: class RefundError extends Error {},
}));

import Booking from '../../models/booking';
import ContentTranslation from '../../models/contentTranslation';
import Project from '../../models/project';
import ServiceConfiguration from '../../models/serviceConfiguration';
import User from '../../models/user';
import { getMyBookings } from '../../handlers/Booking';
import { getAreasOfWork, getServiceConfigurationForProfessional } from '../../handlers/Professional/serviceConfigurationHandler';
import { getProjectsMaster } from '../../handlers/Project';
import { autocomplete, search } from '../../handlers/Search';
import { SERVICE_NAMES } from '../../i18n/catalogNames';
import { contentTextHash } from '../../utils/contentTranslation/texts';
import { accentInsensitiveRegex, addressInPlace, findLocalizedMatches, placeNames, wholeWordRegex } from '../../utils/localizedSearch';

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = testUri && /test/i.test(testUri) ? describe : describe.skip;

const pro = new Types.ObjectId();
const customer = new Types.ObjectId();
const plumbing = new Types.ObjectId();
const dutchProject = new Types.ObjectId();
const frenchProject = new Types.ObjectId();

const call = async (handler: any, locale: string, req: Record<string, any>) => {
  let body: any;
  const request: any = { params: {}, query: {}, body: {}, headers: { 'accept-language': locale }, ...req };
  const res: any = { req: request, status: () => res, json: (payload: unknown) => { body = payload; return res; }, setHeader: () => res };
  await handler(request, res, (error: unknown) => { throw error; });
  return body;
};
const translation = (text: string, from: string, translations: Record<string, string>) => ({
  hash: contentTextHash(text), text, from, translations, mode: 'machine', status: 'done', origin: 'project', attempts: 1,
});

describe('accentInsensitiveRegex', () => {
  it('ignores case and accents and takes special characters literally', () => {
    expect(accentInsensitiveRegex('electricite').test('Travaux d’Électricité')).toBe(true);
    expect(accentInsensitiveRegex('ÉLECTRICITÉ').test('electricite')).toBe(true);
    expect(accentInsensitiveRegex('a.b').test('axb')).toBe(false);
  });

  it.each([
    ['Şahin', 'Sahin'], ['Doğan', 'dogan'], ['Wiśniewski', 'wisniewski'], ['Kovačić', 'kovacic'], ['Dvořák', 'DVORAK'], ['Ștefan', 'stefan'],
    ['İbrahim', 'ibrahim'], ['Łukasz', 'lukasz'], ['Sørensen', 'sorensen'], ['Yılmaz', 'yilmaz'], ['Nguyễn', 'nguyen'], ["D’Haene", "d'haene"],
    ['gros œuvre', 'gros oeuvre'], ['Straße', 'strasse'], ['Æbelø', 'aebelo'], ['Ǽsir', 'aesir'], ['Þór', 'thor'], ['Goethe', 'goethe'],
  ])('finds "%s" typed as stored, without accents and in capitals', (name, typed) => {
    for (const query of [name, typed, name.toUpperCase(), name.toLowerCase()]) {
      expect([query, accentInsensitiveRegex(query).test(name)]).toEqual([query, true]);
      expect([query, accentInsensitiveRegex(query).test(name.normalize('NFD'))]).toEqual([query, true]);
    }
  });

  it('stays within the pattern limit of the database', () => {
    expect(Buffer.byteLength(accentInsensitiveRegex('a'.repeat(150)).source)).toBeLessThan(32_000);
    expect(accentInsensitiveRegex('STRASSE').test('STRAẞE')).toBe(true);
    for (const query of ['œ'.repeat(75), 'œ'.repeat(150), 'ae'.repeat(75)]) {
      expect(Buffer.byteLength(accentInsensitiveRegex(query).source)).toBeLessThan(32_000);
    }
    expect(accentInsensitiveRegex('a(b'.repeat(400)).test('A(B'.repeat(400))).toBe(true);
  });

  it('reads a hyphen and a space alike', () => {
    expect(accentInsensitiveRegex('sint niklaas').test('9100 Sint-Niklaas')).toBe(true);
    expect(accentInsensitiveRegex('Louvain-la-Neuve').test('Louvain la Neuve')).toBe(true);
    expect(accentInsensitiveRegex('sint niklaas').test('Sintniklaas')).toBe(false);
  });
});

describe('addressInPlace', () => {
  it.each([
    // The town decides, not the country or province behind it.
    ['Gent, België', '9000 Gent, België', true],
    ['Gent, België', '2000 Antwerpen, België', false],
    ['Gent, Oost-Vlaanderen, België', '9300 Aalst, Oost-Vlaanderen, België', false],
    ['Gand, Belgique', '9000 Gent, België', true],
    ['België', '2000 Antwerpen', true],
    // A street finds that street and the projects of its town.
    ['Wetstraat 16, 1000 Brussel, België', 'Rue Haute 1, 1000 Bruxelles', true],
    ['Wetstraat 16, 1000 Brussel, België', 'Meir 1, 2000 Antwerpen, België', false],
    ['Wetstraat 16, België', 'Meir 1, 2000 Antwerpen, België', false],
    // Provinces and regions, which an address does not name.
    ['Flandre-Orientale, Belgique', 'Markt 1, 9300 Aalst', true],
    ['oost vlaanderen', 'Meir 1, 2000 Antwerpen', false],
    ['Vlaams-Brabant', 'Bondgenotenlaan 1, 3000 Leuven', true],
    ['Vlaams-Brabant', 'Koningin Astridlaan 1, 3500 Hasselt', false],
    ['Wallonie', 'Place 1, 5000 Namur', true],
  ])('"%s" and "%s": %s', (place, address, expected) => {
    expect(addressInPlace(place)(address, 'BE')).toBe(expected);
  });

  it('keeps Belgian postcodes to Belgium', () => {
    expect(addressInPlace('Limburg')('Straat 1, 3511 Utrecht', 'NL')).toBe(false);
    expect(addressInPlace('Arlon, Luxembourg')('Grand-Rue 1, 6700 Arlon', 'BE')).toBe(true);
    expect(addressInPlace('Luxembourg, Luxembourg')('Rue de Luxembourg 1, 1000 Bruxelles', 'BE')).toBe(false);
    expect(addressInPlace('Aarlen, Luxemburg')('Grand-Rue 1, 6700 Arlon', 'BE')).toBe(true);
    expect(addressInPlace('Limburg, Nederland')('Markt 1, 3500 Hasselt', 'BE')).toBe(false);
    expect(addressInPlace(' , ')('9000 Gent', 'BE')).toBe(false);
  });
});

describeDb('search in the selected language', () => {
  beforeAll(async () => {
    await mongoose.connect(testUri!, { dbName: `fixera_test_i18nsearch_${process.pid}` });
    await User.collection.insertMany([
      { _id: pro, role: 'professional', professionalStatus: 'approved', name: 'Jan', username: 'jan', email: 'jan@search.test', serviceCategories: ['Plumbing'], businessInfo: { city: 'Brussel', country: 'BE' }, createdAt: new Date() },
      { _id: customer, role: 'customer', name: 'Cas', username: 'cas', email: 'cas@search.test', createdAt: new Date() },
    ] as any[]);
    const shared = { professionalId: pro, status: 'published', subprojects: [], createdAt: new Date(), updatedAt: new Date() };
    await Project.collection.insertMany([
      { _id: plumbing, title: 'Leak repair', description: 'We fix leaks\n', category: 'Interior', service: 'Plumbing', ...shared },
      { _id: dutchProject, title: 'Tuinhuis plaatsen', description: 'Wij bouwen', category: 'Outdoor work', service: 'Garden house', ...shared },
      { _id: frenchProject, title: 'Rénovation de toiture', description: 'Travaux', category: 'Exterior', service: 'Roofing', ...shared },
    ] as any[]);
    await ContentTranslation.collection.insertMany([
      translation('Leak repair', 'en', { nl: 'Lekken herstellen', fr: 'Réparation de fuite' }),
      translation('Tuinhuis plaatsen', 'nl', { en: 'Garden shed installation', fr: 'Installation d’abri' }),
      translation('We fix leaks', 'en', { nl: 'Wij herstellen druppelende kranen', fr: 'Nous réparons les robinets' }),
      translation('Bathroom', 'en', { nl: 'Badkamer', fr: 'Salle de bain' }),
      translation('New pipes', 'en', { nl: 'Nieuwe leidingen', fr: 'Nouveaux tuyaux' }),
    ] as any[]);
    await Booking.collection.insertOne({
      bookingNumber: 'BK-1', bookingType: 'project', project: plumbing, professional: pro, customer, status: 'booked',
      statusHistory: [{ status: 'rfq' }], rfqData: { serviceType: 'Leak repair', description: 'x' }, createdAt: new Date(), updatedAt: new Date(),
    } as any);
    await ServiceConfiguration.collection.insertOne({
      category: 'Interior', service: 'Plumbing', areaOfWork: 'Bathroom', isActive: true, activeCountries: ['BE'],
      projectTypes: ['New pipes'], pricingOptions: [], includedItems: [], extraOptions: [], conditionsAndWarnings: [], professionalInputFields: [],
    } as any);
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  const titles = async (locale: string, q: string) =>
    (await call(search, locale, { query: { type: 'projects', q } })).results.map((project: any) => project.title);

  it('knows the Dutch and French name of every service', () => {
    expect(SERVICE_NAMES.length).toBeGreaterThan(40);
    for (const name of SERVICE_NAMES) expect(Boolean(name.en && name.nl && name.fr)).toBe(true);
    const dutch = new Map(SERVICE_NAMES.map((name) => [name.en, name.nl]));
    // The client's own wording, under the names the live catalogue uses.
    expect(dutch.get('Demolition Service')).toBe('Afbraakwerken');
    expect(dutch.get('Solar Panel & Battery')).toBe('Zonnepanelen & Batterij');
    expect(dutch.get('Home Survey')).toBe('Woninginspectie: EPC & Asbest');
  });

  it('reads "&" and "en", "et" or "and" in a service name as the same', async () => {
    const found = async (locale: 'nl' | 'fr', q: string) => (await findLocalizedMatches(q, locale, { texts: false })).names;
    expect(await found('nl', 'zonnepanelen en batterij')).toContain('Solar Panel & Battery');
    expect(await found('nl', 'Opruimcoach en Ordener')).toEqual(['Organizer']);
    expect(await found('nl', 'ramen & deuren')).toEqual(['Windows & Doors']);
    expect(await found('nl', 'ramen e')).toEqual(['Windows & Doors']);
    expect(await found('fr', 'panneaux solaires & batterie')).toContain('Solar Panel & Battery');
    expect(await found('nl', 'ramen en batterij')).toEqual([]);
  });

  it.each([
    ['nl', 'loodgieter', 'Leak repair'],
    ['nl', 'Loodgieterij', 'Leak repair'],
    ['nl', 'Loodgieterswerk', 'Leak repair'],
    ['nl', 'Lekken', 'Leak repair'],
    // Only in the translated description, whose original ends in a line break.
    ['nl', 'druppelende', 'Leak repair'],
    ['fr', 'plomberie', 'Leak repair'],
    ['fr', 'plombier', 'Leak repair'],
    ['en', 'plumber', 'Leak repair'],
    ['nl', 'dakdekker', 'Rénovation de toiture'],
    // The visitor's own language, typed without accents.
    ['fr', 'renovation de toit', 'Rénovation de toiture'],
    ['fr', 'reparation', 'Leak repair'],
    ['en', 'plumbing', 'Leak repair'],
    ['nl', 'plumbing', 'Leak repair'],
    ['en', 'shed', 'Tuinhuis plaatsen'],
    ['nl', 'tuinhuis', 'Tuinhuis plaatsen'],
  ])('projects: %s "%s"', async (locale, q, expected) => {
    expect(await titles(locale, q)).toEqual([expected]);
  });

  it('does not match a word of another language', async () => {
    expect(await titles('fr', 'Lekken')).toEqual([]);
    expect(await titles('nl', 'zwembad')).toEqual([]);
  });

  it('finds professionals by the translated service, and suggests what the visitor sees', async () => {
    const found = await call(search, 'nl', { query: { type: 'professionals', q: 'loodgieter' } });
    expect(found.results.map((professional: any) => professional.username)).toEqual(['jan']);

    const { suggestions } = await call(autocomplete, 'nl', { query: { type: 'projects', q: 'lekken' } });
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0].value).toBe('Lekken herstellen');
    expect(suggestions[0].label).toMatch(/^Lekken herstellen \(.*oodgiet/);
    const services = await call(autocomplete, 'nl', { query: { type: 'professionals', q: 'loodg' } });
    expect(services.suggestions[0].label).toMatch(/oodgiet/);
  });

  it('finds a place by its name in another language', async () => {
    const names = async (locale: string, loc: string) =>
      (await call(search, locale, { query: { type: 'professionals', loc } })).results.map((professional: any) => professional.username);
    for (const loc of ['Bruxelles', 'Brussel', 'brussels', 'Belgique', 'België']) expect(await names('fr', loc)).toEqual(['jan']);
    // A picked suggestion, and the "city, country" of a saved address.
    for (const loc of ['Brussel, Brussels Hoofdstedelijk Gewest, België', 'Bruxelles, Belgique', 'Brussels, BE']) expect(await names('fr', loc)).toEqual(['jan']);
    for (const loc of ['Gand', 'Gent, Oost-Vlaanderen, België', 'Brussel, Nederland']) expect(await names('fr', loc)).toEqual([]);
    expect(placeNames('Belgie')).toMatchObject({ countryCodes: ['BE'], names: ['Belgium', 'Belgique'] });
    expect(placeNames('Meidoorn 8')).toEqual({ names: [], countryCodes: [] });
  });

  it('finds a name with any accent in the database', async () => {
    const found = async (q: string) =>
      (await call(search, 'nl', { query: { type: 'professionals', q } })).results.map((professional: any) => professional.username);
    for (const name of ['Şahin', 'Wiśniewski', 'Łukasz', 'İbrahim', 'Nguyễn', 'Gros œuvre', 'Strauß']) {
      await User.collection.updateOne({ _id: pro }, { $set: { name, username: 'jan' } });
      for (const q of [name, name.toUpperCase(), name.normalize('NFD').replace(/\p{M}/gu, '').replace('Ł', 'L').replace('œ', 'oe').replace('ß', 'ss')]) expect([q, await found(q)]).toEqual([q, ['jan']]);
    }
    expect(await found('a'.repeat(150))).toEqual([]);
    expect(await found('Kovačić')).toEqual([]);
    await User.collection.updateOne({ _id: pro }, { $set: { name: 'Jan' } });
  });

  it('finds professionals by province or region, from their postcode', async () => {
    const names = async (loc: string) =>
      (await call(search, 'nl', { query: { type: 'professionals', loc } })).results.map((professional: any) => professional.username);
    await User.collection.updateOne({ _id: pro }, { $set: { 'businessInfo.city': 'Sint-Niklaas', 'businessInfo.postalCode': '9100' } });
    for (const loc of ['Oost-Vlaanderen', 'Flandre orientale', 'East Flanders, Belgium', 'Vlaanderen', 'sint niklaas', 'Saint-Nicolas, Belgique']) {
      expect([loc, await names(loc)]).toEqual([loc, ['jan']]);
    }
    for (const loc of ['West-Vlaanderen', 'Limburg', 'Wallonie']) expect([loc, await names(loc)]).toEqual([loc, []]);
    await User.collection.updateOne({ _id: pro }, { $set: { 'businessInfo.country': 'NL' } });
    expect(await names('Oost-Vlaanderen')).toEqual([]);
    await User.collection.updateOne({ _id: pro }, { $set: { businessInfo: { city: 'Brussel', country: 'BE' } } });
  });

  it('finds a typed place of a project and of a booking without its accents', async () => {
    await Project.collection.updateOne({ _id: plumbing }, { $set: { distance: { address: 'Rue Haute 1, 4000 Liège, Belgique' } } });
    await Booking.collection.updateOne({ bookingNumber: 'BK-1' }, { $set: { location: { address: 'Rue Haute 1', city: 'Liège', country: 'BE' } } });
    for (const loc of ['Liege', 'Luik', 'belgie', 'Luik, België']) {
      const { results } = await call(search, 'nl', { query: { type: 'projects', loc } });
      expect(results.map((project: any) => project.title)).toEqual(['Leak repair']);
      const bookings = await call(getMyBookings, 'nl', { user: { _id: String(customer), role: 'customer' }, query: { addressFilter: loc } });
      expect(JSON.stringify(bookings)).toContain('BK-1');
    }
    expect(wholeWordRegex('Mons').test('7000 Mons, België')).toBe(true);
    expect(wholeWordRegex('Mons').test('Simonsstraat')).toBe(false);
  });

  it('finds the professional’s own projects and bookings', async () => {
    const own = await call(getProjectsMaster, 'nl', { user: { _id: pro, id: String(pro), role: 'professional' }, query: { search: 'loodgieter' } });
    expect(JSON.stringify(own)).toContain('Leak repair');
    expect(JSON.stringify(own)).not.toContain('Tuinhuis plaatsen');
    for (const q of ['lekken', 'loodgieter', 'plumbing']) {
      const bookings = await call(getMyBookings, 'nl', { user: { _id: String(pro), role: 'professional' }, query: { search: q } });
      expect(JSON.stringify(bookings)).toContain('BK-1');
    }
  });

  it('sends the wizard the translations next to the stored values', async () => {
    const query = { category: 'Interior', service: 'Plumbing' };
    const config = await call(getServiceConfigurationForProfessional, 'nl', { query });
    expect(config.data.projectTypes).toEqual(['New pipes']);
    expect(config.contentTranslations).toEqual({ locale: 'nl', texts: { Bathroom: 'Badkamer', 'New pipes': 'Nieuwe leidingen' } });
    expect((await call(getAreasOfWork, 'fr', { query })).contentTranslations.texts).toEqual({ Bathroom: 'Salle de bain' });
    expect((await call(getAreasOfWork, 'en', { query })).contentTranslations).toBeUndefined();
  });
});
