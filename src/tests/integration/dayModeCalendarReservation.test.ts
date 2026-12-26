import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Final Touches Part 3, point 2 (round 3): a one-resource day-mode project
 * offers a day when at least 3 working hours are free. Tue 1 Dec has another
 * booking's 09:00-10:00 buffer and a 10:00-13:00 personal block, so 13:00-17:00
 * is free and the day is offered. Paying for it must not fail with "That time
 * was just reserved" (the calendar reservation must use the same rule), while a
 * day that is really taken still rejects the second booking.
 */

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = testUri && /test/i.test(testUri) ? describe : describe.skip;

vi.hoisted(() => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
  process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_day_mode_reservation';
  process.env.STRIPE_PLATFORM_COMMISSION_PERCENT = '0';
});

const mocks = vi.hoisted(() => ({
  intentCreate: vi.fn(),
  intentRetrieve: vi.fn(),
  intentCancel: vi.fn(),
  intentUpdate: vi.fn(async () => ({})),
  refundCreate: vi.fn(async () => ({ id: 're_conflict', status: 'succeeded' })),
  constructEvent: vi.fn(),
  notify: vi.fn(async () => ({})),
  paidNotify: vi.fn(async () => undefined),
}));

vi.mock('../../services/stripe', () => ({
  stripe: {
    paymentIntents: {
      create: mocks.intentCreate,
      retrieve: mocks.intentRetrieve,
      cancel: mocks.intentCancel,
      update: mocks.intentUpdate,
    },
    refunds: { create: mocks.refundCreate, list: vi.fn(async () => ({ data: [] })), retrieve: vi.fn() },
    transfers: { create: vi.fn(), createReversal: vi.fn() },
    charges: { retrieve: vi.fn() },
    balanceTransactions: { retrieve: vi.fn() },
    webhooks: { constructEvent: mocks.constructEvent },
  },
  STRIPE_CONFIG: {
    environment: 'test',
    defaultCurrency: 'EUR',
    supportedCurrencies: ['EUR', 'USD', 'GBP'],
    commissionPercent: 0,
    webhookSecret: 'whsec_test',
    frontendUrl: 'http://localhost:3000',
  },
}));
vi.mock('../../utils/notifications/notify', () => ({ notify: mocks.notify, notifyAsync: vi.fn() }));
vi.mock('../../utils/notifications/bookingPaymentNotify', () => ({ notifyBookingPaymentConfirmed: mocks.paidNotify }));
vi.mock('../../utils/notifications/milestonePaymentDue', () => ({ notifyMilestonePaymentDue: vi.fn(async () => ({})) }));

import Booking from '../../models/booking';
import CalendarReservation from '../../models/calendarReservation';
import CheckoutSession from '../../models/checkoutSession';
import StripeEvent from '../../models/stripeEvent';
import User from '../../models/user';
import { confirmPayment, createPaymentIntent } from '../../handlers/Stripe/payment';
import { createBooking } from '../../handlers/Booking';
import { findBookingCalendarConflictsForSchedule, reserveBookingCalendar } from '../../utils/support/bookingCalendar';
import Payment from '../../models/payment';

const response = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = vi.fn((code: number) => { res.statusCode = code; return res; });
  res.json = vi.fn((body: any) => { res.body = body; return res; });
  res.send = vi.fn((body: any) => { res.body = body; return res; });
  return res;
};

const professional = new Types.ObjectId();
const customer = new Types.ObjectId();
const otherCustomer = new Types.ObjectId();
const project = new Types.ObjectId();
const ZONE = 'Europe/Brussels';
let intentCounter = 0;

const location = { type: 'Point', coordinates: [4.35, 50.85], address: 'Main street 1', city: 'Antwerp', country: 'BE', postalCode: '2000' };

const startCheckout = async (startDate: string, who = customer) => {
  const res = response();
  await createBooking({
    user: { _id: String(who) },
    body: {
      bookingType: 'project',
      projectId: String(project),
      selectedSubprojectIndex: 0,
      preferredStartDate: startDate,
      paymentAtCheckout: true,
      timeZone: ZONE,
      rfqData: { serviceType: 'Painting', description: 'Paint the hall' },
    },
  } as any, res as any, vi.fn());
  return res;
};

const bookingFields = (overrides: Record<string, unknown>) => ({
  customer: otherCustomer, professional, project, bookingType: 'project', status: 'booked',
  location: { type: 'Point', coordinates: [4.35, 50.85], country: 'BE' },
  rfqData: { serviceType: 'Painting', description: 'Other booking' },
  vatDecision: { action: 'standard_rate', country: 'BE', standardRate: 21, appliedRate: 21, answers: [] },
  quote: { amount: 100, currency: 'EUR', description: 'Other booking' },
  assignedTeamMembers: [professional],
  scheduleTimeZone: ZONE,
  ...overrides,
});

