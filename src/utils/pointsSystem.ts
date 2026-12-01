import mongoose from 'mongoose';
import User from '../models/user';
import PointTransaction from '../models/pointTransaction';
import PointsConfig, { DEFAULT_POINTS_CONFIG } from '../models/pointsConfig';
import type { PointSource } from '../models/pointTransaction';
import { UserFacingError } from './appErrors';

/**
 * Client remark 4.3: the expiry of earned points follows the admin setting
 * "Loyalty & Points → Expiry Months" (PointsConfig.expiryMonths). Referral
 * rewards follow the same setting (remark 4.4: the referral page's own expiry
 * field is retired). Adding months clamps to the month's last day
 * (31 Aug + 6 months = 28/29 Feb, never 2/3 Mar).
 */
export const resolvePointsExpiryMonths = (config: { expiryMonths?: unknown } | null | undefined): number => {
  const months = Number(config?.expiryMonths);
  return Number.isInteger(months) && months >= 1 ? months : DEFAULT_POINTS_CONFIG.expiryMonths;
};

export const computePointsExpiry = (earnedAt: Date, expiryMonths: number): Date => {
  const result = new Date(earnedAt.getTime());
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + expiryMonths);
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, lastDay));
  return result;
};

/**
 * Add points to a user's balance with transaction logging.
 *
 * The balance is one pool with one expiry date (`user.pointsExpiry`). Every
 * earning restarts that date at "now + the configured expiry months": the
 * date shown is always the last earning plus the setting in force. It used to
 * keep the later of the old and new date (`$max`), so a balance earned while
 * the setting was 12 months kept its 12-month date after the setting was
 * lowered to 6 months, and new points never showed the configured expiry.
 * A balance that earns nothing new keeps its stored date (a settings change
 * alone never moves an existing balance's expiry).
 */
export const addPoints = async (
  userId: mongoose.Types.ObjectId | string,
  amount: number,
  source: PointSource,
  description: string,
  opts?: {
    relatedBooking?: mongoose.Types.ObjectId;
    relatedReferral?: mongoose.Types.ObjectId;
    session?: mongoose.ClientSession;
    metadata?: Record<string, any>;
  }
): Promise<{ newBalance: number; transaction: any }> => {
  if (amount <= 0) {
    throw new UserFacingError(400, 'Points amount must be positive', 'VALIDATION');
  }

  const config = await PointsConfig.getCurrentConfig();

  const expiresAt = computePointsExpiry(new Date(), resolvePointsExpiryMonths(config));

  const ownedSession = !opts?.session;
  const session = opts?.session || await mongoose.startSession();
  const manageTransaction = !session.inTransaction();

  try {
    if (manageTransaction) {
      session.startTransaction();
    }

    const prevUser = await User.findOneAndUpdate(
      { _id: userId, role: { $ne: 'employee' } },
      { $inc: { points: amount }, $set: { pointsExpiry: expiresAt } },
      { returnDocument: 'before' as const, session }
    );
    if (!prevUser) {
      const exists = await User.findById(userId).select('_id role').session(session);
      if (!exists) throw new UserFacingError(404, 'User not found', 'NOT_FOUND');
      if (exists.role === 'employee') throw new UserFacingError(400, 'Employees cannot earn or spend points', 'VALIDATION');
      throw new Error('User not found');
    }

    const balanceBefore = prevUser.points || 0;
    const balanceAfter = balanceBefore + amount;

    const txData = {
      userId,
      type: 'earn' as const,
      source,
      amount,
      balanceBefore,
      balanceAfter,
      description,
      expiresAt,
      relatedBooking: opts?.relatedBooking,
      relatedReferral: opts?.relatedReferral,
      metadata: opts?.metadata
    };

    const [transaction] = await PointTransaction.create([{ ...txData }], { session });

    if (manageTransaction) {
      await session.commitTransaction();
    }

    console.log(`Points: +${amount} to user=${userId} (${source}): ${description}. Balance: ${balanceBefore} -> ${balanceAfter}`);

    return { newBalance: balanceAfter, transaction };
  } catch (error) {
    if (manageTransaction && session.inTransaction()) {
      await session.abortTransaction();
    }
    throw error;
  } finally {
    if (ownedSession) {
      await session.endSession();
    }
  }
};

