import { stripe } from '../services/stripe';
import { getReferralReservationToken, releaseReferralReservation } from './referralDiscount';
import { releaseRedemptionPoints } from './pointsSystem';

/** Terminal booking paths must confirm that an outstanding checkout cannot
 * settle before making its unconsumed benefit available to another booking.
 * Failed cancellation deliberately retains the reservation for a safe retry. */
export async function releaseUnpaidReferral(booking: {
  _id: { toString(): string };
  payment?: { status?: string; stripePaymentIntentId?: string; discount?: { referralReservationToken?: string; pointsReservationKey?: string } };
  milestonePayments?: ReadonlyArray<{ status?: string }>;
}): Promise<void> {
  // A paid milestone consumed the referral benefit; a later milestone's
  // pending checkout must still be stopped and its reserved points returned.
  const milestonePaid = Boolean(booking.milestonePayments?.some(milestone => milestone.status === 'paid'));
  if (booking.payment && !['pending', 'failed'].includes(booking.payment.status || '')) return;
  const intentId = booking.payment?.stripePaymentIntentId;
  if (milestonePaid && !intentId) return;
  if (intentId) {
    const intent = await stripe.paymentIntents.retrieve(intentId);
    if (intent.status !== 'canceled') {
      if (!['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(intent.status)) return;
      const cancelled = await stripe.paymentIntents.cancel(intentId);
      if (cancelled.status !== 'canceled') return;
    }
  }
  if (!milestonePaid) {
    const token = intentId
      ? booking.payment?.discount?.referralReservationToken
      : await getReferralReservationToken(booking._id.toString());
    await releaseReferralReservation(booking._id.toString(), token);
  }
  // FT3 #12 round 3b: the unpaid checkout's reserved points go back too.
  await releaseRedemptionPoints(booking.payment?.discount?.pointsReservationKey, 'booking ended before payment');
}

/** Post-persist cleanup must not prevent the terminal flow from completing. */
export async function releaseUnpaidReferralSafely(
  booking: Parameters<typeof releaseUnpaidReferral>[0],
  context: string,
): Promise<void> {
  try {
    await releaseUnpaidReferral(booking);
  } catch (error) {
    // Stripe failure leaves the reservation bound, so release can be retried.
    // Do not log provider payloads or the reservation token.
    console.error('Referral release failed after terminal booking update', {
      bookingId: booking._id.toString(),
      context,
      errorType: error instanceof Error ? error.name : typeof error,
    });
  }
}
