/**
 * Round 4, client remarks 24A / 24B (hour mode, professional + 2 employees).
 *
 * The client's exact project: "Paint 150km Meise (no border) with 1 resource
 * required and 3 assigned / 1d-2-1 hours" = hour mode, preparation 1 day,
 * execution 2 hours, buffer 1 hour, resources [professional, employee 1,
 * employee 2]. Run for minimum resources 1 (the 24A project) and 2 (24B).
 *
 * The professional's unavailability is stored the way the product stores it:
 * the personal calendar on the profile page saves `blockedRanges` from two
 * datetime-local inputs (it always sends `blockedDates: []`). A legacy
 * `blockedDates` day and the professional's own multi-day booking on another
 * project are covered as well.
 *
 * Every path the customer and professional UI reads is checked: the calendar
 * (`/availability` blockedDates + blockedRanges, evaluated the way the
 * booking wizard and the reschedule date picker evaluate them), the time-slot
 * list, the first-available proposal, validation, the booking window,
 * booking creation with its calendar reservations, rescheduling, and the
 * professional's and employees' calendars.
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
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'round4-test-jwt-secret';
  process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_round4-disposable';
});
vi.mock('../../utils/notifications/notify', () => ({ notify: vi.fn(), notifyAsync: vi.fn() }));

import Booking from '../../models/booking';
import CalendarReservation from '../../models/calendarReservation';
import {
  buildProjectScheduleWindow,
  getProjectAvailableSlotsForDate,
  validateProjectScheduleSelection,
} from '../../utils/scheduleEngine';
import { requestBookingReschedule, respondToBookingReschedule } from '../../handlers/Booking/payment-integration';
import { createBooking, getMyBookings } from '../../handlers/Booking';
import {
  getProjectAvailableSlots,
  getProjectScheduleProposals,
  getProjectTeamAvailability,
} from '../../handlers/Project';
import { buildBookingBlockedRanges } from '../../utils/bookingBlocks';

const TZ = 'Europe/Brussels';
const response = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn() });
const local = (key: string, time = '00:00') => DateTime.fromISO(`${key}T${time}`, { zone: TZ }).toJSDate();
const localKey = (date: Date | string) => DateTime.fromJSDate(new Date(date), { zone: 'utc' }).setZone(TZ).toISODate()!;
const localTimeOf = (date: Date | string) => DateTime.fromJSDate(new Date(date), { zone: 'utc' }).setZone(TZ).toFormat('HH:mm');
const weekAvailability = () => Object.fromEntries(
  ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'].map((key) => [key, { available: true, startTime: '09:00', endTime: '17:00' }]),
);
const EXECUTION_MS = 2 * 60 * 60 * 1000;
const BUFFER_MS = 60 * 60 * 1000;

type AvailabilityPayload = {
  success: boolean;
  timezone: string;
  blockedDates: string[];
  blockedRanges: Array<{ startDate: string; endDate: string; reason?: string }>;
  earliestBookableDate?: string;
};

/**
 * The booking wizard (ProjectBookingForm, hour mode) disables a calendar day
 * when its own slot generation, fed by /availability, finds no slot: the day
 * is in blockedDates, or every slot (2 h) or its buffer (1 h) overlaps one of
 * the returned blockedRanges.
 */
const wizardDayEnabled = (payload: AvailabilityPayload, key: string) => {
  const blockedKeys = new Set(payload.blockedDates.map((iso) => localKey(iso)));
  if (blockedKeys.has(key)) return false;
  const ranges = payload.blockedRanges.map((r) => ({ start: new Date(r.startDate).getTime(), end: new Date(r.endDate).getTime() }));
  for (let minutes = 9 * 60; minutes <= 15 * 60; minutes += 30) {
    const start = local(key, `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`).getTime();
    const end = start + EXECUTION_MS;
    const overlaps = (a: number, b: number) => ranges.some((r) => a < r.end && b > r.start);
    if (!overlaps(start, end) && !overlaps(end, end + BUFFER_MS)) return true;
  }
  return false;
};