/**
 * Opt-in repair for balances whose stored expiry predates the current
 * setting (client remark 4.3: a balance earned under a 12-month setting keeps
 * its 12-month date until the next earning). Re-bases each balance to
 * "last earning + current Expiry Months". Read-only unless `apply`. A balance
 * the new date would expire immediately is left alone and reported, so a
 * repair never wipes points without notice.
 */
export const rebasePointsExpiries = async ({ apply = false, now = new Date() }: { apply?: boolean; now?: Date } = {}) => {
  const config = await PointsConfig.getCurrentConfig();
  const months = resolvePointsExpiryMonths(config);
  const users = await User.find({ points: { $gt: 0 }, role: { $ne: 'employee' } }).select('_id points pointsExpiry').lean();
  const report = { expiryMonths: months, scanned: users.length, unchanged: 0, rebased: 0, skippedNoEarning: 0, skippedWouldExpire: 0, skippedChanged: 0 };
  for (const user of users) {
    const lastEarn = await PointTransaction.findOne({ userId: user._id, type: 'earn', source: { $ne: 'redemption' } })
      .sort({ createdAt: -1 }).select('createdAt').lean();
    if (!lastEarn?.createdAt) { report.skippedNoEarning++; continue; }
    const target = computePointsExpiry(new Date(lastEarn.createdAt), months);
    if (user.pointsExpiry && new Date(user.pointsExpiry).getTime() === target.getTime()) { report.unchanged++; continue; }
    if (target.getTime() <= now.getTime()) { report.skippedWouldExpire++; continue; }
    if (apply) {
      // Only over the expiry that was read: a concurrent earning (addPoints)
      // set a newer date that this older target must not overwrite. The next
      // run recomputes from that earning.
      const written = await User.updateOne(
        { _id: user._id, pointsExpiry: user.pointsExpiry ?? null },
        { $set: { pointsExpiry: target } },
      );
      if (written.matchedCount === 0) { report.skippedChanged++; continue; }
    }
    report.rebased++;
  }
  return report;
};

/**
 * Deduct points from a user's balance with transaction logging.
 */
export const deductPoints = async (
  userId: mongoose.Types.ObjectId | string,
  amount: number,
  source: PointSource,
  description: string,
  opts?: {
    relatedBooking?: mongoose.Types.ObjectId;
    session?: mongoose.ClientSession;
    metadata?: Record<string, any>;
  }
): Promise<{ newBalance: number; transaction: any }> => {
  if (amount <= 0) {
    throw new UserFacingError(400, 'Points amount must be positive', 'VALIDATION');
  }

  // Atomically decrement with guard and return the previous document
  const updateOpts: Record<string, any> = { returnDocument: 'before' as const };
  if (opts?.session) updateOpts.session = opts.session;

  const prevUser = await User.findOneAndUpdate(
    { _id: userId, points: { $gte: amount }, role: { $ne: 'employee' } },
    { $inc: { points: -amount } },
    updateOpts
  );

  if (!prevUser) {
    // Distinguish between user-not-found, employee, and insufficient balance
    const exists = await User.findById(userId).select('_id role points');
    if (!exists) throw new UserFacingError(404, 'User not found', 'NOT_FOUND');
    if (exists.role === 'employee') throw new UserFacingError(400, 'Employees cannot earn or spend points', 'VALIDATION');
    throw new UserFacingError(400, `Insufficient points: has ${exists.points || 0}, needs ${amount}`, 'VALIDATION');
  }

  const balanceBefore = prevUser.points || 0;
  const balanceAfter = balanceBefore - amount;

  // Create transaction record
  const txData = {
    userId,
    type: 'spend' as const,
    source,
    amount,
    balanceBefore,
    balanceAfter,
    description,
    relatedBooking: opts?.relatedBooking,
    metadata: opts?.metadata
  };

  const createOpts = opts?.session ? { session: opts.session } : {};
  const [transaction] = await PointTransaction.create([txData], createOpts);

  console.log(`Points: -${amount} from user=${userId} (${source}): ${description}. Balance: ${balanceBefore} -> ${balanceAfter}`);

  return { newBalance: balanceAfter, transaction };
};

