import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureAllIndexes } from '../../utils/ensureAllIndexes';

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const hasDisposableMongo = Boolean(testUri && /test/i.test(testUri));
const describeDb = hasDisposableMongo ? describe : describe.skip;

describeDb('ensureAllIndexes', () => {
  beforeAll(async () => {
    await mongoose.connect(testUri!, {
      dbName: `fixera_indexes_test_${process.pid}`,
      autoIndex: false,
      autoCreate: false,
    });
    await mongoose.connection.db!.collection('users').createIndex({ phone: 1 }, { unique: true });
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it('builds every declared index, replaces the legacy phone index, and can be re-run', async () => {
    const first = await ensureAllIndexes();
    expect(first.failures).toEqual([]);
    expect(first.models).toBeGreaterThan(50);

    for (const model of Object.values(mongoose.models)) {
      const missing = (await model.diffIndexes()).toCreate;
      expect(missing, model.modelName).toEqual([]);
    }
    const users = await mongoose.connection.db!.collection('users').indexes();
    expect(users.find((index) => index.name === 'phone_1')?.unique).toBeFalsy();

    expect((await ensureAllIndexes()).failures).toEqual([]);
  });

  it('reports a failing index and still builds the rest', async () => {
    const db = mongoose.connection.db!;
    await db.collection('stripeevents').dropIndexes();
    await db.collection('favorites').dropIndexes();
    const StripeEvent = mongoose.models.StripeEvent;
    const [fields] = StripeEvent.schema.indexes().find(([, options]) => options?.unique)!;
    await db.collection('stripeevents').createIndex(fields as any, { sparse: true });

    const { failures } = await ensureAllIndexes();
    expect(failures.some((failure) => failure.startsWith('StripeEvent:'))).toBe(true);
    expect((await mongoose.models.Favorite.diffIndexes()).toCreate).toEqual([]);
  });
});
