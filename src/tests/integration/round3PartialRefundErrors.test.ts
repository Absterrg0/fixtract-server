import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  refund: vi.fn(), refundList: vi.fn(), reversal: vi.fn(), upload: vi.fn(), dispatch: vi.fn(), notify: vi.fn(), constructEvent: vi.fn(),
}));
vi.mock('../../services/stripe', () => ({ stripe: {
  refunds: { create: mocks.refund, list: mocks.refundList }, transfers: { createReversal: mocks.reversal },
  webhooks: { constructEvent: mocks.constructEvent },
}, STRIPE_CONFIG: { supportedCurrencies: ['EUR'], defaultCurrency: 'EUR', environment: 'test', webhookSecret: 'whsec_test' } }));
vi.mock('../../utils/s3Upload', () => ({ uploadBufferToS3: mocks.upload,
  downloadBufferFromS3: vi.fn(), presignS3Url: vi.fn(), deleteFromS3: vi.fn() }));
vi.mock('../../services/peppolDispatch', () => ({ maybeDispatchPeppolInvoice: mocks.dispatch }));
vi.mock('../../utils/notifications/notify', () => ({ notify: mocks.notify, notifyAsync: mocks.notify }));
vi.mock('../../utils/auditLogger', () => ({ auditLog: vi.fn(async () => undefined) }));

import Booking from '../../models/booking';
import User from '../../models/user';
import Project from '../../models/project';
import Payment from '../../models/payment';
import CalendarReservation from '../../models/calendarReservation';
import CancellationRequest from '../../models/cancellationRequest';
import { customerRespondToCounterOffer } from '../../handlers/Booking/refundNegotiation';
import { approveCancellationRequest } from '../../handlers/Admin/cancellationRequests';
import { replaceBookingCalendar } from '../../utils/support/bookingCalendar';
import { handleWebhook } from '../../handlers/Stripe/webhooks';

const uri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = uri && /test/i.test(uri) ? describe : describe.skip;
const proId = new Types.ObjectId(), employeeId = new Types.ObjectId();
const customerId = new Types.ObjectId(), adminId = new Types.ObjectId(), projectId = new Types.ObjectId();
const utcDay = (offset: number) => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offset));
};
const response = () => ({ statusCode: 200, body: undefined as any,
  status(code: number) { this.statusCode = code; return this; },
  json(body: unknown) { this.body = body; return this; } });

