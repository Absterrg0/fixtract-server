import { Types } from 'mongoose';
import Booking from '../models/booking';
import Payment from '../models/payment';
import { cashRefunds, payoutShareLeft, professionalPayoutVat, refundVatAmount } from './adminPaymentOversight';
import { getTransferStatus } from './paymentSafety';

/**
 * Revenue figures from the Payment ledger (one row per charge, so every
 * milestone counts). Used by the admin KPI dashboard and its PDF report.
 */
export interface RevenueTotals {
  /** What customers paid, excluding VAT, before refunds. */
  grossRevenue: number;
  /** What the platform keeps of it: its commission, excluding VAT and what refunds returned. */
  platformRevenue: number;
  /** VAT customers paid, minus VAT refunded to them. */
  vatReceived: number;
  /** VAT transferred to professionals with their payouts. */
  vatPaidOut: number;
  /** vatReceived minus vatPaidOut. */
  platformVat: number;
  /** Money returned to customers, including VAT. */
  refundAmount: number;
}

interface RevenuePart {
  receivedAt: Date | null;
  gross: number;
  platform: number;
  vatReceived: number;
  vatPaidOut: number;
}

/** A charge is received from `authorized` on: checkout captures at once and holds the money for the payout. */
const RECEIVED_STATUSES = ['authorized', 'completed', 'partially_refunded', 'refunded', 'disputed'];

const PAYMENT_FIELDS = [
  'booking', 'milestoneIndex', 'status', 'currency', 'amount', 'netAmount', 'vatAmount', 'platformCommission',
  'professionalPayout', 'professionalPayoutAfterRefund', 'refunds', 'refundedAt', 'totalWithVat',
  'transferStatus', 'transferredAt', 'stripeTransferId', 'stripePaymentIntentId', 'metadata',
  'capturedAt', 'authorizedAt', 'createdAt',
  'extraCostAmount', 'extraCostCustomerNetAmount', 'extraCostVatAmount', 'extraCostPlatformCommission',
  'extraCostStatus', 'extraCostPaymentSucceeded', 'extraCostPaidAt', 'extraCostTransferStatus',
  'extraCostProfessionalPayout',
].join(' ');

const BOOKING_FIELDS = [
  'location.country',
  'milestonePayments.payoutTransferId', 'milestonePayments.payoutReversedAt', 'milestonePayments.payoutVat',
  'milestonePayments.payoutGross', 'milestonePayments.payoutReversalFailures',
  'payment.milestoneIndex', 'payment.stripePaymentIntentId', 'payment.transferStatus', 'payment.transferredAt', 'payment.stripeTransferId',
  'payment.professionalPayoutVat', 'payment.extraCostProfessionalPayoutVat',
].join(' ');

const num = (value: unknown): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};
const round2 = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;
const sum = <T>(items: T[], pick: (item: T) => number): number => items.reduce((total, item) => total + pick(item), 0);

const netOfRefunds = (row: any, refunds: any[]): number =>
  sum(refunds, (refund) => num(refund.amount) - refundVatAmount(refund, row));

/**
 * What the professional keeps of this payment's payout, excluding VAT.
 * Before the payout a refund comes out of the professional's share.
 * `professionalPayoutAfterRefund` is written with a payout or an earlier
 * milestone's refund and includes the refunds up to then; a refund taken back
 * from the professional later is not in it.
 */
