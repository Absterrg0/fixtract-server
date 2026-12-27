/**
 * Round 6 D/H: refund and VAT figures for the admin payment oversight list,
 * and an entry for every paid milestone of a milestone booking.
 *
 * Pure functions over a Payment row and its (populated) booking, so the list
 * handler stays one batched read.
 */

import { getTransferStatus } from './paymentSafety';

const money = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;
const num = (value: unknown): number | null => {
  const parsed = Number(value);
  return value != null && Number.isFinite(parsed) ? parsed : null;
};

/** Refund rows that returned cash (legacy rows without a status count). */
export const cashRefunds = (row: any): any[] => (Array.isArray(row?.refunds) ? row.refunds : [])
  .filter((refund: any) => refund && Number(refund.amount) > 0 && !['failed', 'canceled', 'pending', 'requires_action'].includes(refund.status));

export type OversightRefundFigures = {
  /** Cash refunded to the customer on this payment, VAT included (booking and extra-cost refunds). */
  refundedTotal: number;
  /** VAT part of refundedTotal: the recorded split, else pro rata to the charge. */
  refundedVatAmount: number;
};

/** VAT part of one refund: the recorded split, else pro rata to the charge it returned. */
export const refundVatAmount = (refund: any, row: any): number => {
  const recorded = num(refund.vatAmount);
  if (recorded != null) return recorded;
  const amount = Number(refund.amount) || 0;
  if (refund.kind === 'extra_cost') {
    const extraTotal = num(row?.extraCostAmount) ?? 0;
    return extraTotal > 0 ? amount * (num(row?.extraCostVatAmount) ?? 0) / extraTotal : 0;
  }
  const net = num(row?.netAmount) ?? 0;
  const vat = num(row?.vatAmount) ?? 0;
  return net + vat > 0 ? amount * vat / (net + vat) : 0;
};

export const oversightRefundFigures = (row: any): OversightRefundFigures => {
  const refunds = cashRefunds(row);
  return {
    refundedTotal: money(refunds.reduce((sum, refund) => sum + (Number(refund.amount) || 0), 0)),
    refundedVatAmount: money(refunds.reduce((sum, refund) => sum + refundVatAmount(refund, row), 0)),
  };
};

/**
 * Share of a transferred payout that is left after refunds took a part back.
 * Such a refund (source "professional") reverses the transfer in the same
 * proportion as it returns the charge, or all of it when it returns the rest;
 * the recorded payout keeps the full amount. Reversals from before their
 * amount was recorded only have the proportion. The part that came from the
 * platform balance is reversed on its own.
 */
const payoutShareLeft = (row: any, payment: any): number => {
  const total = num(row?.totalWithVat) ?? 0;
  if (!(total > 0)) return 1;
  const paidAt = row?.transferredAt || payment?.transferredAt;
  const takenBack = cashRefunds(row)
    .filter((refund) => refund.source === 'professional' && refund.kind !== 'extra_cost'
      && (!paidAt || new Date(refund.refundedAt).getTime() > new Date(paidAt).getTime()))
    .reduce((sum, refund) => sum + Number(refund.amount), 0);
  const main = num(payment?.transferAmount) ?? 0;
  const recordedLeft = main > 0 ? 1 - (num(payment?.transferReversedAmount) ?? 0) / main : 1;
  const left = Math.max(0, Math.min(1 - takenBack / total, recordedLeft));
  const topUp = num(payment?.balanceTopUpAmount) ?? 0;
  if (!(topUp > 0)) return left;
  return (main * left + Math.max(0, topUp - (num(payment.balanceTopUpReversedAmount) ?? 0))) / (main + topUp);
};

/**
 * What the professional holds of this payment's payout: the net and its VAT.
 * Null while the payout was not transferred, or after it was reversed.
 *
 * The current checkout's transfer is recorded on booking.payment; its net is
 * on the Payment row (`professionalPayoutAfterRefund` when it differs from the
 * agreed share). An earlier milestone's gross and VAT are on the milestone and
 * are lowered by every reversal.
 */