describeDb('FT3 round 3 #5: partial refunds on a started two-resource project booking', () => {
  beforeAll(async () => {
    await mongoose.connect(uri!, { dbName: `r3_refund_${process.pid}_${Date.now().toString(36)}` });
    await Promise.all([Booking, Payment, CalendarReservation].map(model => model.init()));
  });
  afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
  beforeEach(async () => {
    vi.clearAllMocks();
    await Promise.all([Booking, User, Project, Payment, CalendarReservation, CancellationRequest]
      .map(model => model.collection.deleteMany({})));
    await User.collection.insertMany([
      { _id: proId, role: 'professional', name: 'Pro', email: 'pro@r3.test', username: 'pro-r3',
        businessInfo: { companyName: 'Pro BV', address: 'Street 1', city: 'Antwerpen', postalCode: '2000', country: 'BE' },
        vatNumber: 'BE0999999999', stripe: { accountId: 'acct_r3' } },
      { _id: employeeId, role: 'employee', name: 'Employee', email: 'emp@r3.test' },
      { _id: customerId, role: 'customer', name: 'Customer', email: 'customer@r3.test',
        location: { type: 'Point', coordinates: [4.4, 51.2], address: 'Klantstraat 2', city: 'Mortsel', postalCode: '2640', country: 'BE' } },
      { _id: adminId, role: 'admin', name: 'Admin', email: 'admin@r3.test' },
    ] as any[]);
    await Project.collection.insertOne({ _id: projectId, professionalId: proId, title: 'Bathroom renovation',
      category: 'Renovation', service: 'Bathroom', status: 'published' } as any);
    mocks.refundList.mockResolvedValue({ data: [], has_more: false });
    mocks.refund.mockImplementation(async (params: any) => ({ id: `re_${params.amount}`, status: 'succeeded',
      amount: params.amount, created: Math.floor(Date.now() / 1000) }));
    mocks.upload.mockImplementation(async (_buffer: Buffer, key: string) => `https://s3.test/${key}`);
    mocks.dispatch.mockResolvedValue({ status: 'skipped', reason: 'test', provider: 'odoo', attempts: 0 });
  });

  // Mirrors BK-2026-000070: started project booking, two resources, paid
  // through checkout (base Payment row exists), €132.51 incl. 21% VAT.
  const seed = async (overrides: Record<string, any> = {}) => {
    const id = new Types.ObjectId();
    const booking: any = {
      _id: id, bookingNumber: `BK-R3-${id}`, bookingType: 'project', project: projectId,
      professional: proId, customer: customerId, status: 'in_progress', scheduleTimeZone: 'Europe/Brussels',
      location: { type: 'Point', coordinates: [4.4, 51.2], address: 'Klantstraat 2', city: 'Mortsel', postalCode: '2640', country: 'BE' },
      vatDecision: { action: 'standard_rate', country: 'BE', standardRate: 21, appliedRate: 21, reverseCharge: false },
      scheduledStartDate: utcDay(-3), scheduledExecutionEndDate: utcDay(4),
      scheduledBufferStartDate: utcDay(4), scheduledBufferEndDate: utcDay(4),
      actualStartDate: utcDay(-3),
      rfqData: { serviceType: 'Bathroom', description: 'Renovate the bathroom' },
      assignedTeamMembers: [proId, employeeId],
      resourcePlan: [
        { resourceId: proId, days: [utcDay(-3), utcDay(-2), utcDay(2), utcDay(3)] },
        { resourceId: employeeId, days: [utcDay(-1), utcDay(1)] },
      ],
      statusHistory: [
        { status: 'payment_pending', timestamp: utcDay(-20), note: 'Booking created' },
        { status: 'booked', timestamp: utcDay(-19), updatedBy: customerId },
        { status: 'in_progress', timestamp: utcDay(-3), updatedBy: proId },
      ],
      quote: { amount: 109.51, currency: 'EUR' },
      payment: { status: 'authorized', method: 'card', stripePaymentIntentId: 'pi_r3', stripeChargeId: 'ch_r3',
        currency: 'EUR', amount: 109.51, netAmount: 109.51, vatAmount: 23, vatRate: 21, totalWithVat: 132.51,
        reverseCharge: false, platformCommission: 10.95, professionalPayout: 98.56, authorizedAt: utcDay(-19) },
      createdAt: utcDay(-20), updatedAt: utcDay(-3),
      ...overrides,
    };
    await Booking.collection.insertOne(booking);
    await Payment.collection.insertOne({ booking: id, bookingNumber: booking.bookingNumber, customer: customerId,
      professional: proId, status: booking.payment.status, currency: 'EUR', amount: 109.51, netAmount: 109.51,
      vatAmount: 23, vatRate: 21, totalWithVat: 132.51, stripePaymentIntentId: 'pi_r3', refunds: [],
      createdAt: utcDay(-19) } as any);
    await replaceBookingCalendar(booking);
    return booking;
  };

  const expectCancelledWithInvoices = async (id: Types.ObjectId, refundAmount: number, noteTexts: string[] = []) => {
    await vi.waitFor(async () => {
      const current = await Booking.findById(id).lean();
      expect(current?.payment?.invoiceNumber).toMatch(/^[A-Z]/);
      expect(current?.payment?.supplierInvoiceNumber).toBeTruthy();
    }, { timeout: 15000 });
    const current = await Booking.findById(id).lean();
    const xml = (side: string) => String(mocks.upload.mock.calls.find(([, key]: any[]) =>
      key === `invoices/${id}/${side}.xml`)?.[0] ?? '');
    // Current template net of the refund, with the refund facts in the note.
    const customerXml = xml(current!.payment!.invoiceNumber!);
    const supplierXml = xml(current!.payment!.supplierInvoiceNumber!);
    const remainder = (132.51 - refundAmount).toFixed(2);
    expect(customerXml).toContain(`<cbc:TaxInclusiveAmount currencyID="EUR">${remainder}</cbc:TaxInclusiveAmount>`);
    const refundDate = new Date().toISOString().slice(0, 10);
    for (const doc of [customerXml, supplierXml]) {
      expect(doc).toContain(`Partial refund of ${refundAmount.toFixed(2)} EUR on ${refundDate}`);
      for (const text of noteTexts) expect(doc).toContain(text);
    }
    // Commission is recalculated on the remaining amount, not the original.
    const supplierNet = Number(supplierXml.match(/<cbc:TaxExclusiveAmount currencyID="EUR">([\d.]+)</)?.[1]);
    const customerNet = Number(customerXml.match(/<cbc:TaxExclusiveAmount currencyID="EUR">([\d.]+)</)?.[1]);
    expect(supplierNet).toBeLessThan(customerNet);
    expect(customerNet).toBeCloseTo(Number(remainder) / 1.21, 1);
    expect(current?.status).toBe('cancelled');
    expect(current?.payment?.status).toBe('partially_refunded');
    expect(current?.payment?.refundAmount).toBe(refundAmount);
    expect(current?.resourcePlan?.map((entry: any) => entry.days.length)).toEqual([2, 1]);
    const reservations = await CalendarReservation.find({ sourceType: 'booking', sourceId: id }).lean();
    expect(reservations.length).toBeGreaterThan(0);
    expect(reservations.every((row: any) => new Date(row.startAt) < utcDay(0))).toBe(true);
  };

  it('customer accepts the professional counter-offer', async () => {
    const booking = await seed();
    await CancellationRequest.create({ booking: booking._id, requestedBy: customerId, requestedRole: 'customer',
      status: 'negotiating', reason: 'We decided to stop the work after the first days.', professionalDecision: 'counter',
      professionalNote: 'Half of the remaining work', counterOfferAmount: 50 });
    const res = response();
    await customerRespondToCounterOffer({ user: { _id: customerId }, params: { bookingId: String(booking._id) },
      body: { decision: 'accept' } } as any, res as any);
    expect(res.body).toMatchObject({ success: true });
    await expectCancelledWithInvoices(booking._id, 50,
      ['We decided to stop the work after the first days.', 'Half of the remaining work']);
  });

  it('customer accepts a counter-offer on a request with a long description', async () => {
    const booking = await seed();
    await CancellationRequest.create({ booking: booking._id, requestedBy: customerId, requestedRole: 'customer',
      status: 'negotiating', reason: 'Long description. '.repeat(50).trim(), professionalDecision: 'counter',
      counterOfferAmount: 50 });
    const res = response();
    await customerRespondToCounterOffer({ user: { _id: customerId }, params: { bookingId: String(booking._id) },
      body: { decision: 'accept' } } as any, res as any);
    expect(res.body).toMatchObject({ success: true });
    await expectCancelledWithInvoices(booking._id, 50);
  });

  it('admin resolves an escalated request with a custom amount', async () => {
    const booking = await seed({ status: 'dispute', statusBeforeDispute: 'in_progress' });
    const request = await CancellationRequest.create({ booking: booking._id, requestedBy: customerId, requestedRole: 'customer',
      status: 'escalated', escalationReason: 'refused', escalatedAt: new Date(), reason: 'We decided to stop the work.',
      professionalDecision: 'counter', counterOfferAmount: 50, customerDecision: 'refused' });
    const res = response();
    await approveCancellationRequest({ user: { _id: adminId }, admin: { _id: adminId }, params: { id: String(request._id) },
      body: { amount: 60.5, note: 'Partial refund for the remaining days' } } as any, res as any);
    expect(res.body).toMatchObject({ success: true });
    await expectCancelledWithInvoices(booking._id, 60.5, ['Partial refund for the remaining days', 'We decided to stop the work.']);
    // A partially refunded started booking keeps its resources on the past days.
    expect((await Booking.findById(booking._id).lean())?.assignedTeamMembers?.map(String)).toEqual([String(proId), String(employeeId)]);
  });

  // The deployed sequence: the customer's accept failed after Stripe had
  // refunded (only the charge.refunded webhook recorded it), the customer then
  // refused and the admin resolved the escalation with a custom amount.
  it('admin resolves after an earlier accept refunded at Stripe but failed locally', async () => {
    const booking = await seed();
    const request = await CancellationRequest.create({ booking: booking._id, requestedBy: customerId, requestedRole: 'customer',
      status: 'negotiating', reason: 'Long description. '.repeat(50).trim(), professionalDecision: 'counter',
      counterOfferAmount: 50 });
    const firstRefund = { id: 're_first', amount: 5000, status: 'succeeded', currency: 'eur',
      created: Math.floor(Date.now() / 1000), metadata: { bookingId: String(booking._id), refundKind: 'booking' } };
    mocks.refundList.mockResolvedValue({ data: [firstRefund], has_more: false });
    mocks.constructEvent.mockReturnValue({ id: `evt_${new Types.ObjectId()}`, type: 'charge.refunded',
      created: Math.floor(Date.now() / 1000), data: { object: { id: 'ch_r3', payment_intent: 'pi_r3', currency: 'eur',
        amount: 13251, amount_refunded: 5000, refunds: { data: [firstRefund] } } } });
    const hook = response() as any; hook.send = function (body: unknown) { this.body = body; return this; };
    await handleWebhook({ headers: { 'stripe-signature': 'sig' }, body: Buffer.from('{}') } as any, hook);
    await CancellationRequest.updateOne({ _id: request._id }, { $set: { status: 'negotiating' } });
    const refuse = response();
    await customerRespondToCounterOffer({ user: { _id: customerId }, params: { bookingId: String(booking._id) },
      body: { decision: 'refuse' } } as any, refuse as any);
    expect(refuse.body).toMatchObject({ success: true });
    expect((await Booking.findById(booking._id))?.status).toBe('dispute');
    const res = response();
    await approveCancellationRequest({ user: { _id: adminId }, admin: { _id: adminId }, params: { id: String(request._id) },
      body: { amount: 60.5, note: 'Partial refund for the remaining days' } } as any, res as any);
    expect(res.body).toMatchObject({ success: true });
    await expectCancelledWithInvoices(booking._id, 110.5);
  });

  it('a long description no longer fails the booking save after the provider refund', async () => {
    const booking = await seed();
    const reason = 'Long description. '.repeat(50).trim();
    await CancellationRequest.create({ booking: booking._id, requestedBy: customerId, requestedRole: 'customer',
      status: 'negotiating', reason, counterOfferAmount: 50 });
    const res = response();
    await customerRespondToCounterOffer({ user: { _id: customerId }, params: { bookingId: String(booking._id) },
      body: { decision: 'accept' } } as any, res as any);
    expect(res.statusCode).toBe(200);
    const current = await Booking.findById(booking._id).lean();
    expect(current?.payment?.refundReason?.length).toBeLessThanOrEqual(500);
    expect(current?.payment?.refundReason).toMatch(/^Customer accepted negotiated refund: Long description\./);
    expect(current?.cancellation?.refundNote).toBe(reason.slice(0, 1000));
    expect(mocks.refund).toHaveBeenCalledOnce();
  });

  it.each(['negotiated', 'admin'] as const)('%s: a provider rejection returns its reason and reopens the request', async path => {
    const booking = await seed(path === 'admin' ? { status: 'dispute', statusBeforeDispute: 'in_progress' } : {});
    const request = await CancellationRequest.create({ booking: booking._id, requestedBy: customerId, requestedRole: 'customer',
      status: path === 'admin' ? 'escalated' : 'negotiating', reason: 'Stop', counterOfferAmount: 50 });
    mocks.refund.mockRejectedValueOnce(Object.assign(new Error('Refund amount (€50.00) is greater than unrefunded amount on charge (€0.00)'),
      { type: 'StripeInvalidRequestError', code: 'amount_too_large' }));
    const res = response();
    if (path === 'admin') await approveCancellationRequest({ user: { _id: adminId }, params: { id: String(request._id) },
      body: { amount: 50 } } as any, res as any);
    else await customerRespondToCounterOffer({ user: { _id: customerId }, params: { bookingId: String(booking._id) },
      body: { decision: 'accept' } } as any, res as any);
    expect(res.statusCode).toBe(502);
    expect(res.body.msg).toContain('greater than unrefunded amount');
    expect(res.body.code).toBe('PROVIDER_REFUND_FAILED');
    expect((await CancellationRequest.findById(request._id))?.status).toBe(path === 'admin' ? 'escalated' : 'negotiating');
    const current = await Booking.findById(booking._id).lean();
    expect(current?.payment?.status).toBe('authorized');
    expect(current?.status).toBe(path === 'admin' ? 'dispute' : 'in_progress');
  });

  it.each(['negotiated', 'admin'] as const)('%s: a retry after a post-provider failure reconciles instead of refunding twice', async path => {
    const booking = await seed(path === 'admin' ? { status: 'dispute', statusBeforeDispute: 'in_progress' } : {});
    const request = await CancellationRequest.create({ booking: booking._id, requestedBy: customerId, requestedRole: 'customer',
      status: path === 'admin' ? 'escalated' : 'negotiating', reason: 'Stop', counterOfferAmount: 50 });
    const run = async () => {
      const res = response();
      if (path === 'admin') await approveCancellationRequest({ user: { _id: adminId }, params: { id: String(request._id) },
        body: { amount: 50 } } as any, res as any);
      else await customerRespondToCounterOffer({ user: { _id: customerId }, params: { bookingId: String(booking._id) },
        body: { decision: 'accept' } } as any, res as any);
      return res;
    };
    vi.spyOn(Booking.prototype, 'save').mockRejectedValueOnce(new Error('primary stepped down'));
    const first = await run();
    vi.restoreAllMocks();
    expect(first.statusCode).toBe(503);
    expect(first.body.code).toBe('REFUND_RECONCILIATION_REQUIRED');
    const [params] = mocks.refund.mock.calls[0];
    mocks.refundList.mockResolvedValue({ data: [{ id: 're_5000', amount: 5000, status: 'succeeded',
      created: Math.floor(Date.now() / 1000), metadata: params.metadata }], has_more: false });
    const retry = await run();
    expect(retry.body).toMatchObject({ success: true });
    expect(mocks.refund).toHaveBeenCalledOnce();
    await expectCancelledWithInvoices(booking._id, 50);
    expect((await Payment.findOne({ booking: booking._id }).lean())?.refunds).toHaveLength(1);
  });

  it('admin: a retry with a corrected amount after Stripe refused the first one uses a new Stripe key', async () => {
    const booking = await seed({ status: 'dispute', statusBeforeDispute: 'in_progress' });
    const request = await CancellationRequest.create({ booking: booking._id, requestedBy: customerId, requestedRole: 'customer',
      status: 'escalated', reason: 'Stop' });
    const approve = async (amount: number) => {
      const res = response();
      await approveCancellationRequest({ user: { _id: adminId }, params: { id: String(request._id) }, body: { amount } } as any, res as any);
      return res;
    };
    mocks.refund.mockRejectedValueOnce(Object.assign(new Error('Refund amount is greater than unrefunded amount on charge'),
      { type: 'StripeInvalidRequestError', code: 'amount_too_large' }));
    expect((await approve(60)).statusCode).toBe(502);
    expect((await approve(40)).body).toMatchObject({ success: true });
    expect(mocks.refund).toHaveBeenCalledTimes(2);
    const [[firstParams, firstOptions], [secondParams, secondOptions]] = mocks.refund.mock.calls;
    expect([firstParams.amount, secondParams.amount]).toEqual([6000, 4000]);
    expect(firstParams.metadata.operationKey).toBe(secondParams.metadata.operationKey);
    expect(firstOptions.idempotencyKey).not.toBe(secondOptions.idempotencyKey);
  });

  // CodeRabbit (round 4): after an indeterminate Stripe failure (e.g. a 500)
  // the request reopens; a retry with another amount used a new idempotency
  // key and could refund a second time if the first refund was not yet listed.
  it('admin: after an unresolved attempt a retry with another amount is refused; the same amount replays the same key', async () => {
    const booking = await seed({ status: 'dispute', statusBeforeDispute: 'in_progress' });
    const request = await CancellationRequest.create({ booking: booking._id, requestedBy: customerId, requestedRole: 'customer',
      status: 'escalated', reason: 'Stop' });
    const approve = async (amount: number) => {
      const res = response();
      try {
        await approveCancellationRequest({ user: { _id: adminId }, params: { id: String(request._id) }, body: { amount } } as any, res as any);
      } catch (error) {
        return { statusCode: 500, body: { error } } as any;
      }
      return res;
    };
    mocks.refund.mockRejectedValueOnce(Object.assign(new Error('An unknown error occurred'), { type: 'StripeAPIError', statusCode: 500 }));
    expect((await approve(60)).statusCode).toBe(500);
    expect((await CancellationRequest.findById(request._id))?.status).toBe('escalated');

    const changed = await approve(40);
    expect(changed.statusCode).toBe(409);
    expect(changed.body.code).toBe('REFUND_RECONCILIATION_REQUIRED');
    expect(mocks.refund).toHaveBeenCalledOnce();

    expect((await approve(60)).body).toMatchObject({ success: true });
    const [[firstParams, firstOptions], [replayParams, replayOptions]] = mocks.refund.mock.calls;
    expect(replayParams.amount).toBe(firstParams.amount);
    expect(replayOptions.idempotencyKey).toBe(firstOptions.idempotencyKey);
    const current: any = await Booking.findById(booking._id).lean();
    expect(current.payment.refundAmount).toBe(60);
    expect(current.payment.unresolvedRefundOperationKey).toBeUndefined();
  });

  // CodeRabbit (round 4): the guard compared totals only. A recorded refund
  // that Stripe later cancelled plus an unrecorded replacement of the same
  // amount matched the recorded total, and a new request refunded again.
  it('admin: Stripe refunds are matched to the ledger by id, not only by total', async () => {
    const booking = await seed({ status: 'dispute', statusBeforeDispute: 'in_progress' });
    await Booking.collection.updateOne({ _id: booking._id }, { $set: {
      'payment.status': 'partially_refunded', 'payment.refundAmount': 50 } });
    await Payment.collection.updateOne({ booking: booking._id }, { $set: { status: 'partially_refunded', refunds: [{
      amount: 50, refundId: 're_pending', status: 'pending', kind: 'booking', source: 'platform', refundedAt: utcDay(-2), reason: 'Earlier refund' }] } });
    const request = await CancellationRequest.create({ booking: booking._id, requestedBy: customerId, requestedRole: 'customer',
      status: 'escalated', reason: 'Stop' });
    const created = Math.floor(Date.now() / 1000);
    mocks.refundList.mockResolvedValue({ data: [
      { id: 're_pending', amount: 5000, status: 'canceled', created, metadata: { bookingId: String(booking._id), refundKind: 'booking' } },
      { id: 're_replacement', amount: 5000, status: 'succeeded', created, metadata: { bookingId: String(booking._id) } },
    ], has_more: false });
    const res = response();
    await approveCancellationRequest({ user: { _id: adminId }, params: { id: String(request._id) }, body: { amount: 40 } } as any, res as any);
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('REFUND_RECONCILIATION_REQUIRED');
    expect(mocks.refund).not.toHaveBeenCalled();
    expect((await CancellationRequest.findById(request._id))?.status).toBe('escalated');
  });

  it('admin: a recorded refund Stripe lists under the same id does not block a new refund', async () => {
    const booking = await seed({ status: 'dispute', statusBeforeDispute: 'in_progress' });
    await Booking.collection.updateOne({ _id: booking._id }, { $set: {
      'payment.status': 'partially_refunded', 'payment.refundAmount': 50 } });
    await Payment.collection.updateOne({ booking: booking._id }, { $set: { status: 'partially_refunded', refunds: [{
      amount: 50, refundId: 're_done', status: 'succeeded', kind: 'booking', source: 'platform', refundedAt: utcDay(-2), reason: 'Earlier refund' }] } });
    const request = await CancellationRequest.create({ booking: booking._id, requestedBy: customerId, requestedRole: 'customer',
      status: 'escalated', reason: 'Stop' });
    mocks.refundList.mockResolvedValue({ data: [
      { id: 're_done', amount: 5000, status: 'succeeded', created: Math.floor(Date.now() / 1000), metadata: { bookingId: String(booking._id) } },
    ], has_more: false });
    const res = response();
    await approveCancellationRequest({ user: { _id: adminId }, params: { id: String(request._id) }, body: { amount: 40 } } as any, res as any);
    expect(res.body).toMatchObject({ success: true });
    expect(mocks.refund).toHaveBeenCalledOnce();
    expect((await Booking.findById(booking._id).lean())?.payment?.refundAmount).toBe(90);
  });

  it('admin: a refund Stripe holds without a ledger fact or operation key blocks a new refund', async () => {
    // Issued before the request had an operation key: Stripe has it, the
    // booking and the Payment ledger never recorded it.
    const booking = await seed({ status: 'dispute', statusBeforeDispute: 'in_progress' });
    const request = await CancellationRequest.create({ booking: booking._id, requestedBy: customerId, requestedRole: 'customer',
      status: 'escalated', reason: 'Stop' });
    mocks.refundList.mockResolvedValue({ data: [{ id: 're_legacy', amount: 5000, status: 'succeeded',
      created: Math.floor(Date.now() / 1000), metadata: { bookingId: String(booking._id), refundKind: 'booking' } }], has_more: false });
    const res = response();
    await approveCancellationRequest({ user: { _id: adminId }, params: { id: String(request._id) }, body: { amount: 50 } } as any, res as any);
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('REFUND_RECONCILIATION_REQUIRED');
    expect(mocks.refund).not.toHaveBeenCalled();
    expect((await CancellationRequest.findById(request._id))?.status).toBe('escalated');
    expect((await Booking.findById(booking._id).lean())?.payment?.status).toBe('authorized');
  });

  it('admin: a partial refund on a started legacy booking without totalWithVat keeps the remainder billable', async () => {
    const booking = await seed({ status: 'dispute', statusBeforeDispute: 'in_progress',
      payment: { status: 'authorized', method: 'card', stripePaymentIntentId: 'pi_r3', stripeChargeId: 'ch_r3',
        currency: 'EUR', amount: 100, reverseCharge: false, authorizedAt: utcDay(-19) } });
    const request = await CancellationRequest.create({ booking: booking._id, requestedBy: customerId, requestedRole: 'customer',
      status: 'escalated', reason: 'Stop' });
    // Reservation identities per resource, split into past and future days.
    const reservationIds = async () => {
      const rows = await CalendarReservation.find({ sourceType: 'booking', sourceId: booking._id }).lean();
      const ids = (userId: Types.ObjectId, past: boolean) => rows
        .filter((row: any) => String(row.userId) === String(userId) && (new Date(row.startAt) < utcDay(0)) === past)
        // The calendar is rewritten (new row ids): a slot's identity is its user and time.
        .map((row: any) => `${new Date(row.startAt).toISOString()}/${new Date(row.endAt).toISOString()}`).sort();
      return { proPast: ids(proId, true), proFuture: ids(proId, false), empPast: ids(employeeId, true), empFuture: ids(employeeId, false) };
    };
    const before = await reservationIds();
    expect(before.proPast.length && before.proFuture.length && before.empPast.length && before.empFuture.length).toBeGreaterThan(0);
    const res = response();
    await approveCancellationRequest({ user: { _id: adminId }, params: { id: String(request._id) }, body: { amount: 40 } } as any, res as any);
    expect(res.body).toMatchObject({ success: true });
    const current = await Booking.findById(booking._id).lean();
    expect(current?.payment?.status).toBe('partially_refunded');
    expect(current?.payment?.refundAmount).toBe(40);
    // Past planned days and their resources stay; only future days are unplanned.
    expect(current?.resourcePlan?.map((entry: any) => entry.days.length)).toEqual([2, 1]);
    expect(current?.assignedTeamMembers?.map(String).sort()).toEqual([String(proId), String(employeeId)].sort());
    // Exactly the past reservations of both resources survive; every future one is released.
    const after = await reservationIds();
    expect(after).toEqual({ proPast: before.proPast, proFuture: [], empPast: before.empPast, empFuture: [] });
    // The remainder is invoiced (in the background; let it finish here).
    await vi.waitFor(async () => {
      const invoiced = await Booking.findById(booking._id).lean();
      expect(invoiced?.payment?.invoiceNumber).toBeTruthy();
      expect(invoiced?.payment?.supplierInvoiceNumber).toBeTruthy();
    }, { timeout: 15000 });
    await vi.waitFor(() => expect(mocks.dispatch.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 15000 });
  });

  it('admin: a full-refund retry after the ledger write failed still reconciles the refund', async () => {
    const booking = await seed({ status: 'dispute', statusBeforeDispute: 'in_progress' });
    const request = await CancellationRequest.create({ booking: booking._id, requestedBy: customerId, requestedRole: 'customer',
      status: 'escalated', reason: 'Stop' });
    const run = async () => {
      const res = response();
      await approveCancellationRequest({ user: { _id: adminId }, params: { id: String(request._id) }, body: {} } as any, res as any);
      return res;
    };
    // booking.save() succeeds (payment becomes 'refunded'); the ledger write fails.
    vi.spyOn(Payment, 'findOneAndUpdate').mockRejectedValueOnce(new Error('primary stepped down'));
    const first = await run();
    vi.restoreAllMocks();
    expect(first.statusCode).toBe(503);
    expect(first.body.code).toBe('REFUND_RECONCILIATION_REQUIRED');
    expect((await Booking.findById(booking._id).lean())?.payment?.status).toBe('refunded');
    const [params] = mocks.refund.mock.calls[0];
    mocks.refundList.mockResolvedValue({ data: [{ id: `re_${params.amount}`, amount: params.amount, status: 'succeeded',
      created: Math.floor(Date.now() / 1000), metadata: params.metadata }], has_more: false });
    expect(params.amount).toBe(13251);
    const retry = await run();
    expect(retry.body).toMatchObject({ success: true });
    expect(retry.body.data.refundAmount).toBe(132.51);
    expect(mocks.refund).toHaveBeenCalledOnce();
    const approved = await CancellationRequest.findById(request._id).lean();
    expect(approved?.status).toBe('approved');
    expect(approved?.refundAmount).toBe(132.51);
    const ledger = (await Payment.findOne({ booking: booking._id }).lean())?.refunds;
    expect(ledger).toHaveLength(1);
    expect(ledger?.[0]).toMatchObject({ amount: 132.51, refundId: 're_13251' });
  });
});