const payoutLeft = (row: any): number => {
  if (row.professionalPayoutAfterRefund == null) {
    if (getTransferStatus(row) === 'succeeded') return num(row.professionalPayout) * payoutShareLeft(row);
    const refunds = cashRefunds(row).filter((refund) => refund.kind !== 'extra_cost');
    return Math.max(0, num(row.professionalPayout) - netOfRefunds(row, refunds));
  }
  const recorded = num(row.professionalPayoutAfterRefund);
  const refunds = cashRefunds(row).filter((refund) => refund.kind !== 'extra_cost');
  // An earlier milestone's refund writes the share less every refund.
  const afterAllRefunds = Math.max(0, num(row.professionalPayout) - netOfRefunds(row, refunds));
  if (Math.abs(recorded - afterAllRefunds) < 0.02) return recorded + num(row.payoutNotTakenBack);
  const lastPlatformRefund = Math.max(...refunds
    .filter((refund) => refund.source !== 'professional' && refund.refundedAt)
    .map((refund) => new Date(refund.refundedAt).getTime()));
  const writtenAt = row.transferredAt
    ? new Date(row.transferredAt)
    : Number.isFinite(lastPlatformRefund) ? new Date(lastPlatformRefund) : null;
  return recorded * payoutShareLeft(row, writtenAt) + num(row.payoutNotTakenBack);
};

/**
 * Payout, excluding VAT, that Stripe refused to take back for an earlier
 * milestone's refund. After a refund in part, a later final payout holds that
 * amount back from its own VAT: the professional then no longer keeps it, and
 * the recorded VAT is that much too low (`heldBack`).
 */
const refusedReversals = (row: any, booking: any): { kept: number; heldBack: number } => {
  const milestone = typeof row.milestoneIndex === 'number' ? booking?.milestonePayments?.[row.milestoneIndex] : null;
  const final = booking?.payment;
  // A share refunded in full is not in the final payout, which then holds nothing back.
  const heldBackFrom = row.status === 'partially_refunded' && num(row.professionalPayoutAfterRefund) > 0 && final?.transferredAt && getTransferStatus(final) === 'succeeded'
    && num(final.professionalPayoutVat) > 0 ? new Date(final.transferredAt).getTime() : -Infinity;
  const gross = num(milestone?.payoutGross);
  const netShare = gross > 0 ? 1 - num(milestone.payoutVat) / gross : 1;
  const net = (isHeldBack: boolean) => netShare * sum(
    (milestone?.payoutReversalFailures ?? []).filter((failure: any) => (new Date(failure.failedAt).getTime() < heldBackFrom) === isHeldBack),
    (failure: any) => num(failure.amount) / 100,
  );
  return { kept: net(false), heldBack: net(true) };
};

/** The booking charge and, when the customer paid one, the extra-cost charge of a Payment row. */
export const revenueParts = (payment: any, booking: any): RevenuePart[] => {
  const refused = refusedReversals(payment, booking);
  const row = { ...payment, payoutNotTakenBack: refused.kept };
  const refunds = cashRefunds(row);
  const baseRefunds = refunds.filter((refund) => refund.kind !== 'extra_cost');
  const extraRefunds = refunds.filter((refund) => refund.kind === 'extra_cost');
  const refundVat = (items: any[]) => sum(items, (refund) => refundVatAmount(refund, row));

  const receivedAt = row.capturedAt || row.authorizedAt || row.createdAt || null;
  const net = num(row.netAmount ?? row.amount);
  const commission = num(row.platformCommission);
  const refunded = row.status === 'refunded';
  // Units the customer paid but did not use are refunded from this charge.
  const chargeRefunds = row.extraCostPaymentSucceeded === true ? baseRefunds : refunds;
  let platform = refunded ? 0 : commission;
  if (!refunded && chargeRefunds.length > 0) {
    // What is left after the refunds and the professional's payout.
    const kept = net - netOfRefunds(row, chargeRefunds) - payoutLeft(row);
    platform = Math.min(commission, Math.max(0, kept));
  }
  const parts: RevenuePart[] = [{
    receivedAt,
    gross: net,
    platform,
    vatReceived: refunded ? 0 : Math.max(0, num(row.vatAmount) - refundVat(baseRefunds)),
    vatPaidOut: num(professionalPayoutVat(row, booking)) + refused.heldBack,
  }];

  if (row.extraCostPaymentSucceeded === true) {
    const extraRefunded = row.extraCostStatus === 'refunded';
    parts.push({
      receivedAt: row.extraCostPaidAt || receivedAt,
      gross: num(row.extraCostCustomerNetAmount),
      platform: extraRefunded ? 0 : num(row.extraCostPlatformCommission),
      vatReceived: extraRefunded ? 0 : Math.max(0, num(row.extraCostVatAmount) - refundVat(extraRefunds)),
      vatPaidOut: row.extraCostTransferStatus === 'succeeded'
        ? num(booking?.payment?.extraCostProfessionalPayoutVat)
        : 0,
    });
  }
  return parts;
};