export const payoutWithProfessional = (row: any, booking: any): { net: number; vat: number } | null => {
  const index = typeof row?.milestoneIndex === 'number' ? row.milestoneIndex : null;
  const payment = booking?.payment || {};
  const sameCheckout = row?.stripePaymentIntentId && payment.stripePaymentIntentId
    ? String(row.stripePaymentIntentId) === String(payment.stripePaymentIntentId)
    : index === (typeof payment.milestoneIndex === 'number' ? payment.milestoneIndex : null);
  const recordedNet = num(row?.professionalPayoutAfterRefund) ?? num(row?.professionalPayout) ?? 0;
  if ((sameCheckout && getTransferStatus(payment) === 'succeeded') || (index == null && getTransferStatus(row) === 'succeeded')) {
    const left = payoutShareLeft(row, payment);
    return { net: recordedNet * left, vat: (num(payment.professionalPayoutVat) ?? 0) * left };
  }
  const milestone = index == null ? null : booking?.milestonePayments?.[index];
  if (!milestone?.payoutTransferId || milestone.payoutReversedAt) return null;
  const vat = num(milestone.payoutVat) ?? 0;
  const gross = num(milestone.payoutGross);
  return { net: gross == null ? recordedNet : gross - vat, vat };
};

export type OversightVatFigures = {
  /** VAT the customer paid on this payment and kept paid: charged VAT (booking + paid extra cost) minus refunded VAT. */
  customerVatAmount: number;
  /** VAT on the professional's transferred payouts (self-billed, booking + extra cost); null before the payout. */
  professionalVatAmount: number | null;
  /** customerVatAmount minus professionalVatAmount; null while the professional VAT is unknown. */
  vatDifference: number | null;
};

export const oversightVatFigures = (row: any, booking: any, refunds: OversightRefundFigures): OversightVatFigures => {
  // Extra costs count once they are paid, on both sides.
  const extraPaid = row?.extraCostPaymentSucceeded === true;
  const charged = (num(row?.vatAmount) ?? 0) + (extraPaid ? num(row?.extraCostVatAmount) ?? 0 : 0);
  const customerVatAmount = money(Math.max(0, charged - refunds.refundedVatAmount));
  const payout = payoutWithProfessional(row, booking);
  const extraVat = extraPaid && row?.extraCostTransferStatus === 'succeeded'
    ? num(booking?.payment?.extraCostProfessionalPayoutVat) ?? 0 : 0;
  const professionalVatAmount = payout ? payout.vat + extraVat : null;
  return {
    customerVatAmount,
    professionalVatAmount: professionalVatAmount == null ? null : money(professionalVatAmount),
    vatDifference: professionalVatAmount == null ? null : money(customerVatAmount - professionalVatAmount),
  };
};

/**
 * Entries for paid milestones that have no Payment row (H): the charge is
 * known from the per-payment ledger (or the booking checkout), so the list
 * shows every milestone instead of only the rows that were written. The
 * entry is flagged `ledgerOnly` and carries no provider actions.
 */
export const missingMilestoneEntries = (
  booking: any,
  existingIndexes: Set<number>,
  ledger: any[],
  template: Record<string, any>,
): Record<string, any>[] => {
  const milestones: any[] = Array.isArray(booking?.milestonePayments) ? booking.milestonePayments : [];
  const entries: Record<string, any>[] = [];
  milestones.forEach((milestone, index) => {
    if (milestone?.status !== 'paid' || existingIndexes.has(index)) return;
    const intentId = String(milestone.paidStripePaymentIntentId || milestone.stripePaymentIntentId || '');
    const fromLedger = ledger.find((entry) => intentId && entry.paymentIntentId === intentId)
      || ledger.find((entry) => entry.milestoneIndex === index);
    const current = booking.payment?.milestoneIndex === index ? booking.payment : null;
    const source = fromLedger || current || {};
    entries.push({
      ...template,
      _id: `milestone:${String(booking._id)}:${index}`,
      milestoneIndex: index,
      milestoneTitle: milestone.title || null,
      ledgerOnly: true,
      status: 'completed',
      currency: source.currency || booking.payment?.currency || 'EUR',
      stripePaymentIntentId: intentId || undefined,
      amount: num(source.netAmount) ?? num(milestone.amount) ?? 0,
      netAmount: num(source.netAmount),
      vatAmount: num(source.vatAmount),
      totalWithVat: num(source.totalWithVat),
      platformCommission: num(source.platformCommission),
      professionalPayout: num(source.professionalPayout),
      refunds: [],
      transferStatus: milestone.payoutTransferId && !milestone.payoutReversedAt ? 'succeeded' : 'pending',
      transferredAt: milestone.payoutTransferredAt,
      createdAt: milestone.paidAt || template.createdAt,
    });
  });
  return entries;
};
