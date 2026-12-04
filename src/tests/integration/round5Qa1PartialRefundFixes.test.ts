import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Round 5, QA1 staging failures of the partial-refund work, on real Mongo.
 * Stripe and notifications are stand-ins; no provider is called.
 *
 * - F1: the remainder payout after a partial refund is checked against what
 *   is LEFT of the charge (its refunds deducted), not its original amount; a
 *   payout above it is funded from the platform balance; converted amounts
 *   are rounded down so a cent can never go over.
 * - F2: a failed remainder payout keeps "partially_refunded", the daily retry
 *   finds it again, and the admin can release it.
 * - F3: the refund offer is cash incl. VAT, capped at the professional's
 *   share incl. VAT (direct booking: 21 % VAT case; milestones: the QA1
 *   example; reverse charge: BK-150 unchanged).
 * - N6: a reopened milestone's never-paid PaymentIntent is cancelled.
 */

vi.hoisted(() => {
  process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_round5_qa1';
  process.env.STRIPE_PLATFORM_COMMISSION_PERCENT = '0';
});

const stripeMocks = vi.hoisted(() => ({
  intentRetrieve: vi.fn(),
  intentCancel: vi.fn(),
  chargeRetrieve: vi.fn(),
  balanceRetrieve: vi.fn(),
  transferCreate: vi.fn(),
  refundCreate: vi.fn(),
  refundList: vi.fn(),
  constructEvent: vi.fn(),
  supplierVat: { rate: 0, reverseCharge: true } as { rate: number; reverseCharge: boolean },
}));

vi.mock('../../services/stripe', () => ({
  stripe: {
    paymentIntents: { create: vi.fn(), retrieve: stripeMocks.intentRetrieve, cancel: stripeMocks.intentCancel, update: vi.fn() },
    charges: { retrieve: stripeMocks.chargeRetrieve },
    balanceTransactions: { retrieve: stripeMocks.balanceRetrieve },
    transfers: { create: stripeMocks.transferCreate, createReversal: vi.fn() },
    refunds: { create: stripeMocks.refundCreate, list: stripeMocks.refundList },
    webhooks: { constructEvent: stripeMocks.constructEvent },
  },
  STRIPE_CONFIG: {
    environment: 'test',
    defaultCurrency: 'EUR',
    supportedCurrencies: ['EUR', 'USD', 'GBP', 'CAD', 'AUD'],
    commissionPercent: 0,
    webhookSecret: 'whsec_test',
    frontendUrl: 'http://localhost:3000',
  },
}));
vi.mock('../../utils/notifications/notify', () => ({ notify: vi.fn(async () => ({})), notifyAsync: vi.fn() }));
vi.mock('../../utils/notifications/bookingPaymentNotify', () => ({ notifyBookingPaymentConfirmed: vi.fn(async () => undefined) }));
vi.mock('../../utils/notifications/notifyBookingCancelledAndRefunded', () => ({ notifyBookingCancelledAndRefunded: vi.fn() }));
vi.mock('../../services/invoiceArtifacts', () => ({
  CREDIT_GENERATION_CLAIM_TTL_MS: 900000,
  ensurePartialRefundCreditArtifacts: vi.fn(async () => 'generate'),
  ensureBookingInvoiceArtifacts: vi.fn(async () => undefined),
}));
vi.mock('../../utils/supplierPayoutVat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/supplierPayoutVat')>();
  return { ...actual, resolveSupplierPayoutVatRate: async () => ({ ...stripeMocks.supplierVat }) };
});

import Booking from '../../models/booking';
import Payment from '../../models/payment';
import User from '../../models/user';
import PlatformSettings from '../../models/platformSettings';
import CancellationRequest from '../../models/cancellationRequest';
import { captureAndTransferPayment } from '../../handlers/Stripe/payment';
import { capturePayment } from '../../handlers/Admin/payments';
import { payOutPartialRefundRemainder, retryPendingRefundInvoices } from '../../utils/refundFinalization';
import { reconcileMilestonePayments } from '../../utils/milestonePaymentReconcile';
import { handleWebhook } from '../../handlers/Stripe/webhooks';
import StripeEvent from '../../models/stripeEvent';
import {
  customerRespondToCounterOffer,
  maxRefundOffer,
  professionalRespondToCancellation,
} from '../../handlers/Booking/refundNegotiation';

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = testUri && /test/i.test(testUri) ? describe : describe.skip;

const response = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = vi.fn((code: number) => { res.statusCode = code; return res; });
  res.json = vi.fn((body: any) => { res.body = body; return res; });
  return res;
};

const location = { type: 'Point', coordinates: [4.35, 50.85], address: 'Meidoorn 8', city: 'Mortsel', postalCode: '2640', country: 'BE' };

