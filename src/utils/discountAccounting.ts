type AmountDiscountComponent = { amount?: number; discountAmount?: never };
type PointsDiscountComponent = { amount?: never; discountAmount?: number };

export type DiscountPayoutInput = {
  originalAmount: number;
  finalAmount: number;
  loyaltyDiscount: AmountDiscountComponent;
  repeatBuyerDiscount: AmountDiscountComponent;
  pointsDiscount: PointsDiscountComponent;
  codeDiscount?: AmountDiscountComponent;
  referralDiscount?: AmountDiscountComponent;
};

const roundToTwo = (value: number): number => Math.round(value * 100) / 100;

/**
 * Allocate a customer-facing, commission-inclusive amount once. Pass the
 * professional's own amount when the customer price was not derived from it
 * as one product (unit prices are rounded to cents per unit), so the payout
 * stays the professional's price and the rounding cents are platform fee.
 *
 * Funding (FT3.2 #25a round 3b, client decision): the repeat-buyer discount is
 * configured by the professional on their own project
 * (`project.repeatBuyerDiscount`), so the professional bears it IN FULL: the
 * payout is their price minus the whole customer-facing repeat-buyer amount,
 * and the platform commission is earned on the undiscounted price. Loyalty
 * (admin LoyaltyConfig), points (admin PointsConfig), discount codes (admin
 * /discount-codes) and referral discounts are platform-funded and come out of
 * the commission only.
 */
export function calculateDiscountedPayouts(
  discount: DiscountPayoutInput,
  commissionPercent: number,
  professionalAmount?: number,
): {
  customerPays: number;
  platformCommission: number;
  professionalPayout: number;
} {
  const commissionMultiplier = 1 + Math.max(0, commissionPercent) / 100;
  const professionalQuotedAmount = roundToTwo(professionalAmount ?? discount.originalAmount / commissionMultiplier);
  const repeatBuyerProfessionalDiscount = roundToTwo(
    Math.min(professionalQuotedAmount, Math.max(0, discount.repeatBuyerDiscount.amount || 0)),
  );
  const professionalBaseAmount = roundToTwo(
    professionalQuotedAmount - repeatBuyerProfessionalDiscount,
  );
  // Commission on the undiscounted price: what is left of the customer's
  // pre-platform-discount price after the professional's (discounted) payout
  // and the professional-funded repeat-buyer discount.
  const platformCommissionOnBase = professionalAmount != null
    ? roundToTwo(Math.max(0, discount.originalAmount - professionalQuotedAmount))
    : roundToTwo((professionalQuotedAmount * Math.max(0, commissionPercent)) / 100);
  const professionalPayout = roundToTwo(professionalBaseAmount);
  const platformAbsorbed = roundToTwo(
    (discount.loyaltyDiscount.amount || 0) +
      (discount.pointsDiscount.discountAmount || 0) +
      (discount.codeDiscount?.amount || 0) + (discount.referralDiscount?.amount || 0),
  );

  return {
    customerPays: discount.finalAmount,
    // Discounts can be larger than the nominal commission. Keep the stored
    // platform fee non-negative; any subsidy is an explicit platform cost,
    // never a negative commission that corrupts payout reporting.
    platformCommission: roundToTwo(Math.max(0, platformCommissionOnBase - platformAbsorbed)),
    professionalPayout,
  };
}