/**
 * Preview points redemption for a booking.
 * Returns how much discount the points would provide.
 */
export const previewPointsRedemption = async (
  userId: mongoose.Types.ObjectId | string,
  pointsToRedeem: number,
  bookingAmount: number
): Promise<{
  pointsToRedeem: number;
  discountAmount: number;
  newBalance: number;
  conversionRate: number;
}> => {
  const config = await PointsConfig.getCurrentConfig();

  if (!config.isEnabled) {
    return { pointsToRedeem: 0, discountAmount: 0, newBalance: 0, conversionRate: config.conversionRate };
  }

  const user = await User.findById(userId).select('points pointsExpiry');
  if (!user) {
    throw new Error('User not found');
  }

  const available = user.points || 0;

  // Check expiry
  if (user.pointsExpiry && new Date() > user.pointsExpiry) {
    return { pointsToRedeem: 0, discountAmount: 0, newBalance: 0, conversionRate: config.conversionRate };
  }

  // Cap to what user has
  let redeemable = Math.min(pointsToRedeem, available);

  // Must meet minimum
  if (redeemable < config.minRedemptionPoints) {
    return { pointsToRedeem: 0, discountAmount: 0, newBalance: available, conversionRate: config.conversionRate };
  }

  // Calculate discount value
  let discountAmount = redeemable * config.conversionRate;

  // Don't let discount exceed booking amount (leave at least EUR0.50 for Stripe)
  const maxDiscount = Math.max(0, bookingAmount - 0.50);
  if (discountAmount > maxDiscount) {
    redeemable = Math.floor(maxDiscount / config.conversionRate);
    discountAmount = redeemable * config.conversionRate;
  }

  return {
    pointsToRedeem: redeemable,
    discountAmount: Math.round(discountAmount * 100) / 100,
    newBalance: available - redeemable,
    conversionRate: config.conversionRate
  };
};

/**
 * Expire points for all users whose points have passed the expiry date.
 * Should be called periodically (e.g., daily cron job).
 */
export const expirePoints = async (): Promise<number> => {
  const now = new Date();

  const expiredUsers = await User.find({
    points: { $gt: 0 },
    pointsExpiry: { $lte: now }
  }).select('_id points');

  let count = 0;
  for (const user of expiredUsers) {
    const amount = user.points || 0;
    if (amount <= 0) continue;

    try {
      await User.findByIdAndUpdate(user._id, {
        $set: { points: 0, pointsExpiry: undefined }
      });

      await PointTransaction.create({
        userId: user._id,
        type: 'spend',
        source: 'expiry',
        amount,
        balanceBefore: amount,
        balanceAfter: 0,
        description: 'Points expired'
      });

      count++;
    } catch (err) {
      console.error(`Points: Failed to expire points for user=${user._id}:`, err);
    }
  }

  if (count > 0) {
    console.log(`Points: Expired points for ${count} users`);
  }

  return count;
};

/**
 * Get a user's point transaction history.
 */
export const getPointHistory = async (
  userId: mongoose.Types.ObjectId | string,
  limit: number = 20,
  offset: number = 0
): Promise<{ transactions: any[]; total: number }> => {
  const [transactions, total] = await Promise.all([
    PointTransaction.find({ userId })
      .sort({ createdAt: -1 })
      .skip(offset)
      .limit(limit),
    PointTransaction.countDocuments({ userId })
  ]);

  return { transactions, total };
};

