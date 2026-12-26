import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Final Touches Part 5, 3a/3b: the professional statistics and the admin KPIs
// follow the payment ledger, and no rate can pass 100%.
vi.mock('../../handlers/Stripe/payment', () => ({
  captureAndTransferPayment: vi.fn(),
  executeRefund: vi.fn(),
  RefundError: class RefundError extends Error {},
}));

import Booking from '../../models/booking';
import Favorite from '../../models/favorite';
import Payment from '../../models/payment';
import Project from '../../models/project';
import ProjectView from '../../models/projectView';
import User from '../../models/user';
import { getKpiByProfessional, getKpiByRegion, getKpiByService, getKpiSummary } from '../../handlers/Admin/kpiDashboard';
import { getProfessionalDashboardBookings, getProfessionalDashboardStats } from '../../handlers/Professional/dashboardStats';
import { recordProjectView } from '../../handlers/Public/projectView';
import { generateKpiPdf } from '../../utils/kpiReport';

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = testUri && /test/i.test(testUri) ? describe : describe.skip;

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const ago = (days: number) => new Date(NOW - days * DAY);
const range = { from: ago(30).toISOString(), to: new Date(NOW + DAY).toISOString() };

const call = async (handler: (req: any, res: any) => Promise<unknown>, req: Record<string, any>) => {
  let statusCode = 200;
  let body: any;
  const res: any = {
    status(code: number) { statusCode = code; return res; },
    json(payload: unknown) { body = payload; return res; },
  };
  await handler({ params: {}, query: {}, body: {}, headers: { 'user-agent': 'vitest' }, ip: '127.0.0.1', ...req }, res);
  return { statusCode, body };
};
const summary = async (query: Record<string, string> = range) => (await call(getKpiSummary, { query })).body.data;

const pro = new Types.ObjectId();
const customers = Array.from({ length: 4 }, () => new Types.ObjectId());
const project = new Types.ObjectId();

const booking = (overrides: Record<string, any> = {}) => ({
  _id: new Types.ObjectId(),
  bookingNumber: `BK-${new Types.ObjectId()}`,
  bookingType: 'project',
  project,
  professional: pro,
  customer: customers[0],
  status: 'booked',
  statusHistory: [{ status: 'rfq', timestamp: ago(5) }],
  rfqData: { serviceType: 'Plumbing' },
  location: { city: 'Gent', country: 'BE' },
  createdAt: ago(5),
  updatedAt: ago(5),
  ...overrides,
});
const checkout = { statusHistory: [{ status: 'quote_accepted' }], quote: { amount: 100, submittedAt: ago(5) } };
const quoted = { quoteVersions: [{ version: 1, createdAt: ago(4) }] };
const payment = (of: any, overrides: Record<string, any> = {}) => ({
  booking: of._id,
  customer: of.customer,
  professional: pro,
  status: 'authorized',
  currency: 'EUR',
  amount: 110,
  netAmount: 110,
  vatAmount: 23.1,
  totalWithVat: 133.1,
  platformCommission: 10,
  professionalPayout: 100,
  refunds: [],
  capturedAt: ago(3),
  createdAt: ago(3),
  stripePaymentIntentId: `pi_${new Types.ObjectId()}`,
  ...overrides,
});
const view = (customer: Types.ObjectId, overrides: Record<string, any> = {}) => ({
  project, professional: pro, viewer: customer, visitorKey: `u:${customer}`, dayKey: '2026-01-01',
  city: 'Gent', country: 'BE', createdAt: ago(10), ...overrides,
});

