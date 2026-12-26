/**
 * Round 3b, client remarks 22a/22b/24a/24b (multi-resource planning engine).
 *
 * Disposable-DB tests: run only with a test-named FIXERA_TEST_MONGODB_URI
 * (single-node replica set, the calendar writes use transactions).
 */
import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DateTime } from 'luxon';

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = testUri && /test/i.test(testUri) ? describe : describe.skip;

vi.hoisted(() => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'round3b-test-jwt-secret';
  process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_round3b-disposable';
});
vi.mock('../../utils/notifications/notify', () => ({ notify: vi.fn() }));

import Booking from '../../models/booking';
import CalendarReservation from '../../models/calendarReservation';
import {
  buildProjectScheduleProposals,
  buildProjectScheduleWindow,
  getProjectAvailableSlotsForDate,
  validateProjectScheduleSelection,
} from '../../utils/scheduleEngine';
import { requestBookingReschedule, respondToBookingReschedule } from '../../handlers/Booking/payment-integration';
import { bookingCalendarOccupancies, reserveBookingCalendar } from '../../utils/support/bookingCalendar';
import { createBooking } from '../../handlers/Booking';
import { getProjectTeamAvailability } from '../../handlers/Project';

const TZ = 'Europe/Brussels';
const response = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn() });
const planSummary = (plan: any[] | undefined) => (plan || []).map((entry) => ({
  resourceId: String(entry.resourceId),
  days: entry.days.map((d: any) => new Date(d).toISOString().slice(0, 10)).sort(),
}));
const localDay = (key: string) => DateTime.fromISO(key, { zone: TZ }).startOf('day').toJSDate();
const localTime = (key: string, time: string) => DateTime.fromISO(`${key}T${time}`, { zone: TZ }).toJSDate();
const localKey = (date: Date) => DateTime.fromJSDate(date, { zone: 'utc' }).setZone(TZ).toISODate();
const weekAvailability = () => Object.fromEntries(
  ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'].map((key) => [key, { available: true, startTime: '09:00', endTime: '17:00' }]),
);
const dayKeysBetween = (from: string, to: string) => {
  const keys: string[] = [];
  let cursor = DateTime.fromISO(from);
  const end = DateTime.fromISO(to);
  while (cursor <= end) {
    keys.push(cursor.toISODate()!);
    cursor = cursor.plus({ days: 1 });
  }
  return keys;
};