/** BK-2026-000136: Mon 30 Nov 09:00-17:00 with a 1 hour buffer on Tue 1 Dec 09:00-10:00 (CET). */
const createMondayBookingWithTuesdayBuffer = async () => {
  const booking = await Booking.create(bookingFields({
    scheduledStartDate: new Date('2026-11-29T23:00:00Z'),
    scheduledExecutionEndDate: new Date('2026-11-30T16:00:00Z'),
    scheduledBufferStartDate: new Date('2026-12-01T08:00:00Z'),
    scheduledBufferEndDate: new Date('2026-12-01T09:00:00Z'),
    scheduledBufferUnit: 'hours',
  }));
  await reserveBookingCalendar(booking as any);
  return booking;
};

describeDb('FT3-2 day-mode reservation uses the >=3 free hours rule (disposable Mongo)', () => {
  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-26T09:00:00Z'));
    await mongoose.connect(testUri!, { dbName: `ft3_daymode_${process.pid}_${Date.now().toString(36)}`, autoCreate: false, autoIndex: false });
    const availability = Object.fromEntries(['monday', 'tuesday', 'wednesday', 'thursday', 'friday'].map(key => [key, { available: true, startTime: '09:00', endTime: '17:00' }]));
    await mongoose.connection.collection('users').insertMany([
      { _id: new Types.ObjectId(), name: 'Admin', email: 'daymode-admin@test.example', role: 'admin' },
      {
        _id: professional, name: 'Day Pro', email: 'daymode-pro@test.example', role: 'professional', professionalStatus: 'approved',
        businessInfo: { timezone: ZONE, country: 'BE' }, companyAvailability: availability,
        stripe: { accountId: 'acct_daymode', chargesEnabled: true, payoutsEnabled: true },
        // Personal block Tue 1 Dec 10:00-13:00 CET.
        blockedRanges: [{ startDate: new Date('2026-12-01T09:00:00Z'), endDate: new Date('2026-12-01T12:00:00Z'), reason: 'Personal' }],
      },
      { _id: customer, name: 'Day Customer', email: 'daymode-customer@test.example', role: 'customer', location, points: 0 },
      { _id: otherCustomer, name: 'Other Customer', email: 'daymode-other@test.example', role: 'customer', location },
    ]);
    await mongoose.connection.collection('projects').insertOne({
      _id: project, professionalId: professional, title: 'Hall painting', status: 'published',
      resources: [String(professional)], minResources: 1, minOverlapPercentage: 100,
      executionDuration: { value: 1, unit: 'days' }, timeMode: 'days', distance: { countryCode: 'BE' },
      subprojects: [{ name: 'Package', pricing: { type: 'fixed', amount: 100 }, executionDuration: { value: 1, unit: 'days' } }],
    });
    await CalendarReservation.createCollection();
    await CalendarReservation.createIndexes();
    await mongoose.connection.createCollection('counters');
    await Promise.all([Payment.syncIndexes(), StripeEvent.syncIndexes(), CheckoutSession.syncIndexes()]);
  });

  afterAll(async () => {
    await mongoose.connection.db!.dropDatabase();
    await mongoose.disconnect();
    vi.useRealTimers();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    await Promise.all([
      Booking.deleteMany({}),
      Payment.deleteMany({}),
      CheckoutSession.deleteMany({}),
      CalendarReservation.deleteMany({}),
      StripeEvent.deleteMany({}),
    ]);
    mocks.intentCreate.mockImplementation(async (params: any) => {
      intentCounter += 1;
      const id = `pi_daymode_${intentCounter}`;
      return { id, client_secret: `${id}_secret`, status: 'requires_payment_method', amount: params.amount, metadata: params.metadata };
    });
    mocks.intentRetrieve.mockImplementation(async (id: string) => ({ id, status: 'succeeded', latest_charge: `ch_${id}`, currency: 'eur', amount: 12100, metadata: {} }));
  });

  it('books Tue 1 Dec (4 free hours after a buffer and a personal block) without a reservation conflict', async () => {
    const other = await createMondayBookingWithTuesdayBuffer();

    const started = await startCheckout('2026-12-01');
    expect(started.statusCode).toBe(201);
    const checkoutId = started.body.checkout.id;
    const session = await CheckoutSession.findById(checkoutId).lean();
    // Day mode: the window starts at local midnight of Tue 1 Dec.
    expect(new Date(session!.bookingData.scheduledStartDate).toISOString()).toBe('2026-11-30T23:00:00.000Z');

    const intent = await createPaymentIntent(checkoutId, String(customer));
    expect(intent.success).toBe(true);
    const confirm = response();
    await confirmPayment({ body: { bookingId: checkoutId, paymentIntentId: intent.paymentIntentId }, user: { _id: customer } } as any, confirm as any);
    expect(confirm.body?.error?.message).toBeUndefined();
    expect(confirm.statusCode).toBe(200);
    expect(mocks.refundCreate).not.toHaveBeenCalled();

    const booking = await Booking.findById(checkoutId).lean();
    expect(booking?.status).toBe('booked');
    // The new booking holds the free working time of Tue 1 Dec; the other
    // booking keeps its buffer keys.
    const mine = await CalendarReservation.find({ sourceId: new Types.ObjectId(checkoutId) }).lean();
    const held = new Set(mine.map((row) => new Date(row.startAt).toISOString()));
    expect(held.has('2026-12-01T12:00:00.000Z')).toBe(true);
    expect(held.has('2026-12-01T15:45:00.000Z')).toBe(true);
    expect(held.has('2026-12-01T08:00:00.000Z')).toBe(false);
    expect(await CalendarReservation.countDocuments({ sourceId: other._id, startAt: new Date('2026-12-01T08:00:00Z') })).toBe(1);
  });

  it('still rejects a second day-mode booking for a day whose free hours are already taken', async () => {
    await createMondayBookingWithTuesdayBuffer();
    const first = await Booking.create(bookingFields({
      customer,
      scheduledStartDate: new Date('2026-11-30T23:00:00Z'),
      scheduledExecutionEndDate: new Date('2026-12-01T16:00:00Z'),
    }));
    await reserveBookingCalendar(first as any);

    const second = {
      _id: new Types.ObjectId(),
      professional,
      assignedTeamMembers: [professional],
      scheduleTimeZone: ZONE,
      scheduledStartDate: new Date('2026-11-30T23:00:00Z'),
      scheduledExecutionEndDate: new Date('2026-12-01T16:00:00Z'),
    };
    expect((await findBookingCalendarConflictsForSchedule({ bookingId: second._id, booking: second })).length).toBeGreaterThan(0);
    await expect(reserveBookingCalendar(second)).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
    expect(await CalendarReservation.countDocuments({ sourceId: second._id })).toBe(0);
  });

  it('tolerates only what leaves >=3 free working hours, in the conflict probe as well', async () => {
    await createMondayBookingWithTuesdayBuffer();
    const candidate = {
      _id: new Types.ObjectId(),
      professional,
      assignedTeamMembers: [professional],
      scheduleTimeZone: ZONE,
      scheduledStartDate: new Date('2026-11-30T23:00:00Z'),
      scheduledExecutionEndDate: new Date('2026-12-01T16:00:00Z'),
    };
    expect(await findBookingCalendarConflictsForSchedule({ bookingId: candidate._id, booking: candidate })).toEqual([]);

    // A meeting 11:00-16:00 CET on top of the 09:00-10:00 buffer leaves 2 free hours.
    const meetingId = new Types.ObjectId();
    await CalendarReservation.insertMany(Array.from({ length: 20 }, (_, index) => {
      const startAt = new Date(Date.parse('2026-12-01T10:00:00Z') + index * 15 * 60 * 1000);
      return {
        key: `professional:${String(professional)}:${startAt.toISOString()}`,
        sourceType: 'meeting', sourceId: meetingId, role: 'professional', userId: professional,
        startAt, endAt: new Date(startAt.getTime() + 15 * 60 * 1000),
      };
    }));
    expect((await findBookingCalendarConflictsForSchedule({ bookingId: candidate._id, booking: candidate })).length).toBeGreaterThan(0);
    await expect(reserveBookingCalendar(candidate)).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
  });

  it('keeps hour-mode bookings strict: any overlap is a conflict', async () => {
    await createMondayBookingWithTuesdayBuffer();
    // 09:00-13:00 CET overlaps the 09:00-10:00 buffer by one hour.
    const hourBooking = {
      _id: new Types.ObjectId(),
      professional,
      assignedTeamMembers: [professional],
      scheduleTimeZone: ZONE,
      scheduledStartTime: '09:00',
      scheduledStartDate: new Date('2026-12-01T08:00:00Z'),
      scheduledExecutionEndDate: new Date('2026-12-01T12:00:00Z'),
    };
    expect((await findBookingCalendarConflictsForSchedule({ bookingId: hourBooking._id, booking: hourBooking })).length).toBeGreaterThan(0);
    await expect(reserveBookingCalendar(hourBooking)).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
  });
});
