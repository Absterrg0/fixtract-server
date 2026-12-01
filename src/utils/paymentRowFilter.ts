/**
 * The Payment ledger row of the checkout `booking.payment` describes.
 *
 * The schema keeps one row per milestone ({ booking, milestoneIndex } is
 * unique) and one row for a non-milestone booking, but every writer used to
 * match on `{ booking }` alone: each milestone checkout overwrote the previous
 * milestone's row (FT3-19D round 3b). The booking details then listed only the
 * last milestone payment, warned that the other milestone rows were missing,
 * and invoices/payouts saw a single milestone.
 */
export const paymentRowFilter = (booking: any): { booking: any; milestoneIndex: number | null } => {
  const index = booking?.payment?.milestoneIndex;
  return {
    booking: booking?._id,
    milestoneIndex: Number.isInteger(index) && index >= 0 ? index : null,
  };
};