/**
 * Get a user's current points balance and config info.
 */
export const getPointsBalance = async (
  userId: mongoose.Types.ObjectId | string
): Promise<{
  points: number;
  pointsExpiry: Date | null;
  /**
   * Same date as pointsExpiry, under the name the Benefits Program card reads
   * (`points.expiryDate`, client remark 4.3). Without it the card fell back
   * to the possibly stale user record from login.
   */
  expiryDate: Date | null;
  conversionRate: number;
  euroValue: number;
  isExpired: boolean;
  /** FT3 #12: whether points can be redeemed at checkout, and the minimum per redemption. */
  isEnabled: boolean;
  minRedemptionPoints: number;
}> => {
  const [user, config] = await Promise.all([
    User.findById(userId).select('points pointsExpiry'),
    PointsConfig.getCurrentConfig()
  ]);

  if (!user) {
    throw new Error('User not found');
  }

  const points = user.points || 0;
  const isExpired = !!(user.pointsExpiry && new Date() > user.pointsExpiry);
  const activePoints = isExpired ? 0 : points;

  return {
    points: activePoints,
    pointsExpiry: user.pointsExpiry || null,
    expiryDate: user.pointsExpiry || null,
    conversionRate: config.conversionRate,
    euroValue: Math.round(activePoints * config.conversionRate * 100) / 100,
    isExpired,
    isEnabled: config.isEnabled !== false,
    minRedemptionPoints: Math.max(1, Number(config.minRedemptionPoints) || 1),
  };
};

/**
 * FT3 #12 round 3b: wallet points used at checkout leave the wallet when the
 * checkout's PaymentIntent is created, atomically and only while the balance
 * covers them. They were deducted only when the payment-succeeded webhook
 * arrived, and an insufficient balance there was logged and skipped: two
 * checkouts redeeming 100 of 135 points were both charged at the discounted
 * price and the wallet never went down. A reservation is keyed, so a retried
 * checkout never deducts twice, and its release (abandoned, cancelled or
 * superseded checkout) returns the points exactly once.
 */
export const pointsReservationKey = (bookingId: unknown, nonce: string = new mongoose.Types.ObjectId().toString()) =>
  `redeem:${String(bookingId)}:${nonce}`;

const releaseKeyOf = (reservationKey: string) => `${reservationKey}:release`;

const isDuplicateKey = (error: any) => error?.code === 11000;

export const reserveRedemptionPoints = async (params: {
  userId: mongoose.Types.ObjectId | string;
  points: number;
  bookingId: mongoose.Types.ObjectId | string;
  bookingNumber?: string;
  reservationKey: string;
  /**
   * The reservation is made before its checkout's payment record exists. It
   * stays flagged until that record is persisted (markRedemptionReservationBound),
   * so a reservation whose checkout never stored it can be found and returned
   * later (releaseOrphanedRedemptionReservations) even when the immediate
   * release failed.
   */
  pendingCheckout?: boolean;
}): Promise<{ reserved: number; newBalance: number }> => {
  const points = Math.floor(Number(params.points) || 0);
  if (points <= 0) return { reserved: 0, newBalance: 0 };
  const session = await mongoose.startSession();
  try {
    let result: { reserved: number; newBalance: number } = { reserved: 0, newBalance: 0 };
    await session.withTransaction(async () => {
      const existing = await PointTransaction.findOne({ idempotencyKey: params.reservationKey }).session(session);
      if (existing) {
        result = { reserved: existing.amount, newBalance: existing.balanceAfter };
        return;
      }
      const prevUser = await User.findOneAndUpdate(
        { _id: params.userId, points: { $gte: points }, role: { $ne: 'employee' } },
        { $inc: { points: -points } },
        { returnDocument: 'before' as const, session },
      );
      if (!prevUser) {
        const exists = await User.findById(params.userId).select('_id role points').session(session);
        if (!exists) throw new UserFacingError(404, 'User not found', 'NOT_FOUND');
        if (exists.role === 'employee') throw new UserFacingError(400, 'Employees cannot earn or spend points', 'VALIDATION');
        throw new UserFacingError(
          409,
          `Insufficient points: you have ${exists.points || 0} points, this checkout uses ${points}.`,
          'CONFLICT',
        );
      }
      const balanceBefore = prevUser.points || 0;
      const balanceAfter = balanceBefore - points;
      await PointTransaction.create([{
        userId: params.userId,
        type: 'spend' as const,
        source: 'redemption' as const,
        amount: points,
        balanceBefore,
        balanceAfter,
        description: `Points redeemed for booking #${params.bookingNumber || String(params.bookingId)}`,
        relatedBooking: params.bookingId,
        idempotencyKey: params.reservationKey,
        metadata: { reservation: true, ...(params.pendingCheckout ? { checkoutPending: true } : {}) },
      }], { session });
      result = { reserved: points, newBalance: balanceAfter };
    });
    return result;
  } finally {
    await session.endSession();
  }
};

