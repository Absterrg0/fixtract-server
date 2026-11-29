/**
 * Commission percent an invoice must use for a booking (FT3-25a / 13B round 3b).
 *
 * The percent the checkout charged (`payment.commissionPercent`) wins: it is
 * read from the live platform setting at checkout, which can differ from the
 * percent recorded on the quote when the quote was created or revised.
 *
 * Quotation bookings record it on the accepted quote's customer totals. A
 * booking checked out directly from a project has no such totals, so the
 * invoice builders read 0 % and treated the customer-facing repeat-buyer
 * discount as the professional's share: the self-bill line came out as
 * payout + customer discount (237.49 + 13.98 = 251.47, printed and sent to
 * Odoo as 25 x 10.06 instead of 25 x 10.00). The checkout now records the
 * percent it charged on `payment.commissionPercent`; older bookings fall back
 * to the extra-cost charge's percent, and only then to the platform setting.
 */
const finitePercent = (value: unknown): number | undefined => {
  if (value == null || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
};

const currentQuoteOf = (booking: any) => {
  const versions = Array.isArray(booking?.quoteVersions) ? booking.quoteVersions : [];
  return versions.find((quote: any) => quote?.version === booking?.currentQuoteVersion)
    || versions[versions.length - 1];
};

/** The commission recorded on the booking itself, or undefined when none was. */
export const recordedBookingCommissionPercent = (booking: any): number | undefined =>
  finitePercent(booking?.payment?.commissionPercent)
  ?? finitePercent(currentQuoteOf(booking)?.customerTotals?.commissionPercent)
  ?? finitePercent(booking?.payment?.extraCostCommissionPercent);

/** Recorded commission, else the loader's value, else the given fallback. */
export const resolveInvoiceCommissionPercent = (booking: any, fallback?: unknown): number =>
  recordedBookingCommissionPercent(booking)
  ?? finitePercent(booking?.__commissionPercent)
  ?? finitePercent(fallback)
  ?? 0;
