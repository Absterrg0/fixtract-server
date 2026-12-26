/**
 * The hour-mode calendar scan (team availability / getUnbookableStartDates)
 * resolves the schedule zone exactly as /available-slots does, including the
 * request zone for a professional without a stored zone. A date the slot list
 * accepts must not be disabled in the calendar.
 */
import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = testUri && /test/i.test(testUri) ? describe : describe.skip;

vi.hoisted(() => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'hour-tz-test-jwt-secret';
  process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_hour-tz';
});

import { getProjectAvailableSlotsForDate, getUnbookableStartDates } from '../../utils/scheduleEngine';
import { getProjectTeamAvailability } from '../../handlers/Project';

const DAY = '2026-11-10'; // Tuesday, winter time (Brussels UTC+1, New York UTC-5)
const NY = 'America/New_York';

describeDb('hour-mode calendar scan uses the request time zone', () => {
  const proId = new Types.ObjectId();
  const projectId = new Types.ObjectId();
  const week = () => Object.fromEntries(['monday', 'tuesday', 'wednesday', 'thursday', 'friday']
    .map((day) => [day, { available: true, startTime: '09:00', endTime: '17:00' }]));

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-01T09:00:00Z'));
    await mongoose.connect(testUri!, { dbName: `hour_tz_${process.pid}_${Date.now().toString(36)}` });
    await mongoose.connection.collection('users').insertOne({
      _id: proId, role: 'professional', professionalStatus: 'approved', name: 'Tz Pro',
      email: 'pro@hour-tz-test.example', password: 'x', phone: '+3220',
      // Schema default zone; the country alone would resolve to Brussels.
      businessInfo: { timezone: 'UTC', country: 'BE' },
      companyAvailability: week(), companyBlockedDates: [], companyBlockedRanges: [],
      // 08:00Z-16:00Z covers the whole Brussels working day (09:00-17:00 local)
      // but only 09:00-11:00 of a New York working day (14:00Z-22:00Z).
      blockedRanges: [{ startDate: new Date(`${DAY}T08:00:00.000Z`), endDate: new Date(`${DAY}T16:00:00.000Z`), reason: 'busy' }],
    });
    await mongoose.connection.collection('projects').insertOne({
      _id: projectId, title: 'Hour tz project with a sufficiently long title', status: 'published',
      professionalId: proId, timeMode: 'hours', executionDuration: { value: 2, unit: 'hours' },
      resources: [proId.toString()], minResources: 1, minOverlapPercentage: 90, subprojects: [],
    });
  });
  afterAll(async () => {
    await mongoose.connection.db!.dropDatabase();
    await mongoose.disconnect();
    vi.useRealTimers();
  });

  it('offers the date in the calendar when /available-slots has slots for it', async () => {
    const slots = await getProjectAvailableSlotsForDate({ projectId: String(projectId), startDate: DAY, requestTimeZone: NY });
    expect(slots?.mode).toBe('hours');
    expect(slots?.slots.length).toBeGreaterThan(0);
    const unbookable = await getUnbookableStartDates({
      projectId: String(projectId), from: new Date('2026-11-09T00:00:00Z'), to: new Date('2026-11-13T00:00:00Z'), requestTimeZone: NY,
    });
    expect(unbookable).not.toContain(DAY);

    const res: any = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    await getProjectTeamAvailability({
      params: { id: String(projectId) },
      query: { startDate: '2026-11-09T00:00:00Z', endDate: '2026-11-13T00:00:00Z', timeZone: NY },
      headers: {},
    } as any, res);
    const payload = res.json.mock.calls[0]?.[0];
    expect(payload?.success).toBe(true);
    expect(payload.timezone).toBe(NY);
    const blockedKeys = (payload.blockedDates as string[]).map((iso) => new Date(iso).toISOString());
    // Local midnight of DAY in New York.
    expect(blockedKeys).not.toContain('2026-11-10T05:00:00.000Z');
  });

  it('still disables the date for a Brussels caller, whose working day is fully blocked', async () => {
    const slots = await getProjectAvailableSlotsForDate({ projectId: String(projectId), startDate: DAY });
    expect(slots?.slots).toEqual([]);
    const unbookable = await getUnbookableStartDates({
      projectId: String(projectId), from: new Date('2026-11-09T00:00:00Z'), to: new Date('2026-11-13T00:00:00Z'),
    });
    expect(unbookable).toContain(DAY);
  });
});

