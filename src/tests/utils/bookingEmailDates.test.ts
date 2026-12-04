import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../utils/emailLogger', () => ({
  logEmail: vi.fn().mockResolvedValue(undefined),
}));

import {
  formatEmailScheduleStart,
  resolveBookingEmailTimeZone,
  scheduleHasStartTime,
} from '../../utils/bookingEmailDates';
import {
  sendBookingScheduledProfessionalEmail,
  sendRescheduleRequestedByCustomerEmail,
  sendRescheduleRequestedEmail,
} from '../../utils/emailService';
import { getEventDef } from '../../utils/notifications/registry';

// Round 5, Final Touches Part 4 item 7: the reschedule email printed
// "01 Dec 2026, 23:00" for a day-mode booking starting 2 Dec in Brussels.
const DAY_MODE_OLD = new Date('2026-12-01T23:00:00.000Z'); // 2 Dec 00:00 Brussels
const DAY_MODE_NEW = new Date('2026-12-10T23:00:00.000Z'); // 11 Dec 00:00 Brussels
const HOUR_MODE_OLD = new Date('2026-12-02T08:00:00.000Z'); // 2 Dec 09:00 Brussels
const HOUR_MODE_NEW = new Date('2026-12-11T13:30:00.000Z'); // 11 Dec 14:30 Brussels

describe('formatEmailScheduleStart', () => {
  it('shows a day-mode start as its Brussels date, without an hour', () => {
    expect(formatEmailScheduleStart(DAY_MODE_OLD, { timeZone: 'Europe/Brussels', showTime: false })).toBe('02 Dec 2026');
    expect(formatEmailScheduleStart(DAY_MODE_NEW, { timeZone: 'Europe/Brussels', showTime: false })).toBe('11 Dec 2026');
  });

  it('detects a local-midnight start as day mode when the mode is unknown', () => {
    expect(formatEmailScheduleStart(DAY_MODE_OLD, { timeZone: 'Europe/Brussels' })).toBe('02 Dec 2026');
    expect(formatEmailScheduleStart(DAY_MODE_OLD)).toBe('02 Dec 2026');
  });

  it('shows an hour-mode start with its Brussels wall-clock time (winter and summer)', () => {
    expect(formatEmailScheduleStart(HOUR_MODE_OLD, { timeZone: 'Europe/Brussels', showTime: true })).toBe('02 Dec 2026, 09:00');
    expect(formatEmailScheduleStart(HOUR_MODE_NEW, { timeZone: 'Europe/Brussels', showTime: true })).toBe('11 Dec 2026, 14:30');
    expect(formatEmailScheduleStart(new Date('2026-07-01T07:00:00.000Z'), { timeZone: 'Europe/Brussels', showTime: true })).toBe('01 Jul 2026, 09:00');
  });

  it('keeps the calendar day of date-only (UTC midnight) values', () => {
    expect(formatEmailScheduleStart(new Date('2026-12-02T00:00:00.000Z'), { timeZone: 'Europe/Brussels', showTime: false })).toBe('02 Dec 2026');
  });

  it('prints TBD for missing values', () => {
    expect(formatEmailScheduleStart(null)).toBe('TBD');
    expect(formatEmailScheduleStart('not a date')).toBe('TBD');
  });
});

describe('resolveBookingEmailTimeZone', () => {
  it('prefers the recorded schedule zone and ignores the UTC schema default', () => {
    expect(resolveBookingEmailTimeZone({ scheduleTimeZone: 'Europe/Amsterdam' })).toBe('Europe/Amsterdam');
    expect(resolveBookingEmailTimeZone({ scheduleTimeZone: 'UTC' }, { businessInfo: { timezone: 'UTC', country: 'Belgium' } })).toBe('Europe/Brussels');
    expect(resolveBookingEmailTimeZone({ bookingSnapshot: { schedule: { timeZone: 'Europe/Paris' } } })).toBe('Europe/Paris');
    expect(resolveBookingEmailTimeZone(null)).toBe('Europe/Brussels');
  });

  it('reads the hour-mode flag from the schedule start time', () => {
    expect(scheduleHasStartTime({ scheduledStartTime: '09:00' })).toBe(true);
    expect(scheduleHasStartTime({})).toBe(false);
    expect(scheduleHasStartTime(null)).toBe(false);
  });
});

describe('booking date emails', () => {
  const logs: string[] = [];

  beforeEach(() => {
    logs.length = 0;
    vi.spyOn(console, 'log').mockImplementation((msg?: unknown) => {
      if (typeof msg === 'string') logs.push(msg);
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const html = () => logs.join('\n');

  it('reschedule request (day mode, Europe/Brussels): real dates, no 23:00', async () => {
    await sendRescheduleRequestedEmail(
      'customer@example.com', 'Jan', 'piet', DAY_MODE_OLD, DAY_MODE_NEW, 'Weather', 'b1', undefined,
      { timeZone: 'Europe/Brussels', oldShowTime: false, newShowTime: false },
    );
    expect(html()).toContain('<strong>Original Start:</strong> 02 Dec 2026</p>');
    expect(html()).toContain('<strong>Proposed Start:</strong> 11 Dec 2026</p>');
    expect(html()).not.toContain('23:00');
  });

  it('reschedule request (hour mode, Europe/Brussels): Brussels wall-clock times', async () => {
    await sendRescheduleRequestedByCustomerEmail(
      'pro@example.com', 'piet', 'Jan', HOUR_MODE_OLD, HOUR_MODE_NEW, 'Holiday', 'b2', undefined,
      { timeZone: 'Europe/Brussels', oldShowTime: true, newShowTime: true },
    );
    expect(html()).toContain('<strong>Original Start:</strong> 02 Dec 2026, 09:00</p>');
    expect(html()).toContain('<strong>Proposed Start:</strong> 11 Dec 2026, 14:30</p>');
  });

  it('booking scheduled email uses the booking zone', async () => {
    await sendBookingScheduledProfessionalEmail('pro@example.com', 'piet', 'Jan', DAY_MODE_OLD, 'b3', {
      timeZone: 'Europe/Brussels',
      showTime: false,
    });
    expect(html()).toContain('<strong>Scheduled Start:</strong> 02 Dec 2026</p>');
  });

  it('the notification registry forwards the zone and mode from the event context', async () => {
    const def = getEventDef('customer.reschedule_requested');
    const built = def!.build({
      bookingId: 'b4',
      professionalName: 'piet',
      oldDate: DAY_MODE_OLD,
      newDate: HOUR_MODE_NEW,
      reason: 'Weather',
      timeZone: 'Europe/Brussels',
      oldShowTime: false,
      newShowTime: true,
    } as any);
    await built.sendEmail!({ email: 'customer@example.com', name: 'Jan' } as any);
    expect(html()).toContain('<strong>Original Start:</strong> 02 Dec 2026</p>');
    expect(html()).toContain('<strong>Proposed Start:</strong> 11 Dec 2026, 14:30</p>');
  });
});