/** A charge as Stripe returns it with its balance transaction expanded. */
const stripeCharge = (id: string, opts: { amount: number; settled?: number; settledCurrency?: string; refunded?: number }) => ({
  id,
  amount: opts.amount,
  amount_refunded: opts.refunded || 0,
  currency: 'eur',
  balance_transaction: { id: `txn_${id}`, amount: opts.settled ?? opts.amount, currency: opts.settledCurrency || 'eur' },
});

let customerId: Types.ObjectId;
let professionalId: Types.ObjectId;
/** Refunds per charge id, as `stripe.refunds.list({ charge })` lists them. */
let chargeRefunds: Record<string, any[]> = {};
let charges: Record<string, any> = {};

const insertBooking = async (doc: Record<string, any>) => {
  const id = new Types.ObjectId();
  await Booking.collection.insertOne({
    _id: id,
    bookingNumber: `BK-QA1-${String(id).slice(-6)}`,
    bookingType: 'professional',
    customer: customerId,
    professional: professionalId,
    location,
    vatDecision: { action: 'standard_rate', country: 'BE', standardRate: 21, appliedRate: 21, reverseCharge: false },
    rfqData: { serviceType: 'Kitchen works', description: 'QA r5 kitchen works' },
    createdAt: new Date(),
    updatedAt: new Date(),
    ...doc,
  } as any);
  return id;
};

const paymentRow = (bookingId: Types.ObjectId, fields: Record<string, any>) => Payment.collection.insertOne({
  booking: bookingId, customer: customerId, professional: professionalId, milestoneIndex: null, currency: 'EUR', method: 'card',
  ...fields,
} as any);

/**
 * BK-2026-000085 on staging: €1,815 charged (1500 + 21 %, 0 % commission),
 * settled as $1,965.30, €500 refunded ($541.41). The professional (21 %
 * VAT) is owed 1500 - 413.22 = 1086.78 + 21 % = €1,315.00.
 */
const seedBk085 = async (overrides: Record<string, any> = {}) => {
  stripeMocks.supplierVat = { rate: 21, reverseCharge: false };
  const id = await insertBooking({
    status: 'cancelled',
    quote: { amount: 1500, currency: 'EUR', description: 'QA r5 kitchen works' },
    payment: {
      status: 'partially_refunded', currency: 'EUR', stripePaymentIntentId: 'pi_85', stripeChargeId: 'ch_85',
      amount: 1500, netAmount: 1500, vatAmount: 315, vatRate: 21, totalWithVat: 1815, reverseCharge: false,
      platformCommission: 0, professionalPayout: 1500, transferStatus: 'pending',
      refundAmount: 500, refundedAt: new Date(Date.now() - 60 * 60 * 1000), refundReason: 'Customer accepted negotiated refund',
      discount: { totalDiscount: 0, originalAmount: 1500 },
      ...overrides,
    },
  });
  await paymentRow(id, {
    status: overrides.status || 'partially_refunded', stripePaymentIntentId: 'pi_85', stripeChargeId: 'ch_85',
    amount: 1500, netAmount: 1500, vatAmount: 315, vatRate: 21, totalWithVat: 1815, reverseCharge: false,
    platformCommission: 0, professionalPayout: 1500, transferStatus: overrides.transferStatus || 'pending',
    refunds: [{ amount: 500, netAmount: 413.22, vatAmount: 86.78, kind: 'booking', refundId: 're_85', status: 'succeeded', refundedAt: new Date() }],
  });
  charges.ch_85 = stripeCharge('ch_85', { amount: 181500, settled: 196530, settledCurrency: 'usd', refunded: 50000 });
  chargeRefunds.ch_85 = [{ id: 're_85', amount: 50000, status: 'succeeded', balance_transaction: { id: 'txn_re_85', amount: -54141, currency: 'usd' } }];
  return id;
};

/**
 * BK-2026-000084 on staging (EUR settlement for readability): €1,724.25
 * charged (1425 after the Gold discount of 75, + 21 %), €500 refunded, so
 * €1,224.25 is left; the professional is owed 1500 - 413.22 + 21 % = €1,315.
 */