/** The reschedule date picker (AvailabilityDatePicker) blocks every day a range touches. */
const pickerDayEnabled = (payload: AvailabilityPayload, key: string) => {
  const blockedKeys = new Set(payload.blockedDates.map((iso) => localKey(iso)));
  if (blockedKeys.has(key)) return false;
  return !payload.blockedRanges.some((r) => localKey(r.startDate) <= key && key <= localKey(r.endDate));
};

describeDb('round 4 #24A/#24B: hour mode, professional unavailable, employees free', () => {
  const pro = new Types.ObjectId();
  const emp1 = new Types.ObjectId();
  const emp2 = new Types.ObjectId();
  const customer = new Types.ObjectId();
  const projectMin1 = new Types.ObjectId();
  const projectMin2 = new Types.ObjectId();
  // Same project, durations only on the package (no project-level fields).
  const projectPackageOnly = new Types.ObjectId();
  const otherProject = new Types.ObjectId();
  const resources = [String(pro), String(emp1), String(emp2)];
  const createdBookingIds: Types.ObjectId[] = [];

  // Days the professional is unavailable while both employees are free.
  const PRO_AWAY_FULL_DAYS = ['2026-10-29', '2026-11-04', '2026-11-06', '2026-11-09', '2026-11-13', '2026-11-16'];
  const PRO_PARTIAL_DAY = '2026-11-03';

  beforeAll(async () => {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    await mongoose.connect(testUri!, { dbName: `r4_hours_${process.pid}_${Date.now().toString(36)}`, autoCreate: false, autoIndex: false });
    // The clock is faked only after connecting.
    vi.useFakeTimers({ toFake: ['Date'] });
    // Wednesday 28 Oct 2026, 08:00 in Brussels. Preparation (1 day) makes
    // Thursday 29 Oct the first bookable day.
    vi.setSystemTime(new Date('2026-10-28T07:00:00Z'));
    await mongoose.connection.collection('users').insertMany([
      {
        _id: pro, name: 'Farouk', email: 'farouk-r4@test.example', role: 'professional', professionalStatus: 'approved',
        // As in production: the timezone field is the untouched 'UTC' default.
        businessInfo: { timezone: 'UTC', country: 'België' }, companyAvailability: weekAvailability(),
        // The profile page's personal calendar stores ranges (local wall times
        // from datetime-local inputs, sent as UTC ISO strings).
        blockedRanges: [
          // From today through tomorrow (today is inside the preparation time).
          { startDate: local('2026-10-28', '00:00'), endDate: local('2026-10-29', '23:59'), reason: 'Away' },
          // Partially busy on 3 Nov.
          { startDate: local('2026-11-03', '10:00'), endDate: local('2026-11-03', '14:00'), reason: 'Dentist' },
          // A long weekend away, Friday to Monday.
          { startDate: local('2026-11-06', '00:00'), endDate: local('2026-11-09', '23:59'), reason: 'Long weekend' },
        ],
        // A legacy whole-day block.
        blockedDates: [{ date: local('2026-11-04'), reason: 'Legacy away day' }],
      },
      { _id: emp1, name: 'Michal', email: 'michal-r4@test.example', role: 'employee', employee: { companyId: String(pro), isActive: true } },
      { _id: emp2, name: 'Mo', email: 'mo-r4@test.example', role: 'employee', employee: { companyId: String(pro), isActive: true } },
      { _id: customer, name: 'Ibtissam', email: 'customer-r4@test.example', role: 'customer', location: { type: 'Point', coordinates: [4.3, 50.9], country: 'BE' } },
    ]);
    const projectDoc = (id: Types.ObjectId, minResources: number) => ({
      _id: id, professionalId: pro, status: 'published',
      title: `Paint 150km Meise (no border) with ${minResources} resource required and 3 assigned / 1d-2-1 hours`,
      resources, minResources, minOverlapPercentage: 70, timeMode: 'hours',
      preparationDuration: { value: 1, unit: 'days' },
      executionDuration: { value: 2, unit: 'hours' },
      bufferDuration: { value: 1, unit: 'hours' },
      distance: { address: 'Meise, België', maxKmRange: 150, noBorders: true },
      subprojects: [{
        name: 'Standard', pricing: { type: 'fixed', amount: 150 },
        preparationDuration: { value: 1, unit: 'days' },
        executionDuration: { value: 2, unit: 'hours' },
        buffer: { value: 1, unit: 'hours' },
      }],
    });
    const packageOnly: any = projectDoc(projectPackageOnly, 1);
    delete packageOnly.preparationDuration;
    delete packageOnly.executionDuration;
    delete packageOnly.bufferDuration;
    await mongoose.connection.collection('projects').insertMany([projectDoc(projectMin1, 1), projectDoc(projectMin2, 2), packageOnly]);
    // The professional works alone on another (day-mode) job Fri 13 - Mon 16 Nov.
    await mongoose.connection.collection('bookings').insertOne({
      _id: new Types.ObjectId(), bookingNumber: 'R4-PRO-OTHER-JOB', customer, professional: pro, project: otherProject,
      bookingType: 'project', status: 'booked', assignedTeamMembers: [pro],
      scheduledStartDate: local('2026-11-13', '00:00'), scheduledExecutionEndDate: local('2026-11-16', '17:00'),
      scheduleTimeZone: TZ,
    });
    // Both employees start another job at 09:00 on the first working day
    // after each of the professional's away periods (Fri 30 Oct, Thu 5 Nov,
    // Tue 10 Nov). On the client's deployment (round 2) the 1-hour buffer of
    // a slot on an away day skipped the professional's blocked days and
    // landed on these mornings, so every slot was rejected and the calendar
    // showed nobody available.
    await mongoose.connection.collection('bookings').insertMany(['2026-10-30', '2026-11-05', '2026-11-10'].map((key) => ({
      _id: new Types.ObjectId(), bookingNumber: `R4-EMP-${key}`, customer, professional: pro, project: otherProject,
      bookingType: 'project', status: 'booked', assignedTeamMembers: [emp1, emp2],
      scheduledStartDate: local(key, '09:00'), scheduledExecutionEndDate: local(key, '11:00'),
      scheduledBufferStartDate: local(key, '11:00'), scheduledBufferEndDate: local(key, '12:00'),
      scheduledStartTime: '09:00', scheduledEndTime: '11:00', scheduleTimeZone: TZ,
    })));
    await CalendarReservation.createCollection();
    await CalendarReservation.createIndexes();
    await mongoose.connection.createCollection('counters');
  });

  afterAll(async () => {
    vi.useRealTimers();
    // Drop through the driver: under full-suite CPU load a missed heartbeat
    // can leave mongoose's readyState at "disconnected" although queries
    // still work, and mongoose's own dropDatabase would then wait forever.
    await mongoose.connection.getClient().db(mongoose.connection.name).dropDatabase();
    await mongoose.disconnect();
  });

  const availability = async (project: Types.ObjectId, extra: Record<string, string> = {}) => {
    const res = response();
    await getProjectTeamAvailability({ params: { id: String(project) }, query: { subprojectIndex: '0', ...extra }, headers: {} } as any, res as any);
    const payload = res.json.mock.calls[0]?.[0] as AvailabilityPayload;
    expect(payload?.success).toBe(true);
    return payload;
  };
  const slotsFor = async (project: Types.ObjectId, key: string) => {
    const res = response();
    await getProjectAvailableSlots({ params: { id: String(project) }, query: { date: key, subprojectIndex: '0' }, headers: {} } as any, res as any);
    const payload = res.json.mock.calls[0]?.[0];
    expect(payload?.success, JSON.stringify(payload)).toBe(true);
    return payload.slots as string[];
  };
  const book = async (project: Types.ObjectId, key: string, time: string, description: string) => {
    const res = response();
    await createBooking({ user: { _id: String(customer) }, body: {
      bookingType: 'project', projectId: String(project), selectedSubprojectIndex: 0,
      preferredStartDate: key, preferredStartTime: time,
      rfqData: { serviceType: 'Painting', description },
    } } as any, res as any, vi.fn());
    expect(res.status, JSON.stringify(res.json.mock.calls[0]?.[0])).toHaveBeenCalledWith(201);
    const created = await Booking.findOne({ 'rfqData.description': description });
    expect(created).toBeTruthy();
    createdBookingIds.push(created!._id as Types.ObjectId);
    // Bookings are created unpaid; mark them booked like a paid booking.
    await Booking.updateOne({ _id: created!._id }, { $set: { status: 'booked', 'quote.amount': 150, vatDecision: { action: 'standard_rate', appliedRate: 21, standardRate: 21 } } });
    return (await Booking.findById(created!._id))!;
  };
  const reservedUsers = async (bookingId: unknown) =>
    Array.from(new Set((await CalendarReservation.find({ sourceId: bookingId })).map((r) => String(r.userId)))).sort();

  for (const [label, project, minResources] of [
    ['min 1', projectMin1, 1],
    ['min 2', projectMin2, 2],
    ['min 1, package durations only', projectPackageOnly, 1],
  ] as const) {
    describe(`${label}`, () => {
      // Each variant starts from the same calendar: its own bookings go away.
      afterAll(async () => {
        const rows = await Booking.find({ 'rfqData.description': `r4 ${label} away day` }).select('_id');
        await CalendarReservation.deleteMany({ sourceId: { $in: rows.map((r) => r._id) } });
        await Booking.deleteMany({ _id: { $in: rows.map((r) => r._id) } });
      });
      it('24A: the time-slot list offers the professional\'s away days (employees attend)', async () => {
        for (const key of PRO_AWAY_FULL_DAYS) {
          const slots = await slotsFor(project, key);
          expect(slots, key).toContain('09:00');
          expect(slots, key).toContain('14:00');
        }
        // Partially away 10:00-14:00: the employees still cover 10:00-13:00 starts.
        const partial = await slotsFor(project, PRO_PARTIAL_DAY);
        for (const time of ['09:00', '10:00', '11:00', '12:00', '13:00', '15:00']) expect(partial, time).toContain(time);
      });

      it('24A: the booking calendar and the reschedule picker show those days as available', async () => {
        const payload = await availability(project);
        for (const key of [...PRO_AWAY_FULL_DAYS, PRO_PARTIAL_DAY]) {
          expect(wizardDayEnabled(payload, key), `wizard ${key}`).toBe(true);
          expect(pickerDayEnabled(payload, key), `picker ${key}`).toBe(true);
        }
        // Today is inside the preparation time; weekends are non-working.
        expect(wizardDayEnabled(payload, '2026-10-28')).toBe(false);
        expect(pickerDayEnabled(payload, '2026-11-07')).toBe(false);
        // The reschedule picker of an existing booking (excludeBookingId) too,
        // and a picker that does not know the package.
        const forReschedule = await availability(project, { excludeBookingId: String(new Types.ObjectId()) });
        for (const key of [...PRO_AWAY_FULL_DAYS, PRO_PARTIAL_DAY]) expect(pickerDayEnabled(forReschedule, key), key).toBe(true);
        const res = response();
        await getProjectTeamAvailability({ params: { id: String(project) }, query: {}, headers: {} } as any, res as any);
        const noPackage = res.json.mock.calls[0]?.[0] as AvailabilityPayload;
        expect(noPackage?.success).toBe(true);
        for (const key of [...PRO_AWAY_FULL_DAYS, PRO_PARTIAL_DAY]) expect(pickerDayEnabled(noPackage, key), `no package ${key}`).toBe(true);
      });

      it('24A: the calendar agrees with the slot list on every working day', async () => {
        const payload = await availability(project);
        let cursor = DateTime.fromISO('2026-10-28');
        while (cursor <= DateTime.fromISO('2026-11-20')) {
          const key = cursor.toISODate()!;
          if (cursor.weekday <= 5) {
            const slots = await getProjectAvailableSlotsForDate({ projectId: String(project), subprojectIndex: 0, startDate: key });
            expect(wizardDayEnabled(payload, key), key).toBe((slots?.slots.length ?? 0) > 0);
          }
          cursor = cursor.plus({ days: 1 });
        }
      });

      it('24A: the first available proposal is the professional\'s away day', async () => {
        const res = response();
        await getProjectScheduleProposals({ params: { id: String(project) }, query: { subprojectIndex: '0' }, headers: {} } as any, res as any);
        const payload = res.json.mock.calls[0]?.[0];
        expect(payload?.success).toBe(true);
        expect(localKey(payload.proposals.earliestBookableDate)).toBe('2026-10-29');
        expect(localKey(payload.proposals.earliestProposal.start)).toBe('2026-10-29');
        expect(localTimeOf(payload.proposals.earliestProposal.start)).toBe('09:00');
      });

      it('24A/24B: validation and the booking window put only free employees on the job', async () => {
        for (const key of PRO_AWAY_FULL_DAYS) {
          expect(await validateProjectScheduleSelection({ projectId: String(project), subprojectIndex: 0, startDate: key, startTime: '09:00' }), key).toEqual({ valid: true });
          const window = await buildProjectScheduleWindow({ projectId: String(project), subprojectIndex: 0, startDate: key, startTime: '09:00' });
          const team = window!.assignedTeamMembers.map(String);
          expect(team, key).not.toContain(String(pro));
          expect(team, key).toEqual([String(emp1), String(emp2)].slice(0, minResources));
          // The buffer stays right after the execution, the same day.
          expect(localTimeOf(window!.scheduledBufferEndDate), key).toBe('12:00');
          expect(localKey(window!.scheduledBufferEndDate), key).toBe(key);
        }
        const partial = await buildProjectScheduleWindow({ projectId: String(project), subprojectIndex: 0, startDate: PRO_PARTIAL_DAY, startTime: '11:00' });
        expect(partial!.assignedTeamMembers.map(String)).not.toContain(String(pro));
      });

      it('24B: a booking on the professional\'s away day blocks only the attending employees', async () => {
        const created = await book(project, '2026-10-29', '09:00', `r4 ${label} away day`);
        const team = [String(emp1), String(emp2)].slice(0, minResources);
        expect(created.assignedTeamMembers.map(String)).toEqual(team);
        expect(await reservedUsers(created._id)).toEqual([...team].sort());
        // The professional's personal calendar does not show it; the attending
        // employees' calendars do.
        const proRanges = await buildBookingBlockedRanges(pro);
        expect(proRanges.some((r) => r.bookingId === String(created._id))).toBe(false);
        for (const id of team) {
          const ranges = await buildBookingBlockedRanges(id);
          expect(ranges.filter((r) => r.bookingId === String(created._id)).map((r) => r.reason).sort()).toEqual(['booking', 'booking-buffer']);
        }
        if (minResources === 1) {
          const ranges = await buildBookingBlockedRanges(emp2);
          expect(ranges.some((r) => r.bookingId === String(created._id))).toBe(false);
        }
      });

      it('24B: the professional\'s booking list carries the attendees the personal calendar filters on', async () => {
        const res = response();
        await getMyBookings({ user: { _id: String(pro) }, query: { limit: '100' } } as any, res as any, vi.fn());
        const payload = res.json.mock.calls[0]?.[0];
        expect(payload?.success).toBe(true);
        const row = payload.bookings.find((b: any) => b.rfqData?.description === `r4 ${label} away day`);
        expect(row).toBeTruthy();
        expect((row.assignedTeamMembers || []).map((m: any) => String(m?._id ?? m))).not.toContain(String(pro));
        expect((row.assignedTeamMembers || []).length).toBe(minResources);
      });
    });
  }

  it('24B min 1: everyone free -> one resource (the professional) attends; the next booking picks a free employee', async () => {
    const first = await book(projectMin1, '2026-11-02', '10:00', 'r4 min1 first');
    expect(first.assignedTeamMembers.map(String)).toEqual([String(pro)]);
    expect(await reservedUsers(first._id)).toEqual([String(pro)]);
    const second = await book(projectMin1, '2026-11-02', '10:00', 'r4 min1 second');
    expect(second.assignedTeamMembers.map(String)).toEqual([String(emp1)]);
    expect(await reservedUsers(second._id)).toEqual([String(emp1)]);
    // The professional's personal calendar holds exactly one booking at 10:00.
    const proRanges = (await buildBookingBlockedRanges(pro)).filter((r) => localKey(r.startDate) === '2026-11-02');
    expect(proRanges.map((r) => [r.bookingId, r.reason]).sort()).toEqual([[String(first._id), 'booking'], [String(first._id), 'booking-buffer']].sort());
  });

  it('24B min 2: professional busy -> the two free employees attend, the professional is never blocked', async () => {
    // 2 Nov 14:00: the professional takes a min-1 booking first.
    const proJob = await book(projectMin1, '2026-11-02', '14:00', 'r4 min1 pro at 14');
    expect(proJob.assignedTeamMembers.map(String)).toEqual([String(pro)]);
    const created = await book(projectMin2, '2026-11-02', '14:00', 'r4 min2 pro busy');
    expect(created.assignedTeamMembers.map(String)).toEqual([String(emp1), String(emp2)]);
    expect(await reservedUsers(created._id)).toEqual([String(emp1), String(emp2)].sort());
    const proRanges = (await buildBookingBlockedRanges(pro)).filter((r) => localKey(r.startDate) === '2026-11-02' && localTimeOf(r.startDate) >= '14:00');
    // Only his own 14:00 job (+ buffer): no double booking in his calendar.
    expect(new Set(proRanges.map((r) => r.bookingId))).toEqual(new Set([String(proJob._id)]));
    // 10:00 on 2 Nov: the professional and Michal are taken, only Mo is free.
    expect((await validateProjectScheduleSelection({ projectId: String(projectMin2), subprojectIndex: 0, startDate: '2026-11-02', startTime: '10:00' })).valid).toBe(false);
  });

  it('24B reschedule: moving the professional\'s booking onto his away day re-assigns it to a free employee', async () => {
    const original = await book(projectMin1, '2026-11-05', '10:00', 'r4 min1 reschedule');
    expect(original.assignedTeamMembers.map(String)).toEqual([String(pro)]);
    const requested = response();
    await requestBookingReschedule({
      params: { bookingId: String(original._id) },
      body: { scheduledStartDate: '2026-10-29', scheduledStartTime: '13:00', reason: 'Customer asked to move it' },
      user: { _id: String(pro) },
    } as any, requested as any);
    expect(requested.json.mock.calls[0]?.[0], JSON.stringify(requested.json.mock.calls[0]?.[0])).toMatchObject({ success: true });
    const accepted = response();
    await respondToBookingReschedule({
      params: { bookingId: String(original._id) }, body: { action: 'accept' }, user: { _id: String(customer) },
    } as any, accepted as any);
    expect(accepted.json.mock.calls[0]?.[0], JSON.stringify(accepted.json.mock.calls[0]?.[0])).toMatchObject({ success: true });
    const moved = (await Booking.findById(original._id))!;
    expect(localKey(moved.scheduledStartDate!)).toBe('2026-10-29');
    expect(localTimeOf(moved.scheduledStartDate!)).toBe('13:00');
    expect(moved.assignedTeamMembers.map(String)).not.toContain(String(pro));
    expect(moved.assignedTeamMembers).toHaveLength(1);
    expect(await reservedUsers(moved._id)).toEqual(moved.assignedTeamMembers.map(String));
    expect((await buildBookingBlockedRanges(pro)).some((r) => r.bookingId === String(moved._id))).toBe(false);
  });
});
