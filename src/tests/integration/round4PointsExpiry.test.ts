/**
 * Round 4, client remarks 4.3 / 4.4 (points expiry).
 *
 * 4.3: the professional's Benefits Program card showed "Points expiry
 * 19/10/2027" (12 months) while Loyalty & Points → Expiry Months was 6.
 * 4.4: referral reward points must expire per that same setting; the
 * referral page's own "Reward Expiry (months)" is retired.
 *
 * Disposable-DB tests: run only with a test-named FIXERA_TEST_MONGODB_URI.
 */
import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = testUri && /test/i.test(testUri) ? describe : describe.skip;

vi.hoisted(() => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'round4-points-jwt-secret';
  process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_round4-points';
});
vi.mock('../../utils/notifications/notify', () => ({ notify: vi.fn(), notifyAsync: vi.fn() }));

import User from '../../models/user';
import PointsConfig from '../../models/pointsConfig';
import PointTransaction from '../../models/pointTransaction';
import ReferralConfig from '../../models/referralConfig';
import Referral from '../../models/referral';
import { addPoints, computePointsExpiry, rebasePointsExpiries } from '../../utils/pointsSystem';
import { awardBookingCompletionPoints } from '../../utils/bookingHelpers';
import { processReferralCompletion } from '../../utils/referralSystem';
import { adjustUserPoints, updatePointsConfig } from '../../handlers/Admin/loyaltyManagement';
import { getReferralConfig, updateReferralConfig } from '../../handlers/Admin/referralManagement';
import { getLoyaltyStatus, getProfessionalLevelStatus } from '../../handlers/User/loyaltyManagement';

const response = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn() });
const NOW = new Date('2026-11-30T10:00:00Z');
const SIX_MONTHS = '2027-05-30T10:00:00.000Z';
const LEGACY_TWELVE_MONTHS = new Date('2027-10-19T09:00:00Z');