const seedBk084 = async () => {
  stripeMocks.supplierVat = { rate: 21, reverseCharge: false };
  const id = await insertBooking({
    status: 'cancelled',
    quote: { amount: 1500, currency: 'EUR', description: 'QA r5 kitchen works' },
    payment: {
      status: 'partially_refunded', currency: 'EUR', stripePaymentIntentId: 'pi_84', stripeChargeId: 'ch_84',
      amount: 1425, netAmount: 1425, vatAmount: 299.25, vatRate: 21, totalWithVat: 1724.25, reverseCharge: false,
      platformCommission: 0, professionalPayout: 1500, transferStatus: 'pending',
      refundAmount: 500, refundedAt: new Date(Date.now() - 60 * 60 * 1000), refundReason: 'Customer accepted negotiated refund',
      discount: { loyaltyAmount: 75, totalDiscount: 75, originalAmount: 1500 },
    },
  });
  await paymentRow(id, {
    status: 'partially_refunded', stripePaymentIntentId: 'pi_84', stripeChargeId: 'ch_84',
    amount: 1425, netAmount: 1425, vatAmount: 299.25, vatRate: 21, totalWithVat: 1724.25, reverseCharge: false,
    platformCommission: 0, professionalPayout: 1500, transferStatus: 'pending',
    refunds: [{ amount: 500, netAmount: 413.22, vatAmount: 86.78, kind: 'booking', refundId: 're_84', status: 'succeeded', refundedAt: new Date() }],
  });
  charges.ch_84 = stripeCharge('ch_84', { amount: 172425, refunded: 50000 });
  chargeRefunds.ch_84 = [{ id: 're_84', amount: 50000, status: 'succeeded', balance_transaction: { amount: -50000, currency: 'eur' } }];
  return id;
};

/** BK-150 of the client: reverse charge, Gold loyalty, 375 for the professional. */
const seedBk150 = async () => {
  const id = await insertBooking({
    status: 'in_progress',
    quote: { amount: 375, currency: 'EUR', description: 'Paint the Interior Walls at a Fixed Price' },
    vatDecision: { action: 'standard_rate', country: 'BE', standardRate: 21, appliedRate: 0, reverseCharge: true },
    payment: {
      status: 'authorized', currency: 'EUR', stripePaymentIntentId: 'pi_bk150', stripeChargeId: 'ch_bk150',
      amount: 410.68, netAmount: 410.68, vatAmount: 0, vatRate: 0, totalWithVat: 410.68, reverseCharge: true,
      platformCommission: 35.68, professionalPayout: 375, transferStatus: 'pending',
      discount: { loyaltyAmount: 8.38, totalDiscount: 8.38, originalAmount: 419.06 },
    },
  });
  await paymentRow(id, {
    status: 'authorized', stripePaymentIntentId: 'pi_bk150', stripeChargeId: 'ch_bk150',
    amount: 410.68, netAmount: 410.68, vatAmount: 0, vatRate: 0, totalWithVat: 410.68, reverseCharge: true,
    platformCommission: 35.68, professionalPayout: 375, transferStatus: 'pending', refunds: [],
  });
  charges.ch_bk150 = stripeCharge('ch_bk150', { amount: 41068 });
  return id;
};

const counterAndAccept = async (id: Types.ObjectId, amount: number) => {
  await CancellationRequest.create({ booking: id, requestedBy: customerId, requestedRole: 'customer', status: 'pending', reason: 'QA r5 change of plans' });
  const counter = response();
  await professionalRespondToCancellation({ user: { _id: professionalId }, params: { bookingId: String(id) }, body: { decision: 'counter', amount } } as any, counter);
  const accepted = response();
  if (counter.statusCode === 200) {
    await customerRespondToCounterOffer({ user: { _id: customerId }, params: { bookingId: String(id) }, body: { decision: 'accept' } } as any, accepted);
  }
  return { counter, accepted };
};

