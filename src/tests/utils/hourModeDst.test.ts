/**
 * FT3.2 #23b/c — hour-mode wall times across the EU DST switches.
 *
 * A customer picked 14:00 on Mon 26 Oct 2026 (the day after the switch back
 * to CET) and the professional calendar showed 15:00; a reschedule to 12:00
 * showed 13:00. The wall time must convert with the offset of the booked
 * date in the professional's zone — never UTC, never "now"'s offset.
 */
import { Types } from 'mongoose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  project: null as any,
  professional: null as any,
  members: [] as any[],
  bookings: [] as any[],
}));

vi.mock('../../models/platformSettings', () => ({ default: { getCurrentConfig: async () => ({ commissionPercent: 10 }) } }));
vi.mock('../../models/project', () => ({
  default: { findOne: () => ({ lean: async () => mocks.project }) },
}));
vi.mock('../../models/user', () => ({
  default: {
    findById: () => ({ select: () => ({ lean: async () => mocks.professional }) }),
    find: () => ({ select: async () => mocks.members }),
  },
}));
vi.mock('../../models/booking', () => ({
  default: { find: () => ({ select: async () => mocks.bookings }) },
}));
vi.mock('../../utils/support/calendarBusy', () => ({
  loadSharedCalendarBusy: async () => ({ byUser: new Map(), sources: [] }),
}));

import {
  buildProjectScheduleWindow,
  getProjectAvailableSlotsForDate,
  resolveEffectiveScheduleTimeZone,
} from '../../utils/scheduleEngine';
import { computeWallMismatch } from '../../utils/hourScheduleRepair';

const proId = new Types.ObjectId('507f1f77bcf86cd799439112');
const projectId = '507f1f77bcf86cd799439120';

const weekdays = () => Object.fromEntries(
  ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'].map((day) => [day, { available: true, startTime: '09:00', endTime: '17:00' }]),
);

const seed = (businessInfo: Record<string, unknown>) => {
  mocks.project = {
    _id: new Types.ObjectId(projectId),
    status: 'published',
    professionalId: proId,
    executionDuration: { value: 2, unit: 'hours' },
    bufferDuration: { value: 1, unit: 'hours' },
    resources: [proId.toString()],
    subprojects: [],
  };
  mocks.professional = {
    _id: proId,
    companyAvailability: weekdays(),
    companyBlockedDates: [],
    companyBlockedRanges: [],
    businessInfo,
  };
  mocks.members = [{ _id: proId, blockedDates: [], blockedRanges: [] }];
  mocks.bookings = [];
};

const book = (startDate: string, startTime: string, requestTimeZone?: string) =>
  buildProjectScheduleWindow({ projectId, startDate, startTime, requestTimeZone });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  seed({ timezone: 'Europe/Brussels', country: 'BE' });
});
afterEach(() => vi.useRealTimers());

describe('late October (CEST -> CET on Sun 25 Oct 2026)', () => {
  it.each([
    // booked while summer time is still in force, and after the switch
    ['2026-10-05T08:00:00Z'],
    ['2026-10-25T08:00:00Z'],
  ])('stores 14:00 on Mon 26 Oct as 13:00Z (booked at %s)', async (now) => {
    vi.setSystemTime(new Date(now));
    const window = await book('2026-10-26', '14:00');
    expect(window).not.toBeNull();
    expect(window!.scheduledStartDate.toISOString()).toBe('2026-10-26T13:00:00.000Z');
    expect(window!.scheduledExecutionEndDate.toISOString()).toBe('2026-10-26T15:00:00.000Z');
    expect(window!.scheduledBufferEndDate.toISOString()).toBe('2026-10-26T16:00:00.000Z');
    expect(window!.scheduledStartTime).toBe('14:00');
    expect(window!.scheduledEndTime).toBe('16:00');
    expect(window!.timeZone).toBe('Europe/Brussels');
  });

  it('reschedules to 12:00 on 26 Oct as 11:00Z, and the Friday before keeps +02:00', async () => {
    vi.setSystemTime(new Date('2026-10-05T08:00:00Z'));
    expect((await book('2026-10-26', '12:00'))!.scheduledStartDate.toISOString()).toBe('2026-10-26T11:00:00.000Z');
    expect((await book('2026-10-23', '14:00'))!.scheduledStartDate.toISOString()).toBe('2026-10-23T12:00:00.000Z');
  });

  it('offers 14:00 as a wall-time slot on 26 Oct', async () => {
    vi.setSystemTime(new Date('2026-10-05T08:00:00Z'));
    const result = await getProjectAvailableSlotsForDate({ projectId, startDate: '2026-10-26' });
    expect(result?.mode).toBe('hours');
    expect(result?.slots[0]).toBe('09:00');
    expect(result?.slots).toContain('14:00');
  });
});

describe('late March (CET -> CEST on Sun 29 Mar 2026)', () => {
  it('stores 14:00 on Fri 27 Mar as 13:00Z and on Mon 30 Mar as 12:00Z', async () => {
    vi.setSystemTime(new Date('2026-03-02T08:00:00Z'));
    expect((await book('2026-03-27', '14:00'))!.scheduledStartDate.toISOString()).toBe('2026-03-27T13:00:00.000Z');
    const after = await book('2026-03-30', '14:00');
    expect(after!.scheduledStartDate.toISOString()).toBe('2026-03-30T12:00:00.000Z');
    expect(after!.scheduledExecutionEndDate.toISOString()).toBe('2026-03-30T14:00:00.000Z');
    // Rescheduled from winter to 12:00 after the switch.
    expect((await book('2026-03-30', '12:00'))!.scheduledStartDate.toISOString()).toBe('2026-03-30T10:00:00.000Z');
  });
});

describe('professional without a usable stored zone (the client case)', () => {
  beforeEach(() => vi.setSystemTime(new Date('2026-10-05T08:00:00Z')));

  it.each([
    [{ timezone: 'UTC', country: 'België' }],
    [{ timezone: 'UTC', country: 'Belgie' }],
    [{ timezone: 'UTC', country: 'Belgique' }],
    [{ timezone: 'UTC' }],
    [{}],
  ])('converts 14:00 on 26 Oct in Brussels time for businessInfo %j', async (businessInfo) => {
    seed(businessInfo);
    const window = await book('2026-10-26', '14:00');
    // Wall-as-UTC (the bug) stored 14:00Z, rendered 15:00 in Brussels.
    expect(window!.scheduledStartDate.toISOString()).toBe('2026-10-26T13:00:00.000Z');
    expect(computeWallMismatch({ instant: window!.scheduledStartDate, wantTime: '14:00', timeZone: 'Europe/Brussels' }).match).toBe(true);
  });

  it('ignores a UTC request zone (legacy recorded zone) but honours a real one', async () => {
    seed({ timezone: 'UTC', country: 'België' });
    expect((await book('2026-10-26', '14:00', 'UTC'))!.scheduledStartDate.toISOString()).toBe('2026-10-26T13:00:00.000Z');
    expect(resolveEffectiveScheduleTimeZone({ businessInfo: { timezone: 'UTC' } }, 'Europe/London')).toBe('Europe/London');
  });
});