// The client's exact BK-2026-000128 situation: Farouk (professional), Michal
// and Mo; at least 2 resources, 70% overlap, 10 execution days. 30 Oct is a
// company closure, Michal is away 29 Oct - 5 Nov and Mo is away 6 - 15 Nov.
describeDb('round 3b #22a/#22b: day-mode multi-resource planning', () => {
  const farouk = new Types.ObjectId();
  const michal = new Types.ObjectId();
  const mo = new Types.ObjectId();
  const customer = new Types.ObjectId();
  const project = new Types.ObjectId();
  const existingBooking = new Types.ObjectId();
  const ids = () => ({ farouk: String(farouk), michal: String(michal), mo: String(mo) });
  const michalAway = dayKeysBetween('2026-10-29', '2026-11-05');
  const moAway = dayKeysBetween('2026-11-06', '2026-11-15');

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-20T08:00:00Z'));
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    await mongoose.connect(testUri!, { dbName: `r3b_days_${process.pid}_${Date.now().toString(36)}`, autoCreate: false, autoIndex: false });
    await mongoose.connection.collection('users').insertMany([
      {
        _id: farouk, name: 'Farouk', email: 'farouk-r3b@test.example', role: 'professional', professionalStatus: 'approved',
        businessInfo: { timezone: TZ, country: 'BE' }, companyAvailability: weekAvailability(),
        companyBlockedDates: [{ date: localDay('2026-10-30'), reason: 'Closure', isHoliday: false }],
      },
      {
        _id: michal, name: 'Michal', email: 'michal-r3b@test.example', role: 'employee', employee: { companyId: String(farouk), isActive: true },
        blockedDates: michalAway.map((key) => ({ date: localDay(key), reason: 'Away' })),
      },
      {
        _id: mo, name: 'Mo', email: 'mo-r3b@test.example', role: 'employee', employee: { companyId: String(farouk), isActive: true },
        blockedDates: moAway.map((key) => ({ date: localDay(key), reason: 'Away' })),
      },
      { _id: customer, name: 'Ibtissam', email: 'customer-r3b@test.example', role: 'customer', location: { type: 'Point', coordinates: [4.3, 50.9], country: 'BE' } },
    ]);
    await mongoose.connection.collection('projects').insertOne({
      _id: project, professionalId: farouk, title: 'Round 3b 22a planning', status: 'published',
      resources: [String(farouk), String(michal), String(mo)], minResources: 2, minOverlapPercentage: 70,
      executionDuration: { value: 10, unit: 'days' }, timeMode: 'days',
      subprojects: [{ name: 'Package', pricing: { type: 'fixed', amount: 1000 }, executionDuration: { value: 10, unit: 'days' } }],
    });
    await CalendarReservation.createCollection();
    await CalendarReservation.createIndexes();
    await mongoose.connection.createCollection('counters');
  });
  afterAll(async () => { await mongoose.connection.db!.dropDatabase(); await mongoose.disconnect(); vi.useRealTimers(); });

  const expectValidPlan = (plan: ReturnType<typeof planSummary>, startKey: string, endKey: string) => {
    const { farouk: f, michal: mi, mo: m } = ids();
    const daysOf = (id: string) => plan.find((entry) => entry.resourceId === id)?.days ?? [];
    // Minimum execution = 1 resource full time + the others per overlap %:
    // 10 + 10 x (2 - 1) x 70% = 17 resource-days.
    expect(plan.reduce((sum, entry) => sum + entry.days.length, 0)).toBe(17);
    const allDays = Array.from(new Set(plan.flatMap((entry) => entry.days))).sort();
    expect(allDays).toHaveLength(10);
    expect(allDays[0]).toBe(startKey);
    expect(allDays[allDays.length - 1]).toBe(endKey);
    // Nobody is planned on a day they are unavailable.
    for (const key of daysOf(mi)) expect(michalAway, `Michal ${key}`).not.toContain(key);
    for (const key of daysOf(m)) expect(moAway, `Mo ${key}`).not.toContain(key);
    for (const entry of plan) expect(entry.days, entry.resourceId).not.toContain('2026-10-30');
    return { daysOf, f, mi, m };
  };

  it('22a: plans Michal on 6 Nov instead of prolonging Mo to 16 Nov', async () => {
    expect(await validateProjectScheduleSelection({ projectId: String(project), subprojectIndex: 0, startDate: '2026-10-28' })).toEqual({ valid: true });
    const window = await buildProjectScheduleWindow({ projectId: String(project), subprojectIndex: 0, startDate: '2026-10-28' });
    expect(window).toBeTruthy();
    expect(localKey(window!.scheduledExecutionEndDate)).toBe('2026-11-11');
    const plan = planSummary((window as any).resourcePlan);
    const { daysOf, f, mi, m } = expectValidPlan(plan, '2026-10-28', '2026-11-11');
    expect(daysOf(f)).toEqual(['2026-10-28', '2026-10-29', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-09', '2026-11-10', '2026-11-11']);
    expect(daysOf(mi)).toContain('2026-11-06');
    expect(daysOf(m)).not.toContain('2026-11-16');
    expect([...daysOf(mi), ...daysOf(m)]).toHaveLength(7);
  });

  it('22a: the customer proposals use the same per-day planning (no 13-day window)', async () => {
    const proposals = await buildProjectScheduleProposals(String(project), 0);
    expect(proposals?.earliestProposal).toBeTruthy();
    // Earliest start 21 Oct (all free) finishes in 10 working days + closure day.
    const start = localKey(new Date(proposals!.earliestProposal!.start));
    const window = await buildProjectScheduleWindow({ projectId: String(project), subprojectIndex: 0, startDate: start! });
    expect(localKey(new Date(proposals!.earliestProposal!.executionEnd))).toBe(localKey(window!.scheduledExecutionEndDate));
  });

  it('22a: a new booking persists that plan and reserves only planned person-days', async () => {
    const res = response();
    await createBooking({ user: { _id: String(customer) }, body: {
      bookingType: 'project', projectId: String(project), selectedSubprojectIndex: 0,
      preferredStartDate: '2026-10-28',
      rfqData: { serviceType: 'Painting', description: 'Round 3b 22a booking' },
    } } as any, res as any, vi.fn());
    expect(res.status).toHaveBeenCalledWith(201);
    const created = await Booking.findOne({ 'rfqData.description': 'Round 3b 22a booking' });
    try {
      const plan = planSummary(created!.resourcePlan as any);
      expectValidPlan(plan, '2026-10-28', '2026-11-11');
      expect(await CalendarReservation.countDocuments({ sourceId: created!._id, userId: mo, startAt: { $gte: new Date('2026-11-16T00:00:00Z') } })).toBe(0);
    } finally {
      if (created) { await CalendarReservation.deleteMany({ sourceId: created._id }); await Booking.deleteOne({ _id: created._id }); }
    }
  });

  it('22b: an accepted reschedule re-plans from scratch with the shortest execution', async () => {
    // The booking as the client saw it: Farouk + Mo, prolonged to 16 Nov.
    const oldFarouk = ['2026-10-28', '2026-10-29', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-16'];
    const oldMo = ['2026-10-28', '2026-10-29', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-16'];
    await mongoose.connection.collection('bookings').insertOne({
      _id: existingBooking, bookingNumber: 'R3B-22B', customer, professional: farouk, project, bookingType: 'project', status: 'booked',
      selectedSubprojectIndex: 0, location: { type: 'Point', coordinates: [4.3, 50.9] },
      rfqData: { serviceType: 'Painting', description: 'Round 3b reschedule' },
      vatDecision: { action: 'standard_rate', appliedRate: 21, standardRate: 21 }, quote: { amount: 1000 },
      assignedTeamMembers: [farouk, mo],
      resourcePlan: [
        { resourceId: farouk, days: oldFarouk.map((key) => new Date(`${key}T00:00:00Z`)) },
        { resourceId: mo, days: oldMo.map((key) => new Date(`${key}T00:00:00Z`)) },
      ],
      scheduledStartDate: localDay('2026-10-28'), scheduledExecutionEndDate: localTime('2026-11-16', '17:00'),
      scheduleTimeZone: TZ,
    });
    const requested = response();
    await requestBookingReschedule({ params: { bookingId: String(existingBooking) }, body: { scheduledStartDate: '2026-11-06', reason: 'Move work' }, user: { _id: String(farouk) } } as any, requested as any);
    expect(requested.json.mock.calls[0]?.[0]).toMatchObject({ success: true });
    const accepted = response();
    await respondToBookingReschedule({ params: { bookingId: String(existingBooking) }, body: { action: 'accept' }, user: { _id: String(customer) } } as any, accepted as any);
    expect(accepted.json.mock.calls[0]?.[0]).toMatchObject({ success: true });

    const saved = await Booking.findById(existingBooking);
    const plan = planSummary(saved!.resourcePlan as any);
    const { daysOf, f, mi, m } = expectValidPlan(plan, '2026-11-06', '2026-11-19');
    expect(daysOf(f)).toEqual(['2026-11-06', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19']);
    // Michal (free from 6 Nov) is chosen; the old Mo days are not carried over.
    expect(daysOf(mi)).toEqual(['2026-11-06', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-16']);
    expect(daysOf(m)).toEqual([]);
    expect(localKey(saved!.scheduledExecutionEndDate!)).toBe('2026-11-19');
    expect(saved!.assignedTeamMembers.map(String).sort()).toEqual([f, mi].sort());
  });
});

// Hour mode: professional + 2 employees, at least 2 required.
describeDb('round 3b #24a/#24b: hour-mode multi-resource availability', () => {
  const pro = new Types.ObjectId();
  const emp1 = new Types.ObjectId();
  const emp2 = new Types.ObjectId();
  const customer = new Types.ObjectId();
  const project = new Types.ObjectId();
  const proBusyBooking = new Types.ObjectId();

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-20T08:00:00Z'));
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    await mongoose.connect(testUri!, { dbName: `r3b_hours_${process.pid}_${Date.now().toString(36)}`, autoCreate: false, autoIndex: false });
    await mongoose.connection.collection('users').insertMany([
      {
        _id: pro, name: 'Hour Pro', email: 'hour-pro-r3b@test.example', role: 'professional', professionalStatus: 'approved',
        businessInfo: { timezone: TZ, country: 'BE' }, companyAvailability: weekAvailability(),
        // The professional is unavailable on 29 Oct.
        blockedDates: [{ date: localDay('2026-10-29'), reason: 'Away' }],
      },
      { _id: emp1, name: 'Emp One', email: 'emp1-r3b@test.example', role: 'employee', employee: { companyId: String(pro), isActive: true },
        // 3 Nov: Emp One is busy 12:00-17:00 (still >= 3 free hours).
        blockedRanges: [{ startDate: localTime('2026-11-03', '12:00'), endDate: localTime('2026-11-03', '17:00'), reason: 'Busy' }] },
      { _id: emp2, name: 'Emp Two', email: 'emp2-r3b@test.example', role: 'employee', employee: { companyId: String(pro), isActive: true },
        blockedDates: [{ date: localDay('2026-11-03'), reason: 'Away' }] },
      { _id: customer, name: 'Hour Customer', email: 'hour-customer-r3b@test.example', role: 'customer', location: { type: 'Point', coordinates: [4.3, 50.9], country: 'BE' } },
    ]);
    // The pro is also away on 30 Oct and busy 10:00-14:00 on 3 Nov: on 3 Nov
    // two resources each have >= 3 free hours, but never at the same time.
    await mongoose.connection.collection('users').updateOne({ _id: pro }, {
      $push: { blockedDates: { date: localDay('2026-10-30'), reason: 'Away' } },
      $set: { blockedRanges: [{ startDate: localTime('2026-11-03', '10:00'), endDate: localTime('2026-11-03', '14:00'), reason: 'Busy' }] },
    } as any);
    await mongoose.connection.collection('projects').insertOne({
      _id: project, professionalId: pro, title: 'Round 3b 24 hour planning', status: 'published',
      resources: [String(pro), String(emp1), String(emp2)], minResources: 2, minOverlapPercentage: 100,
      executionDuration: { value: 2, unit: 'hours' }, bufferDuration: { value: 1, unit: 'hours' }, timeMode: 'hours',
      subprojects: [{ name: 'Package', pricing: { type: 'fixed', amount: 100 }, executionDuration: { value: 2, unit: 'hours' }, buffer: { value: 1, unit: 'hours' } }],
    });
    // The professional already has another hour booking 28 Oct 10:00-12:00 (+1h buffer).
    // Emp One works another booking all day on 30 Oct.
    await mongoose.connection.collection('bookings').insertOne({
      _id: new Types.ObjectId(), bookingNumber: 'R3B-EMP1-BUSY', customer, professional: pro, project: new Types.ObjectId(), bookingType: 'project', status: 'booked',
      assignedTeamMembers: [emp1], scheduledStartDate: localTime('2026-10-30', '09:00'),
      scheduledExecutionEndDate: localTime('2026-10-30', '17:00'), scheduleTimeZone: TZ,
    });
    await mongoose.connection.collection('bookings').insertOne({
      _id: proBusyBooking, bookingNumber: 'R3B-PRO-BUSY', customer, professional: pro, project: new Types.ObjectId(), bookingType: 'project', status: 'booked',
      assignedTeamMembers: [pro], scheduledStartDate: localTime('2026-10-28', '10:00'),
      scheduledExecutionEndDate: localTime('2026-10-28', '12:00'),
      scheduledBufferStartDate: localTime('2026-10-28', '12:00'), scheduledBufferEndDate: localTime('2026-10-28', '13:00'),
      scheduledStartTime: '10:00', scheduledEndTime: '12:00', scheduleTimeZone: TZ,
    });
    await CalendarReservation.createCollection();
    await CalendarReservation.createIndexes();
    await mongoose.connection.createCollection('counters');
    const busy = await Booking.findById(proBusyBooking);
    await reserveBookingCalendar(busy as any);
  });
  afterAll(async () => { await mongoose.connection.db!.dropDatabase(); await mongoose.disconnect(); vi.useRealTimers(); });

  const blockedDayKeys = async () => {
    const res = response();
    await getProjectTeamAvailability({
      params: { id: String(project) },
      query: { subprojectIndex: '0', startDate: '2026-10-26T00:00:00Z', endDate: '2026-11-06T00:00:00Z' },
      headers: {},
    } as any, res as any);
    const payload = res.json.mock.calls[0]?.[0];
    expect(payload?.success).toBe(true);
    return new Set<string>((payload.blockedDates as string[]).map((iso) => localKey(new Date(iso))!));
  };

  it('24a: the employees cover a day the professional is unavailable', async () => {
    const slots = await getProjectAvailableSlotsForDate({ projectId: String(project), subprojectIndex: 0, startDate: '2026-10-29' });
    expect(slots?.mode).toBe('hours');
    expect(slots?.slots).toContain('09:00');
    expect(slots?.slots).toContain('14:00');
    expect(await validateProjectScheduleSelection({ projectId: String(project), subprojectIndex: 0, startDate: '2026-10-29', startTime: '09:00' })).toEqual({ valid: true });
    const window = await buildProjectScheduleWindow({ projectId: String(project), subprojectIndex: 0, startDate: '2026-10-29', startTime: '09:00' });
    expect(window?.assignedTeamMembers.map(String).sort()).toEqual([String(emp1), String(emp2)].sort());
    // Buffer stays right after the execution on the same day.
    expect(window?.scheduledBufferEndDate.toISOString()).toBe(localTime('2026-10-29', '12:00').toISOString());
  });

  it('24a: the calendar day list and the time-slot list agree', async () => {
    const blocked = await blockedDayKeys();
    expect(blocked.has('2026-10-29')).toBe(false);
    // Only one resource left on 30 Oct: no slots and the date is not offered.
    const slots30 = await getProjectAvailableSlotsForDate({ projectId: String(project), subprojectIndex: 0, startDate: '2026-10-30' });
    expect(slots30?.slots).toEqual([]);
    expect(blocked.has('2026-10-30')).toBe(true);
    // 3 Nov: two resources are "available" by day but share no 3-hour window.
    const slots3 = await getProjectAvailableSlotsForDate({ projectId: String(project), subprojectIndex: 0, startDate: '2026-11-03' });
    expect(slots3?.slots).toEqual([]);
    expect(blocked.has('2026-11-03')).toBe(true);
    for (const key of ['2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30', '2026-11-02', '2026-11-03']) {
      const slots = await getProjectAvailableSlotsForDate({ projectId: String(project), subprojectIndex: 0, startDate: key });
      expect(blocked.has(key), key).toBe((slots?.slots.length ?? 0) === 0);
    }
  });

  it('24b: a booking only blocks the attending (available) resources', async () => {
    const res = response();
    await createBooking({ user: { _id: String(customer) }, body: {
      bookingType: 'project', projectId: String(project), selectedSubprojectIndex: 0,
      preferredStartDate: '2026-10-28', preferredStartTime: '10:00', timeZone: TZ,
      rfqData: { serviceType: 'Painting', description: 'Round 3b 24b booking' },
    } } as any, res as any, vi.fn());
    expect(res.status).toHaveBeenCalledWith(201);
    const created = await Booking.findOne({ 'rfqData.description': 'Round 3b 24b booking' });
    expect(created).toBeTruthy();
    expect(created!.scheduledStartTime).toBe('10:00');
    expect(created!.assignedTeamMembers.map(String).sort()).toEqual([String(emp1), String(emp2)].sort());
    expect(bookingCalendarOccupancies(created as any).map((o) => o.userId).sort()).toEqual([String(emp1), String(emp2)].sort());
    expect(await CalendarReservation.countDocuments({ sourceId: created!._id, userId: pro })).toBe(0);
    expect(await CalendarReservation.countDocuments({ sourceId: created!._id })).toBeGreaterThan(0);
    // 28 Oct 10:00 is now taken by emp1+emp2 and the pro is busy: nothing left.
    const slots = await getProjectAvailableSlotsForDate({ projectId: String(project), subprojectIndex: 0, startDate: '2026-10-28' });
    expect(slots?.slots).not.toContain('10:00');
    expect(slots?.slots).not.toContain('11:00');
    expect((await validateProjectScheduleSelection({ projectId: String(project), subprojectIndex: 0, startDate: '2026-10-28', startTime: '10:00' })).valid).toBe(false);
  });

  it('24b: with exactly the minimum free, both attend; the busy third never does', async () => {
    // 14:00: everyone is free, only the minimum (2) attend.
    const window = await buildProjectScheduleWindow({ projectId: String(project), subprojectIndex: 0, startDate: '2026-10-28', startTime: '14:00' });
    expect(window?.assignedTeamMembers).toHaveLength(2);
  });

  it('24b: a resource busy for part of the window never attends, whatever the overlap %', async () => {
    // The professional has another appointment 2 Nov 15:00-16:00; the project
    // allows 50% overlap. A 14:00-16:00 booking (+ buffer) must not put the
    // professional on it: blocking their calendar there is a double booking.
    await mongoose.connection.collection('projects').updateOne({ _id: project }, { $set: { minOverlapPercentage: 50 } });
    await mongoose.connection.collection('bookings').insertOne({
      _id: new Types.ObjectId(), bookingNumber: 'R3B-PRO-PARTIAL', customer, professional: pro, project: new Types.ObjectId(), bookingType: 'project', status: 'booked',
      assignedTeamMembers: [pro], scheduledStartDate: localTime('2026-11-02', '15:00'),
      scheduledExecutionEndDate: localTime('2026-11-02', '16:00'), scheduledStartTime: '15:00', scheduledEndTime: '16:00', scheduleTimeZone: TZ,
    });
    try {
      const window = await buildProjectScheduleWindow({ projectId: String(project), subprojectIndex: 0, startDate: '2026-11-02', startTime: '14:00' });
      expect(window?.assignedTeamMembers.map(String).sort()).toEqual([String(emp1), String(emp2)].sort());
    } finally {
      await mongoose.connection.collection('projects').updateOne({ _id: project }, { $set: { minOverlapPercentage: 100 } });
    }
  });
});