describeDb('KPI accuracy', () => {
  beforeAll(async () => {
    await mongoose.connect(testUri!, { dbName: `fixera_test_kpi_${process.pid}` });
    await Promise.all([Payment.init(), ProjectView.init()]);
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  beforeEach(async () => {
    await Promise.all(Object.values(mongoose.connection.collections).map((collection) => collection.deleteMany({})));
    await User.collection.insertMany([
      { _id: pro, role: 'professional', name: 'Pro', username: 'pro', email: 'pro@kpi.test', location: { city: 'Gent', country: 'BE' }, createdAt: ago(60) },
      ...customers.map((_id, index) => ({
        _id, role: 'customer', name: `C${index}`, username: `c${index}`, email: `c${index}@kpi.test`,
        location: { city: 'Gent', country: 'BE' }, createdAt: ago(60),
      })),
    ] as any[]);
    await Project.collection.insertOne({ _id: project, professionalId: pro, status: 'published', title: 'P', service: 'Plumbing', subprojects: [] } as any);
  });

  it('counts paid money as gross revenue before the payout, and the VAT balance after it', async () => {
    const waiting = booking();
    const paidOut = booking({ customer: customers[1], status: 'completed', payment: { transferStatus: 'succeeded', professionalPayoutVat: 21 } });
    await Booking.collection.insertMany([waiting, paidOut] as any[]);
    await Payment.collection.insertMany([
      payment(waiting),
      payment(paidOut, { status: 'completed', transferStatus: 'succeeded' }),
      payment(booking(), { status: 'pending', capturedAt: undefined }),
    ] as any[]);
    const data = await summary();
    expect(data).toMatchObject({ grossRevenue: 220, platformRevenue: 20, vatReceived: 46.2, vatPaidOut: 21, platformVat: 25.2 });
  });

  it('adds every milestone and the paid extra costs', async () => {
    const work = booking({
      status: 'completed',
      milestonePayments: [{ payoutTransferId: 'tr_1', payoutVat: 21 }, { payoutTransferId: 'tr_2', payoutVat: 21 }],
      payment: { milestoneIndex: 1, transferStatus: 'succeeded', professionalPayoutVat: 21, extraCostProfessionalPayoutVat: 4.2 },
    });
    await Booking.collection.insertOne(work as any);
    await Payment.collection.insertMany([
      payment(work, { milestoneIndex: 0, status: 'completed', transferStatus: 'succeeded' }),
      payment(work, {
        milestoneIndex: 1, status: 'completed', transferStatus: 'succeeded',
        extraCostPaymentSucceeded: true, extraCostPaidAt: ago(1), extraCostAmount: 26.62, extraCostCustomerNetAmount: 22,
        extraCostVatAmount: 4.62, extraCostPlatformCommission: 2, extraCostProfessionalPayout: 20, extraCostTransferStatus: 'succeeded',
      }),
    ] as any[]);
    expect(await summary()).toMatchObject({ grossRevenue: 242, platformRevenue: 22, vatReceived: 50.82, vatPaidOut: 46.2, platformVat: 4.62 });

    const stats = (await call(getProfessionalDashboardStats, { user: { _id: pro }, query: { range: 'all' } })).body.data;
    expect(stats.kpis).toMatchObject({ revenueGross: 242, revenueNet: 220, avgBookingValue: 242 });
    expect(stats.serviceBreakdown).toEqual([{ service: 'Plumbing', bookings: 1, revenue: 220, completed: 1 }]);
    expect(stats.monthlyRevenue.reduce((sum: number, month: any) => sum + month.revenue, 0)).toBe(220);
  });

  it('takes refunds out of the platform revenue and VAT, not out of the gross revenue', async () => {
    const full = booking({ status: 'refunded' });
    const part = booking({ customer: customers[1], status: 'completed' });
    await Booking.collection.insertMany([full, part] as any[]);
    await Payment.collection.insertMany([
      payment(full, { status: 'refunded', refundedAt: ago(1), refunds: [{ amount: 133.1, refundedAt: ago(1) }] }),
      payment(part, {
        status: 'partially_refunded', professionalPayoutAfterRefund: 50, refundedAt: ago(1),
        refunds: [{ amount: 60.5, netAmount: 50, vatAmount: 10.5, refundedAt: ago(1) }, { amount: 5, status: 'failed', refundedAt: ago(1) }],
      }),
    ] as any[]);
    expect(await summary()).toMatchObject({ grossRevenue: 220, platformRevenue: 10, platformVat: 12.6, refundAmount: 193.6 });
  });

  it('lowers the payout and its VAT by a refund that was taken back from the professional', async () => {
    const done = booking({ status: 'completed', payment: { transferStatus: 'succeeded', professionalPayoutVat: 189, professionalPayout: 900, amount: 1000 } });
    await Booking.collection.insertOne(done as any);
    const charge = {
      status: 'partially_refunded', transferStatus: 'succeeded', stripeTransferId: 'tr_1',
      amount: 1000, netAmount: 1000, vatAmount: 210, totalWithVat: 1210, platformCommission: 100, professionalPayout: 900, refundedAt: ago(1),
      refunds: [{ amount: 605, netAmount: 500, vatAmount: 105, source: 'professional', kind: 'booking', refundedAt: ago(1) }],
    };
    await Payment.collection.insertOne(payment(done, charge) as any);
    expect(await summary()).toMatchObject({ grossRevenue: 1000, platformRevenue: 50, vatReceived: 105, vatPaidOut: 94.5, platformVat: 10.5 });

    const asPro = { user: { _id: pro }, query: { range: 'all' } };
    expect((await call(getProfessionalDashboardStats, asPro)).body.data.kpis.revenueNet).toBe(450);
    const table = await call(getProfessionalDashboardBookings, asPro);
    expect(JSON.stringify(table.body)).toContain('"gross":1000,"net":450');

    // A payout made after a first refund already leaves that refund out. The
    // last refund was not taken back, so it does not lower the payout.
    await Payment.collection.updateOne({ booking: done._id }, { $set: {
      professionalPayoutAfterRefund: 400, transferredAt: new Date(ago(2).getTime() + 1000),
      refunds: [
        { amount: 605, netAmount: 500, vatAmount: 105, source: 'platform', kind: 'booking', refundedAt: ago(2) },
        { amount: 121, netAmount: 100, vatAmount: 21, source: 'professional', kind: 'booking', refundedAt: ago(1) },
        { amount: 12.1, netAmount: 10, vatAmount: 2.1, source: 'platform', kind: 'booking', refundedAt: new Date(NOW - 1000) },
      ],
    } });
    expect((await call(getProfessionalDashboardStats, asPro)).body.data.kpis.revenueNet).toBe(360);
    // The same on the last milestone of a booking.
    await Payment.collection.updateOne({ booking: done._id }, { $set: { milestoneIndex: 1 } });
    expect((await call(getProfessionalDashboardStats, asPro)).body.data.kpis.revenueNet).toBe(360);
  });

  it('counts what Stripe refused to take back for an earlier milestone', async () => {
    const work = booking({
      milestonePayments: [{
        payoutTransferId: 'tr_1', payoutGross: 121, payoutVat: 21,
        payoutReversalFailures: [{ operationKey: 'r1', amount: 6050, currency: 'EUR', failedAt: ago(1) }],
      }, {}],
      payment: { milestoneIndex: 1 },
    });
    await Booking.collection.insertOne(work as any);
    await Payment.collection.insertOne(payment(work, {
      milestoneIndex: 0, status: 'partially_refunded', transferStatus: 'succeeded', professionalPayoutAfterRefund: 50, refundedAt: ago(1),
      refunds: [{ amount: 60.5, netAmount: 50, vatAmount: 10.5, source: 'platform', kind: 'booking', refundedAt: ago(1) }],
    }) as any);
    // The professional still has the 100, so the platform paid the 50 itself.
    expect(await summary()).toMatchObject({ grossRevenue: 110, platformRevenue: 0, vatPaidOut: 21 });
    const stats = (await call(getProfessionalDashboardStats, { user: { _id: pro }, query: { range: 'all' } })).body.data;
    expect(stats.kpis.revenueNet).toBe(100);

    // Refunded in full: what Stripe refused to take back is still theirs.
    await Payment.collection.updateOne({ booking: work._id }, { $set: {
      status: 'refunded', professionalPayoutAfterRefund: 0, 'refunds.0.amount': 133.1, 'refunds.0.netAmount': 110, 'refunds.0.vatAmount': 23.1,
    } });
    const refunded = (await call(getProfessionalDashboardStats, { user: { _id: pro }, query: { range: 'all' } })).body.data;
    expect(refunded.kpis.revenueNet).toBe(50);
  });

  it('counts a refused reversal once when the final payout held it back', async () => {
    // Two milestones of 1,000 with 100 commission each. 50 of the first is
    // refunded after its payout, Stripe refuses the reversal of 60.50, and the
    // final payout is that much lower: 1,028.50 instead of 1,089.
    const work = booking({
      status: 'completed',
      milestonePayments: [{
        payoutTransferId: 'tr_1', payoutGross: 1089, payoutVat: 189,
        payoutReversalFailures: [{ operationKey: 'r1', amount: 6050, currency: 'EUR', failedAt: ago(2) }],
      }, {}],
      payment: { milestoneIndex: 1, transferStatus: 'succeeded', stripeTransferId: 'tr_2', transferredAt: ago(1), professionalPayoutVat: 128.5 },
    });
    await Booking.collection.insertOne(work as any);
    const milestone = {
      transferStatus: 'succeeded', amount: 1000, netAmount: 1000, vatAmount: 210, totalWithVat: 1210, platformCommission: 100, professionalPayout: 900,
    };
    await Payment.collection.insertMany([
      payment(work, {
        ...milestone, milestoneIndex: 0, status: 'partially_refunded', professionalPayoutAfterRefund: 850, refundedAt: ago(2),
        refunds: [{ amount: 60.5, netAmount: 50, vatAmount: 10.5, source: 'platform', kind: 'booking', refundedAt: ago(2) }],
      }),
      payment(work, { ...milestone, milestoneIndex: 1, status: 'completed', stripeTransferId: 'tr_2' }),
    ] as any[]);
    expect(await summary()).toMatchObject({ grossRevenue: 2000, platformRevenue: 200, vatPaidOut: 367.5, platformVat: 42 });
    const stats = (await call(getProfessionalDashboardStats, { user: { _id: pro }, query: { range: 'all' } })).body.data;
    expect(stats.kpis.revenueNet).toBe(1750);

    // The whole share of the first milestone refunded: the final payout leaves
    // that milestone out, so the professional still has the refused 1,089.
    await Booking.collection.updateOne({ _id: work._id }, { $set: {
      'milestonePayments.0.payoutReversalFailures.0.amount': 108900, 'payment.professionalPayoutVat': 189,
    } });
    await Payment.collection.updateOne({ booking: work._id, milestoneIndex: 0 }, { $set: {
      professionalPayoutAfterRefund: 0, 'refunds.0.amount': 1089, 'refunds.0.netAmount': 900, 'refunds.0.vatAmount': 189,
    } });
    expect(await summary()).toMatchObject({ vatPaidOut: 378 });
    const whole = (await call(getProfessionalDashboardStats, { user: { _id: pro }, query: { range: 'all' } })).body.data;
    expect(whole.kpis.revenueNet).toBe(1800);
  });

  it('keeps the commission when a part is refunded before the payout', async () => {
    const waiting = booking();
    await Booking.collection.insertOne(waiting as any);
    await Payment.collection.insertOne(payment(waiting, {
      status: 'partially_refunded', refundedAt: ago(1), refunds: [{ amount: 60.5, netAmount: 50, vatAmount: 10.5, source: 'platform', kind: 'booking', refundedAt: ago(1) }],
    }) as any);
    expect(await summary()).toMatchObject({ grossRevenue: 110, platformRevenue: 10, vatPaidOut: 0, platformVat: 12.6 });
  });

  it('takes refunded unused units out of the platform revenue', async () => {
    const done = booking({ status: 'completed' });
    await Booking.collection.insertOne(done as any);
    await Payment.collection.insertOne(payment(done, {
      status: 'completed', transferStatus: 'succeeded', refunds: [{ amount: 4, source: 'platform', kind: 'extra_cost', refundedAt: ago(1) }],
    }) as any);
    expect(await summary()).toMatchObject({ grossRevenue: 110, platformRevenue: 6, refundAmount: 4 });
  });

  it('charges no VAT to either side for a reverse-charge booking', async () => {
    const done = booking({ status: 'completed', payment: { transferStatus: 'succeeded', professionalPayoutVat: 0 } });
    await Booking.collection.insertOne(done as any);
    await Payment.collection.insertOne(payment(done, { status: 'completed', transferStatus: 'succeeded', vatAmount: 0, totalWithVat: 110 }) as any);
    expect(await summary()).toMatchObject({ grossRevenue: 110, platformRevenue: 10, vatReceived: 0, vatPaidOut: 0, platformVat: 0 });
  });

  it('includes the whole last day of the range', async () => {
    const today = new Date();
    const paid = booking({ createdAt: today });
    await Booking.collection.insertOne(paid as any);
    await Payment.collection.insertOne(payment(paid, { capturedAt: today }) as any);
    const day = today.toISOString().slice(0, 10);
    expect(await summary({ from: day, to: day })).toMatchObject({ totalBookings: 1, grossRevenue: 110 });
  });

  it('keeps quote rates at or below 100%: a checkout is neither a request nor a quotation', async () => {
    await Booking.collection.insertMany([
      booking({ ...quoted }),
      booking({ customer: customers[1], status: 'rfq' }),
      booking({ customer: customers[2], ...checkout }),
      booking({ customer: customers[3], ...checkout, status: 'completed' }),
      booking({ customer: customers[3], statusHistory: [{ status: 'draft_quote' }], ...quoted, status: 'quoted' }),
    ] as any[]);
    expect(await summary()).toMatchObject({
      totalBookings: 5, rfqCount: 2, quotationResponseRate: 50, quotationConversionRate: 50, avgTimeToFirstQuoteHours: 24,
    });
    const rows = (await call(getKpiByProfessional, { query: range })).body.data.rows;
    expect(rows[0]).toMatchObject({ rfqsReceived: 2, quotedCount: 2, quoteResponseRate: 50, quotationConversionRate: 50 });
    const { kpis, funnel } = (await call(getProfessionalDashboardStats, { user: { _id: pro }, query: {} })).body.data;
    expect(kpis).toMatchObject({ quotesSent: 2, quotesAccepted: 1, conversionRate: 50 });
    expect(funnel).toEqual({ rfq: 2, quoted: 1, accepted: 1, completed: 0 });
  });

  describe('booking rate', () => {
    const proRate = async () => (await call(getProfessionalDashboardStats, { user: { _id: pro }, query: { range: 'all' } })).body.data.kpis;

    it('is unknown until a project view was recorded', async () => {
      await Booking.collection.insertOne(booking() as any);
      expect((await proRate()).bookingRate).toBeNull();
      expect((await summary()).bookingRate).toBeNull();
    });

    it('is projects booked / projects viewed, and never above 100%', async () => {
      await ProjectView.collection.insertMany([
        view(customers[0]),
        view(customers[0], { dayKey: '2026-01-02' }),
        view(customers[1]),
        view(customers[2]),
      ] as any[]);
      await Booking.collection.insertMany([
        booking(),
        booking(),
        // Never seen while signed in: the booking itself proves the view.
        booking({ customer: customers[3] }),
        // Before views were counted.
        booking({ customer: customers[1], createdAt: ago(20) }),
      ] as any[]);
      expect(await proRate()).toMatchObject({ projectViews: 4, bookingRate: 50 });
      expect(await summary()).toMatchObject({ projectViews: 4, bookingRate: 50 });
      const service = (await call(getKpiByService, { query: range })).body.data.serviceBookings[0];
      expect(service).toMatchObject({ serviceType: 'Plumbing', projectViews: 4, bookingRate: 50 });
    });

    it('is left out per country: visitors who are not signed in have none', async () => {
      await ProjectView.collection.insertMany([view(customers[0]), view(customers[1], { visitorKey: 'ip:x', viewer: undefined, city: null, country: null })] as any[]);
      await Booking.collection.insertOne(booking() as any);
      expect((await summary()).bookingRate).toBe(50);
      expect((await summary({ ...range, country: 'BE' })).bookingRate).toBeNull();
      expect((await call(getKpiByService, { query: { ...range, country: 'BE' } })).body.data.serviceBookings[0].bookingRate).toBeNull();
    });
  });

  it('counts a favorite project for its professional and in the city of the customer', async () => {
    const saved = { createdAt: ago(1), updatedAt: ago(1) };
    await Favorite.collection.insertMany([
      { user: customers[0], targetType: 'project', targetId: project, ...saved },
      { user: customers[1], targetType: 'professional', targetId: pro, ...saved },
      { user: customers[2], targetType: 'project', targetId: new Types.ObjectId(), ...saved },
    ] as any[]);
    await Booking.collection.insertOne(booking() as any);
    const { kpis } = (await call(getProfessionalDashboardStats, { user: { _id: pro }, query: {} })).body.data;
    expect(kpis.favorites).toBe(2);
    expect((await call(getKpiByProfessional, { query: range })).body.data.rows[0].favoritesCount).toBe(2);
    expect((await call(getKpiByRegion, { query: range })).body.data.rows[0]).toMatchObject({ city: 'gent', favoritesCount: 3 });
  });

  it('records one project view per visitor and day, and none for the owner', async () => {
    const open = (user?: Types.ObjectId, id: unknown = project) =>
      call(recordProjectView, { params: { id: String(id) }, user: user && { _id: user } });
    expect((await open(customers[0])).body.data).toEqual({ recorded: true });
    expect((await open(customers[0])).body.data).toMatchObject({ recorded: false, reason: 'duplicate' });
    expect((await open()).body.data).toEqual({ recorded: true });
    expect((await open(pro)).body.data).toMatchObject({ recorded: false, reason: 'self_view' });
    expect((await open(customers[0], new Types.ObjectId())).statusCode).toBe(404);
    const views = await ProjectView.find().sort({ createdAt: 1 }).lean();
    expect(views).toHaveLength(2);
    expect(views[0]).toMatchObject({ city: 'Gent', country: 'BE', visitorKey: `u:${customers[0]}` });
  });

  it('builds the PDF report from the same figures', async () => {
    await Booking.collection.insertOne(booking() as any);
    expect((await generateKpiPdf(ago(30), new Date())).subarray(0, 4).toString()).toBe('%PDF');
  });
});
