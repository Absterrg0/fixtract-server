import { Types } from "mongoose";
import User from "../../models/user";
import { resolveAvailability } from "../availabilityHelpers";
import {
  getWorkingRangeMinutes,
  getWorkingRangeUtc,
  isDayBlockedByCoveredMinutes,
  isExactMidnightUtc,
  isValidScheduleTimeZone,
  resolveEffectiveScheduleTimeZone,
  startOfDayZoned,
  toZonedTime,
} from "../scheduleEngine";

/**
 * Final Touches Part 3, point 2: the day-mode availability rule for the
 * calendar reservation authority.
 *
 * A day-mode booking's window runs from local midnight of its first day to the
 * end of the working schedule of its last day, and its 15-minute reservation
 * keys cover that whole window. The scheduler, however, offers a day as soon as
 * at least MIN_FREE_HOURS_FOR_DAY_AVAILABILITY working hours are free: a day
 * with another booking's 1 hour buffer and a 3 hour personal block still has 4
 * free hours. Reserving every key then collided with the other booking's buffer
 * keys and the paid checkout failed with "That time was just reserved".
 *
 * These helpers let the reservation (and the conflict probe) apply the same
 * rule: on each execution day, time already held by another calendar source is
 * tolerated while the rest of the working schedule still meets the minimum;
 * otherwise it is a real double booking. Hour-mode bookings stay strict.
 */

export interface DayModeWorkingSchedule {
  availability: Record<string, any>;
  timeZone: string;
}

export interface DayModeBookingWindow {
  professional?: Types.ObjectId | string | null;
  scheduledStartDate?: Date | string | null;
  scheduledExecutionEndDate?: Date | string | null;
  scheduledStartTime?: string | null;
  scheduleTimeZone?: string | null;
}

export interface BusyInterval {
  start: number;
  end: number;
}

const toDate = (value: Date | string | null | undefined): Date | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

/**
 * The professional's working schedule when the booking is a day-mode booking,
 * null otherwise (hour mode, or nothing to judge it by). Day-mode windows start
 * at local midnight and carry no start time; hour-mode windows start at a
 * working time and keep scheduledStartTime.
 */
export async function loadDayModeWorkingSchedule(
  booking: DayModeBookingWindow,
): Promise<DayModeWorkingSchedule | null> {
  if (booking.scheduledStartTime) return null;
  const start = toDate(booking.scheduledStartDate);
  const professionalId = booking.professional ? String((booking.professional as any)?._id || booking.professional) : "";
  if (!start || !Types.ObjectId.isValid(professionalId)) return null;
  const professional = await User.findById(professionalId)
    .select("companyAvailability businessInfo.timezone businessInfo.country")
    .lean();
  if (!professional) return null;
  const timeZone = isValidScheduleTimeZone(booking.scheduleTimeZone)
    ? String(booking.scheduleTimeZone).trim()
    : resolveEffectiveScheduleTimeZone(professional as any);
  if (!isExactMidnightUtc(toZonedTime(start, timeZone))) return null;
  return {
    availability: resolveAvailability((professional as any).companyAvailability),
    timeZone,
  };
}

const coveredMinutes = (busy: BusyInterval[], rangeStart: number, rangeEnd: number): number => {
  const clamped = busy
    .map((interval) => ({ start: Math.max(interval.start, rangeStart), end: Math.min(interval.end, rangeEnd) }))
    .filter((interval) => interval.end > interval.start)
    .sort((a, b) => a.start - b.start);
  let total = 0;
  let currentStart = -1;
  let currentEnd = -1;
  for (const interval of clamped) {
    if (currentEnd >= interval.start) {
      currentEnd = Math.max(currentEnd, interval.end);
      continue;
    }
    if (currentEnd > currentStart) total += currentEnd - currentStart;
    currentStart = interval.start;
    currentEnd = interval.end;
  }
  if (currentEnd > currentStart) total += currentEnd - currentStart;
  return total / 60000;
};

/**
 * True when the time other sources hold inside one member's occupancies still
 * leaves every execution day of the booking with the minimum free working
 * time, i.e. the scheduler would offer those days. Busy time outside the
 * execution days' working schedule (nights, buffer-only days) never decides:
 * the scheduler does not require it to be free either.
 */
export function dayModeBusyLeavesMinimumFreeTime(params: {
  booking: DayModeBookingWindow;
  schedule: DayModeWorkingSchedule;
  occupancies: Array<{ startAt: Date; endAt: Date }>;
  busy: BusyInterval[];
}): boolean {
  const { availability, timeZone } = params.schedule;
  const executionStart = toDate(params.booking.scheduledStartDate)?.getTime();
  const executionEnd = toDate(params.booking.scheduledExecutionEndDate)?.getTime();
  if (executionStart === undefined || executionEnd === undefined || !(executionEnd > executionStart)) {
    return false;
  }
  for (const occupancy of params.occupancies) {
    const from = Math.max(occupancy.startAt.getTime(), executionStart);
    const to = Math.min(occupancy.endAt.getTime(), executionEnd);
    if (!(to > from)) continue;
    let zonedDay = startOfDayZoned(toZonedTime(new Date(from), timeZone));
    // A window is days long; the guard only stops a corrupt one from spinning.
    for (let guard = 0; guard < 400; guard += 1) {
      const workingRange = getWorkingRangeUtc(availability, zonedDay, timeZone);
      if (workingRange) {
        const rangeStart = workingRange.startUtc.getTime();
        const rangeEnd = workingRange.endUtc.getTime();
        if (rangeStart >= to) break;
        if (rangeEnd > from) {
          const covered = coveredMinutes(params.busy, rangeStart, rangeEnd);
          if (covered > 0 && isDayBlockedByCoveredMinutes(covered, getWorkingRangeMinutes(workingRange))) {
            return false;
          }
        }
      }
      const next = new Date(zonedDay.getTime());
      next.setUTCDate(next.getUTCDate() + 1);
      zonedDay = next;
      if (zonedDay.getTime() - 14 * 60 * 60 * 1000 > to) break;
    }
  }
  return true;
}
