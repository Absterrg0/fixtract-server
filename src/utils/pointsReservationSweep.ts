import Booking from '../models/booking';
import CheckoutSession from '../models/checkoutSession';
import PointTransaction from '../models/pointTransaction';
import { markRedemptionReservationBound, releaseRedemptionPoints } from './pointsSystem';

/** Older than any checkout request that could still persist the reservation. */
export const ORPHANED_RESERVATION_AGE_MS = 60 * 60 * 1000;

/**
 * Cron backstop for FT3 #12 round 3b points reservations. Checkout reserves
 * the points before the PaymentIntent exists; when the attempt then fails and
 * its immediate release fails too (or the outcome of the payment write was
 * unknown), the reservation is still flagged `checkoutPending`. This returns
 * the points of every such reservation that no booking or checkout stored,
 * and clears the flag of those that were stored after all.
 *
 * A reservation counts as stored when its booking or checkout still carries
 * the key, or when the booking recorded a points-paying payment after the
 * reservation was made (a later checkout may have replaced the key since).
 */
export const releaseOrphanedRedemptionReservations = async (
  now: Date = new Date(),
  limit = 200,
): Promise<{ checked: number; released: number; bound: number; errors: string[] }> => {
  const result = { checked: 0, released: 0, bound: 0, errors: [] as string[] };
  const candidates = await PointTransaction.find({
    type: 'spend',
    source: 'redemption',
    'metadata.checkoutPending': true,
    createdAt: { $lte: new Date(now.getTime() - ORPHANED_RESERVATION_AGE_MS) },
  }).limit(limit).lean();
  for (const reservation of candidates) {
    result.checked += 1;
    const key = reservation.idempotencyKey;
    if (!key) continue;
    try {
      const stored = Boolean(reservation.relatedBooking) && (
        await Booking.exists({
          _id: reservation.relatedBooking,
          $or: [
            { 'payment.discount.pointsReservationKey': key },
            { paymentDiscountLedger: { $elemMatch: { recordedAt: { $gte: reservation.createdAt }, pointsDiscountAmount: { $gt: 0 } } } },
          ],
        })
        || await CheckoutSession.exists({ _id: reservation.relatedBooking, 'payment.discount.pointsReservationKey': key })
      );
      if (stored) {
        result.bound += 1;
      } else if (await releaseRedemptionPoints(key, 'checkout was never created') > 0) {
        result.released += 1;
      }
      await markRedemptionReservationBound(key);
    } catch (error: any) {
      result.errors.push(`${key}: ${error?.message || error}`);
    }
  }
  return result;
};
