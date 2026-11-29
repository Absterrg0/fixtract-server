import { describe, expect, it } from "vitest";
import { calculateDiscountedPayouts } from "../../utils/discountAccounting";
import { buildPaymentIntentIdempotencyKey, buildTransferIdempotencyKey, computeGrossBookingAmount } from "../../utils/payment";
import { canRetryTransfer, getTransferStatus, requireProfessionalPayout } from "../../utils/paymentSafety";

describe("calculateDiscountedPayouts", () => {
  it("does not charge the commission twice when originalAmount includes it", () => {
    const result = calculateDiscountedPayouts(
      {
        originalAmount: 120,
        finalAmount: 120,
        loyaltyDiscount: { amount: 0 },
        repeatBuyerDiscount: { amount: 0 },
        pointsDiscount: { discountAmount: 0 },
      },
      20,
    );

    expect(result.customerPays).toBe(120);
    expect(result.professionalPayout).toBe(100);
    expect(result.platformCommission).toBe(20);
  });

  it("lets repeat-buyer discounts reduce the professional payout once", () => {
    const result = calculateDiscountedPayouts(
      {
        originalAmount: 120,
        finalAmount: 108,
        loyaltyDiscount: { amount: 0 },
        repeatBuyerDiscount: { amount: 12 },
        pointsDiscount: { discountAmount: 0 },
      },
      20,
    );

    // FT3.2 #25a: the professional bears the whole (professional-configured)
    // repeat-buyer discount; the commission is earned on the undiscounted
    // price (100 x 20 %).
    expect(result.professionalPayout).toBe(88);
    expect(result.platformCommission).toBe(20);
    expect(result.customerPays).toBe(108);
  });

  it("FT3.2 #25a client case: 25 x 10 at 11.75 %, repeat 13.98 is deducted in full, loyalty/code stay platform-funded", () => {
    const result = calculateDiscountedPayouts(
      {
        originalAmount: 279.5,
        finalAmount: 254.33,
        loyaltyDiscount: { amount: 2.8 },
        repeatBuyerDiscount: { amount: 13.98 },
        pointsDiscount: { discountAmount: 0 },
        codeDiscount: { amount: 8.39 },
      },
      11.75,
      250,
    );
    expect(result.professionalPayout).toBe(236.02);
    // 279.50 - 250 = 29.50 commission, less platform-funded 2.80 + 8.39.
    expect(result.platformCommission).toBe(18.31);
    expect(Math.round((result.professionalPayout + result.platformCommission) * 100) / 100).toBe(254.33);
  });

  it("does not record a negative platform fee when discounts exceed commission", () => {
    const result = calculateDiscountedPayouts(
      {
        originalAmount: 120,
        finalAmount: 80,
        loyaltyDiscount: { amount: 30 },
        repeatBuyerDiscount: { amount: 0 },
        pointsDiscount: { discountAmount: 20 },
      },
      20,
    );
    expect(result.platformCommission).toBe(0);
  });
});

describe("payment safety invariants", () => {
  it("never uses gross customer amounts as a payout fallback", () => {
    expect(() => requireProfessionalPayout({ totalWithVat: 120, amount: 100 })).toThrow(
      /Professional payout is missing/,
    );
  });

  it("recognizes a completed payment with a failed transfer as retryable", () => {
    const payment = { status: "completed", transferStatus: "failed" as const };
    expect(getTransferStatus(payment)).toBe("failed");
    expect(canRetryTransfer(payment)).toBe(true);
  });

  it("does not treat a failed legacy transfer as settled just because an id exists", () => {
    expect(getTransferStatus({ stripeTransferId: "tr_123", metadata: { transferFailed: true } })).toBe("failed");
  });

  it("allows the platform-funded discount on top of the customer net (0 % commission, item 12)", () => {
    // Q1 milestone 2: payout 5,000, Silver loyalty 15.63 funded by the platform, net 4,984.37.
    expect(requireProfessionalPayout({
      professionalPayout: 5000, netAmount: 4984.37, totalWithVat: 6031.09, discount: { loyaltyAmount: 15.63 },
    })).toBe(5000);
    // The repeat-buyer discount is the professional's own: it never raises the ceiling.
    expect(() => requireProfessionalPayout({
      professionalPayout: 950, netAmount: 855, discount: { repeatBuyerAmount: 95 } as any,
    })).toThrow(/exceeds the reconciled customer net/);
    // A payout beyond net + subsidy stays blocked.
    expect(() => requireProfessionalPayout({
      professionalPayout: 5001, netAmount: 4984.37, discount: { loyaltyAmount: 15.63 },
    })).toThrow(/exceeds the reconciled customer net/);
  });

  it("blocks payouts above the reconciled customer amount", () => {
    expect(() => requireProfessionalPayout({ professionalPayout: 101, netAmount: 100 })).toThrow(
      /exceeds the reconciled customer net amount/,
    );
    expect(requireProfessionalPayout({ professionalPayout: 100, netAmount: 100 })).toBe(100);
  });

  it("uses one idempotency key for concurrent identical attempts and a new key after a change", () => {
    const base = {
      bookingId: "booking-1",
      amount: 121,
      currency: "EUR",
      pointsToRedeem: 0,
      discountCode: "SAVE10",
      quoteVersion: 2,
    };
    expect(buildPaymentIntentIdempotencyKey(base)).toBe(buildPaymentIntentIdempotencyKey(base));
    expect(buildPaymentIntentIdempotencyKey(base)).not.toBe(
      buildPaymentIntentIdempotencyKey({ ...base, amount: 122 }),
    );
    expect(buildPaymentIntentIdempotencyKey(base)).not.toBe(
      buildPaymentIntentIdempotencyKey({ ...base, checkoutRevision: 1 }),
    );
  });

  it("reuses a transfer key only for the same transfer payload", () => {
    const base = {
      bookingId: "booking-1",
      amountMinor: 10000,
      currency: "eur",
      destination: "acct_123",
      sourceTransaction: "ch_123",
      attempt: 0,
    };
    expect(buildTransferIdempotencyKey(base)).toBe(buildTransferIdempotencyKey(base));
    expect(buildTransferIdempotencyKey(base)).not.toBe(
      buildTransferIdempotencyKey({ ...base, amountMinor: 9000 }),
    );
    expect(buildTransferIdempotencyKey(base)).not.toBe(
      buildTransferIdempotencyKey({ ...base, attempt: 1 }),
    );
  });
});

describe("checkout amount reconciliation", () => {
  it("does not add selected options twice when a legacy quote stores the computed total", () => {
    expect(computeGrossBookingAmount({
      quote: {
        amount: 576.43,
        breakdown: [{ item: "checkout_snapshot:computed_total", totalPrice: 576.43 }],
      },
      selectedExtraOptions: [{ bookedPrice: 245.15 }],
    }, 0)).toBe(576.43);
  });
});