describeDb('round 5 QA1: partial refund payouts and refund offers (disposable Mongo)', () => {
  beforeAll(async () => {
    await mongoose.connect(testUri!, { dbName: `r5_qa1_${process.pid}_${Date.now().toString(36)}` });
    await Promise.all([Payment.syncIndexes(), StripeEvent.syncIndexes()]);
    await PlatformSettings.getCurrentConfig();
    await PlatformSettings.updateOne({}, { $set: { commissionPercent: 0 } });
    customerId = new Types.ObjectId();
    professionalId = new Types.ObjectId();
    await User.collection.insertMany([
      { _id: customerId, role: 'customer', name: 'QA r5 Customer', email: `c-${customerId}@qa1.test`, location },
      { _id: professionalId, role: 'professional', name: 'Sophie', email: `p-${professionalId}@qa1.test`,
        stripe: { accountId: 'acct_qa1', chargesEnabled: true, payoutsEnabled: true },
        businessInfo: { companyName: 'Sophie Renovations', country: 'BE', vatNumber: 'BE1001343569' } },
    ] as any[]);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    stripeMocks.supplierVat = { rate: 0, reverseCharge: true };
    chargeRefunds = {};
    charges = {};
    await Promise.all([Booking.collection.deleteMany({}), Payment.collection.deleteMany({}), CancellationRequest.collection.deleteMany({})]);
    let transfers = 0;
    stripeMocks.transferCreate.mockImplementation(async (params: any) => {
      transfers += 1;
      return { id: `tr_${transfers}`, destination_payment: `py_${transfers}`, amount: params.amount };
    });
    stripeMocks.chargeRetrieve.mockImplementation(async (id: string) => {
      if (!charges[id]) throw new Error(`unknown charge ${id}`);
      return charges[id];
    });
    stripeMocks.refundList.mockImplementation(async (params: any) => ({
      data: params?.charge ? chargeRefunds[params.charge] || [] : [],
      has_more: false,
    }));
    let refunds = 0;
    stripeMocks.refundCreate.mockImplementation(async (params: any) => {
      refunds += 1;
      return { id: `re_${refunds}`, amount: params.amount, status: 'succeeded', created: Math.floor(Date.now() / 1000) };
    });
    stripeMocks.intentCancel.mockImplementation(async (id: string) => ({ id, status: 'canceled' }));
  });

  // ── F1 ─────────────────────────────────────────────────────────────────────
  it('F1: a remainder payout above what is left of the refunded charge is funded from the platform balance', async () => {
    const id = await seedBk084();
    await payOutPartialRefundRemainder(String(id));
    expect(stripeMocks.refundList).toHaveBeenCalledWith(expect.objectContaining({ charge: 'ch_84' }));
    expect(stripeMocks.transferCreate).toHaveBeenCalledTimes(1);
    const [params] = stripeMocks.transferCreate.mock.calls[0];
    // 1315.00 > 1724.25 - 500 = 1224.25 left (the loyalty discount is
    // platform-funded). Before: compared with the original 1724.25 and sent
    // with source_transaction, which Stripe rejected.
    expect(params).toMatchObject({ amount: 131500, currency: 'eur', destination: 'acct_qa1' });
    expect(params.source_transaction).toBeUndefined();
    const stored: any = await Booking.findById(id).lean();
    expect(stored.payment).toMatchObject({ status: 'partially_refunded', transferStatus: 'succeeded', transferAmount: 131500, payoutTransferredGross: 1315 });
    // N4: the record carries the adjusted payout next to the original one.
    const row: any = await Payment.findOne({ booking: id }).lean();
    expect(row).toMatchObject({ status: 'partially_refunded', professionalPayout: 1500, professionalPayoutAfterRefund: 1086.78, transferAmount: 131500 });
  });

  it('F1: BK-085: the converted payout is rounded down and fits exactly in what is left of the charge', async () => {
    const id = await seedBk085();
    await payOutPartialRefundRemainder(String(id));
    // 196530 x 1315 / 1815 = 142389.50. Math.round gave 142390, one cent
    // more than the 196530 - 54141 = 142389 left after the refund.
    expect(stripeMocks.transferCreate.mock.calls[0][0]).toMatchObject({ amount: 142389, currency: 'usd', source_transaction: 'ch_85' });
  });

  it('F1: a payout that still fits in the refunded charge stays tied to it', async () => {
    const id = await seedBk150();
    await Booking.updateOne({ _id: id }, { $set: {
      status: 'cancelled', 'payment.status': 'partially_refunded', 'payment.refundAmount': 250,
      'payment.refundedAt': new Date(Date.now() - 60 * 60 * 1000),
    } });
    await Payment.updateOne({ booking: id }, { $set: { status: 'partially_refunded',
      refunds: [{ amount: 250, kind: 'booking', refundId: 're_bk150', status: 'succeeded', refundedAt: new Date() }] } });
    charges.ch_bk150 = stripeCharge('ch_bk150', { amount: 41068, refunded: 25000 });
    chargeRefunds.ch_bk150 = [{ id: 're_bk150', amount: 25000, status: 'succeeded', balance_transaction: { amount: -25000 } }];
    await payOutPartialRefundRemainder(String(id));
    // 41068 - 25000 = 16068 left; 12500 fits.
    expect(stripeMocks.transferCreate.mock.calls[0][0]).toMatchObject({ amount: 12500, currency: 'eur', source_transaction: 'ch_bk150' });
  });

  it('F1: without a refund balance transaction the refund is converted at the charge rate, rounded up', async () => {
    const id = await seedBk085();
    // The refund has no balance transaction yet: 50000 x 196530 / 181500 =
    // 54140.77 -> 54141 refunded (never under-counted), 142389 left.
    chargeRefunds.ch_85 = [{ id: 're_85', amount: 50000, status: 'pending', balance_transaction: null }];
    await payOutPartialRefundRemainder(String(id));
    expect(stripeMocks.transferCreate.mock.calls[0][0]).toMatchObject({ amount: 142389, source_transaction: 'ch_85' });

    // With one more cent refunded than the payout leaves room for, it moves
    // to the platform balance instead of being rejected.
    await Booking.collection.deleteMany({});
    await Payment.collection.deleteMany({});
    vi.clearAllMocks();
    stripeMocks.transferCreate.mockResolvedValue({ id: 'tr_x', destination_payment: 'py_x' });
    stripeMocks.chargeRetrieve.mockImplementation(async (chargeId: string) => charges[chargeId]);
    stripeMocks.refundList.mockImplementation(async (params: any) => ({ data: chargeRefunds[params.charge] || [], has_more: false }));
    const second = await seedBk085();
    charges.ch_85 = stripeCharge('ch_85', { amount: 181500, settled: 196530, settledCurrency: 'usd', refunded: 50001 });
    chargeRefunds.ch_85 = [{ id: 're_85', amount: 50001, status: 'pending', balance_transaction: null }];
    await payOutPartialRefundRemainder(String(second));
    expect(stripeMocks.transferCreate.mock.calls[0][0].source_transaction).toBeUndefined();
  });

  it('F1: a payout converted to the settlement currency is rounded down, never a cent over', async () => {
    const id = await insertBooking({
      status: 'completed',
      quote: { amount: 100, currency: 'EUR', description: 'QA r5 kitchen works' },
      payment: {
        status: 'authorized', currency: 'EUR', stripePaymentIntentId: 'pi_fx', stripeChargeId: 'ch_fx',
        amount: 100, netAmount: 100, vatAmount: 21, vatRate: 21, totalWithVat: 121, reverseCharge: false,
        platformCommission: 0, professionalPayout: 100, transferStatus: 'pending', discount: { totalDiscount: 0, originalAmount: 100 },
      },
    });
    charges.ch_fx = stripeCharge('ch_fx', { amount: 12100, settled: 13001, settledCurrency: 'usd' });
    expect(await captureAndTransferPayment(String(id))).toEqual({ success: true });
    // 13001 x 100 / 121 = 10744.63: 10744, not 10745 (Math.round).
    expect(stripeMocks.transferCreate.mock.calls[0][0]).toMatchObject({ amount: 10744, currency: 'usd', source_transaction: 'ch_fx' });
  });

  // ── F2 ─────────────────────────────────────────────────────────────────────
  it('F2: a failed remainder payout stays partially refunded and the daily retry pays it', async () => {
    const id = await seedBk085();
    stripeMocks.transferCreate.mockRejectedValueOnce(Object.assign(new Error('Your account has insufficient funds'), { type: 'StripeInvalidRequestError' }));
    await payOutPartialRefundRemainder(String(id));
    let stored: any = await Booking.findById(id).lean();
    // Before: status "completed", which the retry never selects.
    expect(stored.payment).toMatchObject({ status: 'partially_refunded', transferStatus: 'failed' });
    let row: any = await Payment.findOne({ booking: id }).lean();
    expect(row).toMatchObject({ status: 'partially_refunded', transferStatus: 'failed' });

    await retryPendingRefundInvoices(new Date());
    expect(stripeMocks.transferCreate).toHaveBeenCalledTimes(2);
    stored = await Booking.findById(id).lean();
    expect(stored.payment).toMatchObject({ status: 'partially_refunded', transferStatus: 'succeeded', transferAmount: 142389 });
    row = await Payment.findOne({ booking: id }).lean();
    expect(row).toMatchObject({ status: 'partially_refunded', transferStatus: 'succeeded' });
    // Paid: the next run leaves it alone.
    await retryPendingRefundInvoices(new Date());
    expect(stripeMocks.transferCreate).toHaveBeenCalledTimes(2);
  });

  it('F2: the admin "Retry Payout Transfer" works for a partially refunded payment, also one left "completed" by the old code', async () => {
    // BK-2026-000084/85 on staging: the old failure branch wrote "completed".
    const id = await seedBk085({ status: 'completed', transferStatus: 'failed', transferAttempt: 1 });
    const row: any = await Payment.findOne({ booking: id }).lean();
    const res = response();
    await capturePayment({ params: { paymentId: String(row._id) }, user: { _id: new Types.ObjectId(), role: 'admin' } } as any, res);
    expect(res.statusCode).toBe(200);
    expect(stripeMocks.transferCreate.mock.calls[0][0]).toMatchObject({ amount: 142389 });
    const stored: any = await Booking.findById(id).lean();
    // The refund is visible again on the record.
    expect(stored.payment).toMatchObject({ status: 'partially_refunded', transferStatus: 'succeeded' });

    // A partially refunded payment whose remainder was never attempted.
    await Booking.collection.deleteMany({});
    await Payment.collection.deleteMany({});
    const pendingId = await seedBk085();
    const pendingRow: any = await Payment.findOne({ booking: pendingId }).lean();
    const pendingRes = response();
    await capturePayment({ params: { paymentId: String(pendingRow._id) }, user: { _id: new Types.ObjectId(), role: 'admin' } } as any, pendingRes);
    expect(pendingRes.statusCode).toBe(200);
  });

  // ── F3 ─────────────────────────────────────────────────────────────────────
  const seedDirect21 = async () => {
    // 10 % commission, 21 % VAT: professional 1500, customer 1650 + 346.50 = 1996.50.
    const id = await insertBooking({
      status: 'in_progress',
      quote: { amount: 1500, currency: 'EUR', description: 'QA r5 kitchen works' },
      payment: {
        status: 'authorized', currency: 'EUR', stripePaymentIntentId: 'pi_d21', stripeChargeId: 'ch_d21',
        amount: 1650, netAmount: 1650, vatAmount: 346.5, vatRate: 21, totalWithVat: 1996.5, reverseCharge: false,
        platformCommission: 150, professionalPayout: 1500, transferStatus: 'pending', discount: { totalDiscount: 0, originalAmount: 1650 },
      },
    });
    await paymentRow(id, {
      status: 'authorized', stripePaymentIntentId: 'pi_d21', stripeChargeId: 'ch_d21',
      amount: 1650, netAmount: 1650, vatAmount: 346.5, vatRate: 21, totalWithVat: 1996.5, reverseCharge: false,
      platformCommission: 150, professionalPayout: 1500, transferStatus: 'pending', refunds: [],
    });
    charges.ch_d21 = stripeCharge('ch_d21', { amount: 199650 });
    return id;
  };

  it('F3: a direct booking with 21 % VAT offers at most the professional share incl. VAT and refunds that cash', async () => {
    const id = await seedDirect21();
    // Before: 1500 (net) was offered and refunded as 1500 cash, leaving the
    // professional 260.33 + VAT of an offer meant to refund their full share.
    expect(maxRefundOffer(await Booking.findById(id))).toBe(1815);
    const tooHigh = await counterAndAccept(id, 1815.01);
    expect(tooHigh.counter.statusCode).toBe(400);
    expect(tooHigh.counter.body.data.maxCounterOffer).toBe(1815);
    await CancellationRequest.deleteMany({});

    charges.ch_d21 = stripeCharge('ch_d21', { amount: 199650, refunded: 181500 });
    const { counter, accepted } = await counterAndAccept(id, 1815);
    expect(counter.statusCode).toBe(200);
    expect(accepted.statusCode).toBe(200);
    expect(stripeMocks.refundCreate.mock.calls[0][0]).toMatchObject({ payment_intent: 'pi_d21', amount: 181500 });
    await vi.waitFor(async () => {
      const stored: any = await Booking.findById(id).lean();
      expect(stored.payment.transferStatus).toBe('succeeded');
    });
    const stored: any = await Booking.findById(id).lean();
    // Fixtract keeps its fee and the fee's VAT: 1996.50 - 1815 = 181.50.
    expect(stored).toMatchObject({ status: 'cancelled', payment: { status: 'partially_refunded', refundAmount: 1815, transferAmount: 0 } });
    expect(stripeMocks.transferCreate).not.toHaveBeenCalled();
  });

  it('F3: a smaller direct offer leaves the professional the rest of their share (SUP total = transfer)', async () => {
    const id = await seedDirect21();
    charges.ch_d21 = stripeCharge('ch_d21', { amount: 199650, refunded: 121000 });
    chargeRefunds.ch_d21 = [{ id: 're_1', amount: 121000, status: 'succeeded', balance_transaction: { amount: -121000 } }];
    const { accepted } = await counterAndAccept(id, 1210);
    expect(accepted.statusCode).toBe(200);
    expect(stripeMocks.refundCreate.mock.calls[0][0].amount).toBe(121000);
    await vi.waitFor(() => expect(stripeMocks.transferCreate).toHaveBeenCalledTimes(1));
    // Refund net 1210 x 1650 / 1996.50 = 1000; the professional keeps 500
    // (reverse-charge supplier, no VAT), paid from what is left of the charge.
    expect(stripeMocks.transferCreate.mock.calls[0][0]).toMatchObject({ amount: 50000, source_transaction: 'ch_d21' });
  });

  it('F3: QA1 milestone example: max 847, accepting 847 refunds the paid Phase 1 (363) in full', async () => {
    stripeMocks.supplierVat = { rate: 21, reverseCharge: false };
    const id = await insertBooking({
      status: 'in_progress',
      quote: { amount: 900, currency: 'EUR', description: 'QA r5 kitchen works' },
      milestonePayments: [
        { title: 'Voorschot', amount: 200, order: 0, dueCondition: 'on_start', status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0' },
        { title: 'Phase 1', amount: 300, order: 1, dueCondition: 'on_milestone_start', status: 'paid', workStatus: 'in_progress', paidStripePaymentIntentId: 'pi_p1' },
        { title: 'Phase 2', amount: 400, order: 2, dueCondition: 'on_milestone_start', status: 'pending', workStatus: 'pending' },
      ],
      payment: {
        status: 'authorized', currency: 'EUR', milestoneIndex: 1, stripePaymentIntentId: 'pi_p1', stripeChargeId: 'ch_p1',
        amount: 300, netAmount: 300, vatAmount: 63, vatRate: 21, totalWithVat: 363, reverseCharge: false,
        platformCommission: 0, professionalPayout: 300, transferStatus: 'pending', discount: { totalDiscount: 0, originalAmount: 300 },
      },
    });
    await paymentRow(id, { milestoneIndex: 0, status: 'authorized', stripePaymentIntentId: 'pi_v0', stripeChargeId: 'ch_v0',
      amount: 200, netAmount: 200, vatAmount: 42, vatRate: 21, totalWithVat: 242, platformCommission: 0, professionalPayout: 200, refunds: [] });
    await paymentRow(id, { milestoneIndex: 1, status: 'authorized', stripePaymentIntentId: 'pi_p1', stripeChargeId: 'ch_p1',
      amount: 300, netAmount: 300, vatAmount: 63, vatRate: 21, totalWithVat: 363, platformCommission: 0, professionalPayout: 300, refunds: [] });
    charges.ch_v0 = stripeCharge('ch_v0', { amount: 24200 });
    charges.ch_p1 = stripeCharge('ch_p1', { amount: 36300, refunded: 36300 });
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => ({ id: intentId, status: 'succeeded', latest_charge: intentId === 'pi_v0' ? 'ch_v0' : 'ch_p1' }));

    // Phase 1 (300 + 21 % = 363) + Phase 2 (400 + 21 % = 484); before: 700 net.
    expect(maxRefundOffer(await Booking.findById(id))).toBe(847);
    const { counter, accepted } = await counterAndAccept(id, 847);
    expect(counter.statusCode).toBe(200);
    expect(accepted.statusCode).toBe(200);
    // Before: 300 of the 363 was refunded and the professional got the other 63.
    expect(stripeMocks.refundCreate).toHaveBeenCalledTimes(1);
    expect(stripeMocks.refundCreate.mock.calls[0][0]).toMatchObject({ payment_intent: 'pi_p1', amount: 36300 });
    await vi.waitFor(async () => {
      const stored: any = await Booking.findById(id).lean();
      expect(stored.payment.transferStatus).toBe('succeeded');
    });
    const stored: any = await Booking.findById(id).lean();
    // The booking keeps the completed Voorschot: a partial refund of it.
    expect(stored).toMatchObject({ status: 'cancelled', payment: { status: 'partially_refunded', refundAmount: 363, transferAmount: 0 } });
    // Only the completed Voorschot is paid out (200 + 21 % = 242), from its own charge.
    expect(stripeMocks.transferCreate).toHaveBeenCalledTimes(1);
    expect(stripeMocks.transferCreate.mock.calls[0][0]).toMatchObject({ amount: 24200, source_transaction: 'ch_v0' });
    expect(stored.milestonePayments[0].payoutTransferId).toBe('tr_1');
    expect(stored.milestonePayments[1].payoutTransferId).toBeUndefined();

    // Stripe then reports the Phase 1 charge as fully refunded. Staging
    // (BK-2026-000090): the webhook turned the booking into a full refund.
    const refund = { id: 're_1', amount: 36300, status: 'succeeded', currency: 'eur', created: Math.floor(Date.now() / 1000), metadata: { bookingId: String(id), refundKind: 'booking' } };
    stripeMocks.refundList.mockResolvedValue({ data: [refund], has_more: false });
    stripeMocks.constructEvent.mockReturnValue({ id: `evt_${new Types.ObjectId()}`, type: 'charge.refunded', created: Math.floor(Date.now() / 1000),
      data: { object: { id: 'ch_p1', payment_intent: 'pi_p1', currency: 'eur', amount: 36300, amount_refunded: 36300, refunds: { data: [refund] } } } });
    const hook: any = response(); hook.send = function (body: unknown) { this.body = body; return this; };
    await handleWebhook({ headers: { 'stripe-signature': 'sig' }, body: Buffer.from('{}') } as any, hook);
    const afterHook: any = await Booking.findById(id).lean();
    expect(afterHook).toMatchObject({ status: 'cancelled', payment: { status: 'partially_refunded', refundAmount: 363 } });
  });

  it('F3: reverse charge (BK-150) is unchanged: max 375, refund 250, the professional keeps 125', async () => {
    const id = await seedBk150();
    expect(maxRefundOffer(await Booking.findById(id))).toBe(375);
    charges.ch_bk150 = stripeCharge('ch_bk150', { amount: 41068, refunded: 25000 });
    chargeRefunds.ch_bk150 = [{ id: 're_1', amount: 25000, status: 'succeeded', balance_transaction: { amount: -25000 } }];
    const { accepted } = await counterAndAccept(id, 250);
    expect(accepted.statusCode).toBe(200);
    expect(stripeMocks.refundCreate.mock.calls[0][0].amount).toBe(25000);
    await vi.waitFor(() => expect(stripeMocks.transferCreate).toHaveBeenCalledTimes(1));
    // 410.68 - 250 = 160.68 (FIX total); 375 - 250 = 125 (SUP total = transfer).
    expect(stripeMocks.transferCreate.mock.calls[0][0]).toMatchObject({ amount: 12500, source_transaction: 'ch_bk150' });
    const stored: any = await Booking.findById(id).lean();
    expect(stored.payment).toMatchObject({ status: 'partially_refunded', refundAmount: 250, totalWithVat: 410.68 });
  });

  // ── N6 ─────────────────────────────────────────────────────────────────────
  it('N6: reopening a milestone cancels its never-paid PaymentIntent', async () => {
    const id = await insertBooking({
      status: 'in_progress',
      quote: { amount: 1500, currency: 'EUR', description: 'QA r5 kitchen works' },
      milestonePayments: [
        { title: 'Voorschot', amount: 500, order: 0, dueCondition: 'on_start', status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0' },
        { title: 'Phase 1', amount: 500, order: 1, dueCondition: 'on_milestone_start', status: 'paid', workStatus: 'in_progress', paidAt: new Date(), paidStripePaymentIntentId: 'pi_unpaid', stripePaymentIntentId: 'pi_unpaid' },
      ],
      payment: {
        status: 'authorized', currency: 'EUR', milestoneIndex: 0, stripePaymentIntentId: 'pi_v0',
        amount: 500, netAmount: 500, vatAmount: 105, vatRate: 21, totalWithVat: 605, platformCommission: 0, professionalPayout: 500,
      },
    });
    await paymentRow(id, { milestoneIndex: 0, status: 'authorized', stripePaymentIntentId: 'pi_v0',
      amount: 500, netAmount: 500, vatAmount: 105, vatRate: 21, totalWithVat: 605, professionalPayout: 500 });
    stripeMocks.intentRetrieve.mockResolvedValue({ id: 'pi_unpaid', status: 'requires_payment_method', amount: 60500, currency: 'eur', metadata: { bookingId: String(id) } });
    expect(await reconcileMilestonePayments(String(id))).toMatchObject({ reopened: [1] });
    expect(stripeMocks.intentCancel).toHaveBeenCalledWith('pi_unpaid');
  });

  it('N6: a failing cancel does not undo the reopen', async () => {
    const id = await insertBooking({
      status: 'in_progress',
      quote: { amount: 1000, currency: 'EUR', description: 'QA r5 kitchen works' },
      milestonePayments: [
        { title: 'Voorschot', amount: 500, order: 0, dueCondition: 'on_start', status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0' },
        { title: 'Phase 1', amount: 500, order: 1, dueCondition: 'on_milestone_start', status: 'paid', workStatus: 'in_progress', paidStripePaymentIntentId: 'pi_unpaid', stripePaymentIntentId: 'pi_unpaid' },
      ],
      payment: {
        status: 'authorized', currency: 'EUR', milestoneIndex: 0, stripePaymentIntentId: 'pi_v0',
        amount: 500, netAmount: 500, vatAmount: 105, vatRate: 21, totalWithVat: 605, platformCommission: 0, professionalPayout: 500,
      },
    });
    await paymentRow(id, { milestoneIndex: 0, status: 'authorized', stripePaymentIntentId: 'pi_v0',
      amount: 500, netAmount: 500, vatAmount: 105, vatRate: 21, totalWithVat: 605, professionalPayout: 500 });
    stripeMocks.intentRetrieve.mockResolvedValue({ id: 'pi_unpaid', status: 'requires_confirmation', amount: 60500, currency: 'eur', metadata: { bookingId: String(id) } });
    stripeMocks.intentCancel.mockRejectedValueOnce(new Error('payment_intent_unexpected_state'));
    expect(await reconcileMilestonePayments(String(id))).toMatchObject({ reopened: [1] });
    const stored: any = await Booking.findById(id).lean();
    expect(stored.milestonePayments[1].status).toBe('pending');
  });
});
