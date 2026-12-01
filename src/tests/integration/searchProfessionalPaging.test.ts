import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import User from '../../models/user';
import { search } from '../../handlers/Search';

// FT4-4.1 ("load more / next page"), real MongoDB: paging through the
// professionals tab must return every professional exactly once, in the
// selected order. Production (no _id tiebreak, sort options ignored) returned
// overlapping pages — page 1 and 2 shared a professional, others never showed.

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const hasDisposableMongo = Boolean(testUri && /test/i.test(testUri));
const describeDb = hasDisposableMongo ? describe : describe.skip;

const SAME_INSTANT = new Date('2026-06-01T10:00:00.000Z');
const rates = [40, 25, 60, 25, 35, 25, 80, 50, 25, 45, undefined, 30, 25, 70, undefined];

const run = async (query: Record<string, string>) => {
  let body: any;
  const res: any = { status() { return res; }, json(payload: unknown) { body = payload; return res; } };
  await search({ query: { type: 'professionals', limit: '4', ...query } } as any, res);
  return body;
};

const pageThrough = async (sortBy: string) => {
  const first = await run({ sortBy, page: '1' });
  const rows = [...first.results];
  for (let page = 2; page <= first.pagination.totalPages; page += 1) {
    rows.push(...(await run({ sortBy, page: String(page) })).results);
  }
  return { pagination: first.pagination, rows };
};

describeDb('search: professionals paging (FT4-4.1)', () => {
  beforeAll(async () => {
    await mongoose.connect(testUri!, { dbName: `fixera_search_paging_it_${Date.now()}` });
    // Identical level and creation time: only the _id tiebreak orders them.
    await User.collection.insertMany(rates.map((hourlyRate, index) => ({
      _id: new Types.ObjectId(),
      name: `Pro ${index}`,
      email: `pro${index}@paging.test`,
      role: 'professional',
      professionalStatus: 'approved',
      deletedAt: null,
      professionalLevel: 'New',
      createdAt: SAME_INSTANT,
      ...(hourlyRate === undefined ? {} : { hourlyRate }),
    })));
  });
  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase();
    await mongoose.disconnect();
  });

  for (const sortBy of ['relevant', 'newest', 'price_low', 'price_high']) {
    it(`${sortBy}: every professional appears exactly once across the pages`, async () => {
      const { pagination, rows } = await pageThrough(sortBy);
      expect(pagination).toMatchObject({ total: 15, limit: 4, totalPages: 4 });
      const ids = rows.map((row: any) => String(row._id));
      expect(ids).toHaveLength(15);
      expect(new Set(ids).size).toBe(15);
      // A repeat request returns the same page (deterministic order).
      const again = await run({ sortBy, page: '2' });
      expect(again.results.map((row: any) => String(row._id))).toEqual(ids.slice(4, 8));
    });
  }

  it('price sorts order by hourly rate across pages, professionals without a rate last', async () => {
    const low = (await pageThrough('price_low')).rows.map((row: any) => row.hourlyRate ?? null);
    expect(low.slice(-2)).toEqual([null, null]);
    expect(low.slice(0, 13)).toEqual([...low.slice(0, 13)].sort((a, b) => a - b));
    const high = (await pageThrough('price_high')).rows.map((row: any) => row.hourlyRate ?? null);
    expect(high.slice(-2)).toEqual([null, null]);
    expect(high.slice(0, 13)).toEqual([...high.slice(0, 13)].sort((a, b) => b - a));
  });
});
