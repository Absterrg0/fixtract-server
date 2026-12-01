import { describe, expect, it } from 'vitest';
import { recordedBookingCommissionPercent, resolveInvoiceCommissionPercent } from '../../utils/invoiceCommission';

describe('recordedBookingCommissionPercent', () => {
  const quoteBooking = (paymentPercent?: number) => ({
    currentQuoteVersion: 2,
    quoteVersions: [
      { version: 1, customerTotals: { commissionPercent: 5 } },
      { version: 2, customerTotals: { commissionPercent: 10 } },
    ],
    payment: paymentPercent == null ? {} : { commissionPercent: paymentPercent },
  });

  it('uses the percent the checkout charged over the percent recorded on the quote', () => {
    // The platform rate went from 10 % (quote) to 12 % before checkout.
    expect(recordedBookingCommissionPercent(quoteBooking(12))).toBe(12);
    expect(resolveInvoiceCommissionPercent(quoteBooking(12), 15)).toBe(12);
  });

  it('falls back to the current quote percent when no payment percent was recorded', () => {
    expect(recordedBookingCommissionPercent(quoteBooking())).toBe(10);
  });

  it('keeps 0 % as a recorded charge percent', () => {
    expect(recordedBookingCommissionPercent(quoteBooking(0))).toBe(0);
  });

  it('falls back to the extra-cost percent, then the loader value, then the fallback', () => {
    expect(recordedBookingCommissionPercent({ payment: { extraCostCommissionPercent: 8 } })).toBe(8);
    expect(resolveInvoiceCommissionPercent({ __commissionPercent: 7 }, 9)).toBe(7);
    expect(resolveInvoiceCommissionPercent({}, 9)).toBe(9);
  });
});