/**
 * Return the points of a checkout that will not be paid. Idempotent per
 * reservation; a missing reservation (nothing was deducted) is a no-op.
 */
export const releaseRedemptionPoints = async (
  reservationKey: string | undefined | null,
  reason: string = 'Checkout not paid',
): Promise<number> => {
  if (!reservationKey) return 0;
  const session = await mongoose.startSession();
  try {
    let released = 0;
    await session.withTransaction(async () => {
      released = 0;
      const reservation = await PointTransaction.findOne({ idempotencyKey: reservationKey, type: 'spend' }).session(session);
      if (!reservation) return;
      const alreadyReleased = await PointTransaction.findOne({ idempotencyKey: releaseKeyOf(reservationKey) }).session(session);
      if (alreadyReleased) return;
      const prevUser = await User.findOneAndUpdate(
        { _id: reservation.userId },
        { $inc: { points: reservation.amount } },
        { returnDocument: 'before' as const, session },
      );
      if (!prevUser) return;
      const balanceBefore = prevUser.points || 0;
      await PointTransaction.create([{
        userId: reservation.userId,
        type: 'earn' as const,
        source: 'redemption' as const,
        amount: reservation.amount,
        balanceBefore,
        balanceAfter: balanceBefore + reservation.amount,
        description: `Points returned: ${reason}`,
        relatedBooking: reservation.relatedBooking,
        idempotencyKey: releaseKeyOf(reservationKey),
        metadata: { releaseOf: reservationKey },
      }], { session });
      released = reservation.amount;
    });
    if (released > 0) console.log(`Points: returned ${released} reserved points (${reservationKey}): ${reason}`);
    return released;
  } catch (error) {
    if (isDuplicateKey(error)) return 0;
    throw error;
  } finally {
    await session.endSession();
  }
};

/** The reservation's checkout stored its key: it is no longer an orphan candidate. */
export const markRedemptionReservationBound = async (reservationKey: string | undefined | null): Promise<void> => {
  if (!reservationKey) return;
  await PointTransaction.updateOne(
    { idempotencyKey: reservationKey, type: 'spend', 'metadata.checkoutPending': true },
    { $unset: { 'metadata.checkoutPending': '' } },
  );
};

/** Release without failing the caller's flow (logged for a later retry). */
export const releaseRedemptionPointsSafely = async (
  reservationKey: string | undefined | null,
  reason: string,
): Promise<void> => {
  try {
    await releaseRedemptionPoints(reservationKey, reason);
  } catch (error: any) {
    console.error(`Points: release of ${reservationKey} failed:`, error?.message || error);
  }
};