describeDb('hour-mode calendar capacity follows the slot engine', () => {
  const proId = new Types.ObjectId();
  const projectId = new Types.ObjectId();
  const BUSY_DAY = '2026-11-11'; // Wednesday
  const CLOSED_DAY = '2026-11-12'; // Thursday
  const TZ = 'Europe/Brussels';
  const week = () => Object.fromEntries(['monday', 'tuesday', 'wednesday', 'thursday', 'friday']
    .map((day) => [day, { available: true, startTime: '09:00', endTime: '17:00' }]));

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-01T09:00:00Z'));
    await mongoose.connect(testUri!, { dbName: `hour_cap_${process.pid}_${Date.now().toString(36)}` });
    await mongoose.connection.collection('users').insertOne({
      _id: proId, role: 'professional', professionalStatus: 'approved', name: 'Cap Pro',
      email: 'pro@hour-cap-test.example', password: 'x', phone: '+3221',
      businessInfo: { timezone: TZ, country: 'BE' },
      companyAvailability: week(),
      companyBlockedDates: [{ date: new Date(`${CLOSED_DAY}T00:00:00.000Z`), reason: 'closed' }],
      companyBlockedRanges: [],
      // Busy 09:00-15:00 Brussels: only 2 free working hours, enough for a 1-hour job.
      blockedRanges: [{ startDate: new Date(`${BUSY_DAY}T08:00:00.000Z`), endDate: new Date(`${BUSY_DAY}T14:00:00.000Z`), reason: 'busy' }],
    });
    await mongoose.connection.collection('projects').insertOne({
      _id: projectId, title: 'Hour capacity project with a long enough title', status: 'published',
      professionalId: proId, timeMode: 'hours', executionDuration: { value: 1, unit: 'hours' },
      resources: [proId.toString()], minResources: 1, minOverlapPercentage: 90, subprojects: [],
    });
  });
  afterAll(async () => {
    await mongoose.connection.db!.dropDatabase();
    await mongoose.disconnect();
    vi.useRealTimers();
  });

  it('offers a day with fewer than three free hours when a one-hour slot fits; closures stay blocked', async () => {
    const slots = await getProjectAvailableSlotsForDate({ projectId: String(projectId), startDate: BUSY_DAY });
    expect(slots?.slots).toContain('15:00');
    const res: any = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    await getProjectTeamAvailability({
      params: { id: String(projectId) },
      query: { startDate: '2026-11-09T00:00:00Z', endDate: '2026-11-13T00:00:00Z' },
      headers: {},
    } as any, res);
    const payload = res.json.mock.calls[0]?.[0];
    expect(payload?.success).toBe(true);
    const blocked = new Set((payload.blockedDates as string[]).map((iso) => new Date(iso).toISOString()));
    // Local midnights in Brussels (UTC+1 in November).
    expect(blocked.has('2026-11-10T23:00:00.000Z')).toBe(false);
    expect(blocked.has('2026-11-11T23:00:00.000Z')).toBe(true);
  });
});

describeDb('hour-mode calendar ignores the day-mode short-schedule rule', () => {
  const proId = new Types.ObjectId();
  const projectId = new Types.ObjectId();
  const SHORT_DAY = '2026-11-14'; // Saturday, working 09:00-11:00 only
  const TZ = 'Europe/Brussels';
  const week = () => ({
    ...Object.fromEntries(['monday', 'tuesday', 'wednesday', 'thursday', 'friday']
      .map((day) => [day, { available: true, startTime: '09:00', endTime: '17:00' }])),
    saturday: { available: true, startTime: '09:00', endTime: '11:00' },
  });

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-01T09:00:00Z'));
    await mongoose.connect(testUri!, { dbName: `hour_short_${process.pid}_${Date.now().toString(36)}` });
    await mongoose.connection.collection('users').insertOne({
      _id: proId, role: 'professional', professionalStatus: 'approved', name: 'Short Pro',
      email: 'pro@hour-short-test.example', password: 'x', phone: '+3222',
      businessInfo: { timezone: TZ, country: 'BE' },
      companyAvailability: week(), companyBlockedDates: [], companyBlockedRanges: [], blockedRanges: [],
    });
    await mongoose.connection.collection('projects').insertOne({
      _id: projectId, title: 'Hour short schedule project with a long title', status: 'published',
      professionalId: proId, timeMode: 'hours', executionDuration: { value: 1, unit: 'hours' },
      resources: [proId.toString()], minResources: 1, minOverlapPercentage: 90, subprojects: [],
    });
  });
  afterAll(async () => {
    await mongoose.connection.db!.dropDatabase();
    await mongoose.disconnect();
    vi.useRealTimers();
  });

  it('offers a day with a two-hour working schedule when a one-hour slot fits', async () => {
    const slots = await getProjectAvailableSlotsForDate({ projectId: String(projectId), startDate: SHORT_DAY });
    expect(slots?.slots.length).toBeGreaterThan(0);
    const res: any = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    await getProjectTeamAvailability({
      params: { id: String(projectId) },
      query: { startDate: '2026-11-09T00:00:00Z', endDate: '2026-11-15T00:00:00Z' },
      headers: {},
    } as any, res);
    const payload = res.json.mock.calls[0]?.[0];
    expect(payload?.success).toBe(true);
    const blocked = new Set((payload.blockedDates as string[]).map((iso) => new Date(iso).toISOString()));
    // Local midnight of Saturday 14 Nov in Brussels; Sunday is non-working.
    expect(blocked.has('2026-11-13T23:00:00.000Z')).toBe(false);
    expect(blocked.has('2026-11-14T23:00:00.000Z')).toBe(true);
  });
});