describeDb('round 4 #4.3/#4.4: points expire per Loyalty & Points → Expiry Months', () => {
  const pro = new Types.ObjectId();
  const customer = new Types.ObjectId();
  const referred = new Types.ObjectId();
  const admin = new Types.ObjectId();

  beforeAll(async () => {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    await mongoose.connect(testUri!, { dbName: `r4_points_${process.pid}_${Date.now().toString(36)}`, autoCreate: false, autoIndex: false });
    // The clock is faked only after connecting.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    await PointTransaction.createCollection();
    await PointTransaction.createIndexes();
  });
  afterAll(async () => {
    vi.useRealTimers();
    // Drop through the driver: under full-suite CPU load a missed heartbeat
    // can leave mongoose's readyState at "disconnected" although queries
    // still work, and mongoose's own dropDatabase would then wait forever.
    await mongoose.connection.getClient().db(mongoose.connection.name).dropDatabase();
    await mongoose.disconnect();
  });
  beforeEach(async () => {
    await Promise.all([User.deleteMany({}), PointTransaction.deleteMany({}), Referral.deleteMany({}), PointsConfig.deleteMany({}), ReferralConfig.deleteMany({})]);
    // The client's situation: 110 points earned while the setting was 12 months.
    await mongoose.connection.collection('users').insertMany([
      { _id: pro, name: 'Farouk', email: 'farouk-points@test.example', role: 'professional', professionalStatus: 'approved', points: 110, pointsExpiry: LEGACY_TWELVE_MONTHS },
      { _id: customer, name: 'Ibtissam', email: 'ibtissam-points@test.example', role: 'customer', points: 20, pointsExpiry: LEGACY_TWELVE_MONTHS },
      { _id: referred, name: 'Referred', email: 'referred-points@test.example', role: 'customer' },
    ]);
    await mongoose.connection.collection('pointtransactions').insertOne({
      userId: pro, type: 'earn', source: 'referral', amount: 110, balanceBefore: 0, balanceAfter: 110,
      description: 'Earned under the 12-month setting', expiresAt: LEGACY_TWELVE_MONTHS, createdAt: new Date('2026-10-19T09:00:00Z'),
    });
    const config = await PointsConfig.getCurrentConfig();
    config.expiryMonths = 6;
    await config.save();
  });

  const expiryOf = async (id: Types.ObjectId) => (await User.findById(id).select('pointsExpiry').lean())!.pointsExpiry!.toISOString();

  it('4.3: adding months clamps to the end of the month', () => {
    expect(computePointsExpiry(new Date('2026-08-31T12:00:00Z'), 6).toISOString()).toBe('2027-02-28T12:00:00.000Z');
    expect(computePointsExpiry(new Date('2026-11-30T10:00:00Z'), 6).toISOString()).toBe(SIX_MONTHS);
    expect(computePointsExpiry(new Date('2027-08-31T00:00:00Z'), 6).toISOString()).toBe('2028-02-29T00:00:00.000Z');
  });

  it('4.3: booking completion points (professional and customer) expire after the configured 6 months', async () => {
    const bookingId = new Types.ObjectId();
    await awardBookingCompletionPoints(pro, customer, bookingId);
    // The stored 12-month date of the older points does not hold the balance.
    expect(await expiryOf(pro)).toBe(SIX_MONTHS);
    expect(await expiryOf(customer)).toBe(SIX_MONTHS);
    const earned = await PointTransaction.find({ relatedBooking: bookingId, type: 'earn' }).lean();
    expect(earned).toHaveLength(2);
    for (const tx of earned) expect(tx.expiresAt!.toISOString()).toBe(SIX_MONTHS);
  });

  it('4.3: the benefits endpoints (professional and customer) show the configured expiry', async () => {
    await addPoints(pro, 10, 'booking_completion', 'Booking', { relatedBooking: new Types.ObjectId() });
    await addPoints(customer, 5, 'booking_completion', 'Booking', { relatedBooking: new Types.ObjectId() });
    const proRes = response();
    await getProfessionalLevelStatus({ user: { _id: pro } } as any, proRes as any, vi.fn());
    const proPayload = proRes.json.mock.calls[0]?.[0];
    expect(proPayload?.success).toBe(true);
    expect(new Date(proPayload.data.points.pointsExpiry).toISOString()).toBe(SIX_MONTHS);
    // The card reads points.expiryDate.
    expect(new Date(proPayload.data.points.expiryDate).toISOString()).toBe(SIX_MONTHS);
    expect(proPayload.data.points.points).toBe(120);
    const customerRes = response();
    await getLoyaltyStatus({ user: { _id: customer } } as any, customerRes as any, vi.fn());
    const customerPayload = customerRes.json.mock.calls[0]?.[0];
    expect(customerPayload?.success).toBe(true);
    expect(new Date(customerPayload.data.points.pointsExpiry).toISOString()).toBe(SIX_MONTHS);
    expect(new Date(customerPayload.data.points.expiryDate).toISOString()).toBe(SIX_MONTHS);
  });

  it('4.3: a changed setting applies to the next points earned (3 months)', async () => {
    const config = await PointsConfig.getCurrentConfig();
    config.expiryMonths = 3;
    await config.save();
    await addPoints(pro, 10, 'backlink', 'Backlink reward');
    expect(await expiryOf(pro)).toBe('2027-02-28T10:00:00.000Z');
    // Without a new earning the stored date stays (no silent change).
    expect(await expiryOf(customer)).toBe(LEGACY_TWELVE_MONTHS.toISOString());
  });

  it('4.3: an admin adjustment earns points with the configured expiry; 0 months is refused with 400', async () => {
    const res = response();
    await adjustUserPoints({ admin: { _id: admin }, body: { userId: String(pro), amount: 15, reason: 'Goodwill' } } as any, res as any, vi.fn());
    expect(res.status).toHaveBeenCalledWith(200);
    expect(await expiryOf(pro)).toBe(SIX_MONTHS);
    const bad = response();
    await updatePointsConfig({ admin: { _id: admin }, body: { expiryMonths: 0 } } as any, bad as any, vi.fn());
    expect(bad.status).toHaveBeenCalledWith(400);
    expect((await PointsConfig.getCurrentConfig()).expiryMonths).toBe(6);
  });

  it('4.4: referral rewards expire per Loyalty & Points, never per the retired referral setting', async () => {
    // An old referral config still carries the retired 24-month field.
    await mongoose.connection.collection('referralconfigs').insertOne({
      isEnabled: true, referrerProfessionalRewardAmount: 50, referrerCustomerRewardAmount: 10, referrerRewardAmount: 10,
      minBookingAmountForTrigger: 0, referralExpiryDays: 90, maxReferralsPerUser: 50, creditExpiryMonths: 24,
    });
    await Referral.create({ referrer: pro, referredUser: referred, referralCode: 'FAROUK1', status: 'pending', expiresAt: new Date('2027-01-30T00:00:00Z') });
    const result = await processReferralCompletion(referred, new Types.ObjectId(), 100);
    expect(result).toEqual({ completed: true });
    const reward = await PointTransaction.findOne({ userId: pro, source: 'referral', amount: 50 }).lean();
    expect(reward?.expiresAt?.toISOString()).toBe(SIX_MONTHS);
    expect(await expiryOf(pro)).toBe(SIX_MONTHS);
  });

  it('4.4: the admin referral config no longer returns or accepts "Reward Expiry (months)"', async () => {
    await mongoose.connection.collection('referralconfigs').insertOne({ isEnabled: true, creditExpiryMonths: 24 });
    const getRes = response();
    await getReferralConfig({} as any, getRes as any, vi.fn());
    const data = getRes.json.mock.calls[0]?.[0]?.data;
    expect(data).toBeTruthy();
    expect(data).not.toHaveProperty('creditExpiryMonths');
    const putRes = response();
    await updateReferralConfig({ admin: { _id: admin }, body: { creditExpiryMonths: 3, referrerProfessionalRewardAmount: 40 } } as any, putRes as any, vi.fn());
    expect(putRes.status).toHaveBeenCalledWith(200);
    expect(putRes.json.mock.calls[0]?.[0]?.data).not.toHaveProperty('creditExpiryMonths');
    const stored = await mongoose.connection.collection('referralconfigs').findOne({});
    expect(stored?.referrerProfessionalRewardAmount).toBe(40);
    // The old value is tolerated (not migrated away) but never written.
    expect(stored?.creditExpiryMonths).toBe(24);
    // A fresh config does not get the retired field.
    await mongoose.connection.collection('referralconfigs').deleteMany({});
    const fresh = await ReferralConfig.getCurrentConfig();
    expect((fresh.toObject() as any).creditExpiryMonths).toBeUndefined();
  });

  it('4.3 repair: re-bases stored expiries to last earning + current setting (dry run first)', async () => {
    const dry = await rebasePointsExpiries();
    expect(dry).toMatchObject({ expiryMonths: 6, rebased: 1, skippedNoEarning: 1 });
    expect(await expiryOf(pro)).toBe(LEGACY_TWELVE_MONTHS.toISOString());
    const applied = await rebasePointsExpiries({ apply: true });
    expect(applied.rebased).toBe(1);
    // Earned 19 Oct 2026 + 6 months.
    expect(await expiryOf(pro)).toBe('2027-04-19T09:00:00.000Z');
    // A balance the new setting would expire immediately is left alone.
    const config = await PointsConfig.getCurrentConfig();
    config.expiryMonths = 1;
    await config.save();
    const shorter = await rebasePointsExpiries({ apply: true });
    expect(shorter).toMatchObject({ skippedWouldExpire: 1, rebased: 0 });
    expect(await expiryOf(pro)).toBe('2027-04-19T09:00:00.000Z');
  });

  // CodeRabbit (round 4): the repair wrote by _id only, so an earning that
  // committed between its read and its write got its newer expiry replaced
  // by the older target.
  it('4.3 repair: a concurrent earning wins over the older re-based target', async () => {
    const config = await PointsConfig.getCurrentConfig();
    config.expiryMonths = 6;
    await config.save();
    await User.updateOne({ _id: pro }, { $set: { pointsExpiry: LEGACY_TWELVE_MONTHS } });
    const concurrentExpiry = new Date('2027-05-30T10:00:00.000Z');
    const realFindOne = PointTransaction.findOne.bind(PointTransaction);
    const spy = vi.spyOn(PointTransaction, 'findOne').mockImplementation(((...args: any[]) => {
      const query = (realFindOne as any)(...args);
      const exec = query.exec.bind(query);
      // addPoints commits a newer expiry while the repair is reading.
      query.exec = async () => {
        await User.updateOne({ _id: pro }, { $set: { pointsExpiry: concurrentExpiry } });
        return exec();
      };
      return query;
    }) as any);
    try {
      const report = await rebasePointsExpiries({ apply: true });
      expect(report).toMatchObject({ rebased: 0, skippedChanged: 1 });
    } finally {
      spy.mockRestore();
    }
    expect(await expiryOf(pro)).toBe(concurrentExpiry.toISOString());
  });
});
