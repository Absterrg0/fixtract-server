import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * FT3 #14a on real Mongo: a customer whose stored level is below what their
 * spend already qualifies for (Platinum added after their last booking) is
 * upgraded on read, notified once, and the progression is relative to the
 * level actually held. An admin-set level is the floor and keeps progressing
 * with spending (FT3 #14A round 3b).
 */
const notifyAsync = vi.hoisted(() => vi.fn());
vi.mock('../../utils/notifications/notify', () => ({ notifyAsync, notify: vi.fn(async () => undefined) }));

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = testUri && /test/i.test(testUri) ? describe : describe.skip;

import User from '../../models/user';
import LoyaltyConfig, { defaultLoyaltyTiers } from '../../models/loyaltyConfig';
import { getLoyaltyStatus } from '../../handlers/User/loyaltyManagement';
import { reconcileLoyaltyLevelUpgrade, updateUserLoyalty } from '../../utils/loyaltySystem';

const response = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = vi.fn((code: number) => { res.statusCode = code; return res; });
  res.json = vi.fn((body: any) => { res.body = body; return res; });
  return res;
};
const statusFor = async (userId: Types.ObjectId) => {
  const res = response();
  await getLoyaltyStatus({ user: { _id: userId } } as any, res, vi.fn());
  expect(res.statusCode).toBe(200);
  return res.body.data.loyaltyStatus;
};

describeDb('loyalty level reconcile and progression (FT3 #14a)', () => {
  beforeAll(async () => {
    await mongoose.connect(testUri!, { dbName: `ft3_loyalty_reconcile_${process.pid}` });
    await User.init();
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  beforeEach(async () => {
    notifyAsync.mockReset();
    await Promise.all([User.collection.deleteMany({}), LoyaltyConfig.collection.deleteMany({})]);
    await LoyaltyConfig.collection.insertOne({
      globalSettings: { isEnabled: true, minBookingAmount: 10, roundingRule: 'floor' },
      tiers: defaultLoyaltyTiers(),
      lastModifiedBy: new Types.ObjectId(),
      version: 1,
    } as any);
  });
  const customer = async (fields: Record<string, unknown>) => {
    const _id = new Types.ObjectId();
    await User.collection.insertOne({ _id, name: 'C', email: `${_id}@example.test`, role: 'customer', ...fields } as any);
    return _id;
  };

  it('upgrades a stale Gold to Platinum once and stops claiming Gold is the top', async () => {
    const id = await customer({ loyaltyLevel: 'Gold', totalSpent: 12_000 });
    const first = await statusFor(id);
    expect(first.level).toBe('Platinum');
    expect(first.levelSource).toBe('spend');
    expect((await User.findById(id).lean())?.loyaltyLevel).toBe('Platinum');
    expect(notifyAsync).toHaveBeenCalledTimes(1);
    expect(notifyAsync.mock.calls[0][0]).toMatchObject({ eventKey: 'customer.loyalty_tier_up', context: { levelName: 'Platinum' } });
    // A second read neither re-notifies nor changes anything.
    await statusFor(id);
    expect(notifyAsync).toHaveBeenCalledTimes(1);
  });

  it('progresses from Gold towards Platinum', async () => {
    const id = await customer({ loyaltyLevel: 'Gold', totalSpent: 6_000 });
    const status = await statusFor(id);
    expect(status).toMatchObject({ level: 'Gold', nextLevel: 'Platinum', amountToNextTier: 4_000, progress: 60 });
    expect(notifyAsync).not.toHaveBeenCalled();
  });

  it('never downgrades a stored level on read', async () => {
    const id = await customer({ loyaltyLevel: 'Gold', totalSpent: 500 });
    const status = await statusFor(id);
    expect(status.level).toBe('Gold');
    expect(status.nextLevel).toBe('Platinum');
    expect((await User.findById(id).lean())?.loyaltyLevel).toBe('Gold');
  });

  // FT3 #14A round 3b: an admin-set level is a starting point, not a freeze.
  it('upgrades an admin-set Silver to Platinum when the spend already qualifies, as usual', async () => {
    const id = await customer({ loyaltyLevel: 'Silver', manualCustomerLevelOverride: 'Silver', totalSpent: 12_000 });
    const status = await statusFor(id);
    expect(status).toMatchObject({ level: 'Platinum', levelSource: 'spend' });
    expect((await User.findById(id).lean())?.loyaltyLevel).toBe('Platinum');
    expect(notifyAsync).toHaveBeenCalledTimes(1);
  });

  it('shows the progression from an admin-set Gold instead of freezing it', async () => {
    const id = await customer({ loyaltyLevel: 'Gold', manualCustomerLevelOverride: 'Gold', totalSpent: 600 });
    const status = await statusFor(id);
    // Before: { level: 'Gold', levelSource: 'manual', nextLevel: null, progress: null }.
    expect(status).toMatchObject({ level: 'Gold', levelSource: 'manual', nextLevel: 'Platinum', amountToNextTier: 9_400, progress: 6 });
    expect(notifyAsync).not.toHaveBeenCalled();
  });

  it('a reconcile that commits between the booking read and write does not announce the tier-up twice', async () => {
    const id = await customer({ loyaltyLevel: 'Silver', totalSpent: 9_900, totalBookings: 1 });
    const realFindById = User.findById.bind(User);
    // The booking update reads Silver; a status read then reconciles to Platinum.
    vi.spyOn(User, 'findById').mockImplementationOnce(((...args: any[]) => (async () => {
      const stale = await (realFindById as any)(...args);
      expect(await reconcileLoyaltyLevelUpgrade(stale.toObject(), 'Platinum')).toBe('Platinum');
      return stale;
    })()) as any);
    const result = await updateUserLoyalty(String(id), 200);
    vi.restoreAllMocks();
    expect(result).toMatchObject({ oldLevel: 'Platinum', newLevel: 'Platinum', leveledUp: false });
    expect(await User.findById(id).lean()).toMatchObject({ loyaltyLevel: 'Platinum', totalSpent: 10_100, totalBookings: 2 });
    expect(notifyAsync).toHaveBeenCalledTimes(1);
  });

  it('progresses an admin-set Gold to Platinum by spending, and never below the admin level', async () => {
    const id = await customer({ loyaltyLevel: 'Gold', manualCustomerLevelOverride: 'Gold', totalSpent: 0, totalBookings: 0 });
    // Spend below Gold keeps the admin level (spend alone would be Silver).
    const small = await updateUserLoyalty(String(id), 1_500);
    expect(small).toMatchObject({ oldLevel: 'Gold', newLevel: 'Gold', leveledUp: false });
    // Spend past the Platinum threshold (10,000) moves it on, as usual.
    const big = await updateUserLoyalty(String(id), 8_600);
    expect(big).toMatchObject({ oldLevel: 'Gold', newLevel: 'Platinum', leveledUp: true });
    const stored = await User.findById(id).lean();
    expect(stored).toMatchObject({ loyaltyLevel: 'Platinum', totalSpent: 10_100, totalBookings: 2 });
    expect(await statusFor(id)).toMatchObject({ level: 'Platinum', levelSource: 'spend' });
  });
});