const emptyTotals = (): RevenueTotals => ({ grossRevenue: 0, platformRevenue: 0, vatReceived: 0, vatPaidOut: 0, platformVat: 0, refundAmount: 0 });

const addPart = (totals: RevenueTotals, part: RevenuePart): void => {
  totals.grossRevenue += part.gross;
  totals.platformRevenue += part.platform;
  totals.vatReceived += part.vatReceived;
  totals.vatPaidOut += part.vatPaidOut;
};

const roundTotals = (totals: RevenueTotals): RevenueTotals => ({
  grossRevenue: round2(totals.grossRevenue),
  platformRevenue: round2(totals.platformRevenue),
  vatReceived: round2(totals.vatReceived),
  vatPaidOut: round2(totals.vatPaidOut),
  platformVat: round2(totals.vatReceived - totals.vatPaidOut),
  refundAmount: round2(totals.refundAmount),
});

const inRange = (value: unknown, from: Date, to: Date): boolean => {
  if (!value) return false;
  const time = new Date(value as any).getTime();
  return time >= from.getTime() && time <= to.getTime();
};

const receivedRows = (currency: string, extra: Record<string, unknown>) =>
  Payment.find({ status: { $in: RECEIVED_STATUSES }, currency, canceledAt: null, ...extra })
    .select(PAYMENT_FIELDS)
    .lean();

const loadBookings = async (ids: unknown[], match: Record<string, unknown> = {}): Promise<Map<string, any>> => {
  const bookings = await Booking.find({ $and: [{ _id: { $in: ids } }, match] }).select(BOOKING_FIELDS).lean();
  return new Map(bookings.map((booking: any) => [String(booking._id), booking]));
};

/**
 * Totals of the payments received in the period. A refund and a payout are
 * booked on the payment they belong to, also when they happened later.
 * `refundAmount` is the money returned in the period, including VAT.
 */
export async function loadRevenueInRange(query: {
  from: Date;
  to: Date;
  currency: string;
  /** Extra booking filter, for example the country. */
  bookingMatch?: Record<string, unknown>;
}): Promise<RevenueTotals> {
  const { from, to, currency, bookingMatch } = query;
  const range = { $gte: from, $lte: to };
  const rows: any[] = await receivedRows(currency, {
    $or: [
      { capturedAt: range },
      { capturedAt: null, authorizedAt: range },
      { capturedAt: null, authorizedAt: null, createdAt: range },
      { extraCostPaidAt: range },
      { 'refunds.refundedAt': range },
      { refundedAt: range },
    ],
  });
  const bookings = await loadBookings(rows.map((row) => row.booking), bookingMatch);
  const filtered = Boolean(bookingMatch && Object.keys(bookingMatch).length > 0);
  const totals = emptyTotals();
  for (const row of rows) {
    const booking = bookings.get(String(row.booking));
    if (filtered && !booking) continue;
    for (const part of revenueParts(row, booking)) {
      if (inRange(part.receivedAt, from, to)) addPart(totals, part);
    }
    totals.refundAmount += refundedInRange(row, from, to);
  }
  return roundTotals(totals);
}

