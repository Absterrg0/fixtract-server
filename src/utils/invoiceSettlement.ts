/**
 * Whether the money behind an invoice has already moved through Stripe, so
 * e-invoices can state it as prepaid instead of asking for a bank transfer.
 * - Customer invoice (FIX): the customer paid at checkout and, when extra
 *   costs were charged, paid those too.
 * - Supplier self-bill (SUP): the platform transferred the payout (and the
 *   extra-cost payout) to the professional.
 */
const CAPTURED_PAYMENT_STATUSES = new Set(["completed", "partially_refunded", "refunded"]);

/**
 * The customer's checkout money has moved: a captured status, or a charge that
 * succeeded and still waits for the payout ("authorized" with a capture/charge
 * recorded). The payout to the professional is not the customer's payment.
 */
const isCustomerChargeCaptured = (payment: any): boolean =>
  CAPTURED_PAYMENT_STATUSES.has(String(payment?.status || ""))
  || (payment?.status === "authorized" && Boolean(payment?.capturedAt || payment?.stripeChargeId));

// An admin-resolved total is authoritative: extra costs declined to 0 in a
// dispute (13B round 3b) leave nothing to charge or pay out, although the
// requested lines stay on the booking.
const hasChargedExtraCosts = (booking: any): boolean => {
  const resolved = booking?.extraCostTotal;
  if (resolved != null && Number.isFinite(Number(resolved))) return Number(resolved) > 0;
  return (booking?.extraCosts || []).reduce((sum: number, cost: any) => sum + (Number(cost?.amount) || 0), 0) > 0;
};

export const isInvoiceSettled = (booking: any, side: "customer" | "supplier"): boolean => {
  const payment = booking?.payment || {};
  if (side === "supplier") {
    if (payment.transferStatus !== "succeeded") return false;
    return !hasChargedExtraCosts(booking) || payment.extraCostTransferStatus === "succeeded";
  }
  if (!isCustomerChargeCaptured(payment)) return false;
  return !hasChargedExtraCosts(booking)
    || payment.extraCostStatus === "succeeded"
    || payment.extraCostPaymentSucceeded === true;
};

const money = (value: unknown): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : 0;
};

/**
 * What has already been paid on an invoice through Stripe, capped at its
 * total, and whether that covers it. One rule for the PDF, the UBL and the
 * Odoo payment.
 * - Customer: the VAT-inclusive checkout charge, plus the extra-cost charge
 *   once paid. Milestone bookings charge in parts, so they only count once
 *   settled.
 * - Supplier self-bill: what was transferred to the professional, including
 *   the supplier VAT the transfers carry (13B round 3b).
 */
export const getInvoicePayment = (
  booking: any,
  side: "customer" | "supplier",
  invoiceTotal: number,
): { paidAmount: number; settled: boolean } => {
  const total = Math.abs(money(invoiceTotal));
  const payment = booking?.payment || {};
  if (side === "supplier") {
    if (payment.transferStatus !== "succeeded") return { paidAmount: 0, settled: false };
    // 13B / 25a / 19D round 3b: the transfers carry the supplier VAT and
    // cover every paid milestone; the recorded gross is what actually moved.
    // Older payouts carried the price of the last checkout only.
    const serviceGross = payment.payoutTransferredGross != null && Number.isFinite(Number(payment.payoutTransferredGross))
      ? money(payment.payoutTransferredGross)
      : money(payment.professionalPayout) + money(payment.professionalPayoutVat);
    const extraGross = payment.extraCostTransferStatus === "succeeded"
      ? money(payment.extraCostProfessionalPayout) + money(payment.extraCostProfessionalPayoutVat)
      : 0;
    const paidOut = serviceGross + extraGross;
    const paidAmount = Math.min(total, money(paidOut));
    return { paidAmount, settled: isInvoiceSettled(booking, side) && paidAmount >= total - 0.005 };
  }
  if (isInvoiceSettled(booking, side)) return { paidAmount: total, settled: true };
  if (Array.isArray(booking?.milestonePayments) && booking.milestonePayments.length > 0) {
    return { paidAmount: 0, settled: false };
  }
  if (!isCustomerChargeCaptured(payment)) return { paidAmount: 0, settled: false };
  return { paidAmount: Math.min(total, money(payment.totalWithVat)), settled: false };
};