/** Money returned on this payment within the period (null: any time), including VAT. */
export const refundedInRange = (row: any, from: Date | null, to: Date | null): number => {
  const inPeriod = (date: unknown) => {
    if (!from && !to) return true;
    const time = date ? new Date(date as any).getTime() : NaN;
    return time >= (from?.getTime() ?? -Infinity) && time <= (to?.getTime() ?? Infinity);
  };
  const refunds = cashRefunds(row);
  if (refunds.length === 0) {
    // Refunds from before the refund ledger only left a status and a date.
    return row.status === 'refunded' && inPeriod(row.refundedAt) ? num(row.totalWithVat ?? row.amount) : 0;
  }
  return sum(refunds, (refund) => (inPeriod(refund.refundedAt || row.refundedAt) ? num(refund.amount) : 0));
};

/** Totals of all payments of the given bookings, per booking id. */
export async function loadRevenueByBooking(
  bookingIds: Types.ObjectId[],
  currency: string
): Promise<Map<string, RevenueTotals>> {
  const totals = new Map<string, RevenueTotals>();
  if (bookingIds.length === 0) return totals;
  const rows: any[] = await receivedRows(currency, { booking: { $in: bookingIds } });
  const bookings = await loadBookings(rows.map((row) => row.booking));
  for (const row of rows) {
    const key = String(row.booking);
    if (!totals.has(key)) totals.set(key, emptyTotals());
    const entry = totals.get(key)!;
    for (const part of revenueParts(row, bookings.get(key))) addPart(entry, part);
    entry.refundAmount += refundedInRange(row, null, null);
  }
  return totals;
}

/** Sum of the given bookings out of `loadRevenueByBooking`. */
export const sumRevenue = (byBooking: Map<string, RevenueTotals>, bookingIds: unknown[]): RevenueTotals => {
  const totals = emptyTotals();
  for (const id of bookingIds) {
    const entry = byBooking.get(String(id));
    if (!entry) continue;
    totals.grossRevenue += entry.grossRevenue;
    totals.platformRevenue += entry.platformRevenue;
    totals.vatReceived += entry.vatReceived;
    totals.vatPaidOut += entry.vatPaidOut;
    totals.refundAmount += entry.refundAmount;
  }
  return roundTotals(totals);
};

/** What one payment brought the professional: their transferred payouts, excluding VAT. */
export const professionalEarnings = (row: any): { receivedAt: Date | null; gross: number; net: number } => {
  const settled = ['completed', 'partially_refunded'].includes(row.status) && getTransferStatus(row) === 'succeeded';
  const extraSettled = settled && row.extraCostPaymentSucceeded === true && row.extraCostTransferStatus === 'succeeded'
    && row.extraCostStatus !== 'refunded';
  return {
    receivedAt: row.capturedAt || row.authorizedAt || row.createdAt || null,
    gross: (settled ? num(row.netAmount ?? row.amount) : 0) + (extraSettled ? num(row.extraCostCustomerNetAmount) : 0),
    // A refund in full leaves only what Stripe refused to take back.
    net: (settled ? payoutLeft(row) : row.status === 'refunded' ? num(row.payoutNotTakenBack) : 0)
      + (extraSettled ? num(row.extraCostProfessionalPayout) : 0),
  };
};

/** Received payments of one professional, for `professionalEarnings`. */
export const loadProfessionalPayments = async (professional: Types.ObjectId): Promise<any[]> => {
  const rows: any[] = await Payment.find({ professional, status: { $in: RECEIVED_STATUSES }, canceledAt: null })
    .select(PAYMENT_FIELDS)
    .lean();
  const refundedMilestones = rows.filter((row) => ['partially_refunded', 'refunded'].includes(row.status) && typeof row.milestoneIndex === 'number');
  if (refundedMilestones.length === 0) return rows;
  const bookings = await loadBookings(refundedMilestones.map((row) => row.booking));
  return rows.map((row) => ({ ...row, payoutNotTakenBack: refusedReversals(row, bookings.get(String(row.booking))).kept }));
};
