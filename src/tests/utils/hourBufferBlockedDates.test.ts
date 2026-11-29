import { describe, expect, it } from 'vitest';
import { findFirstEligibleSubsetForHours } from '../../utils/scheduleEngine';
import { DEFAULT_AVAILABILITY } from '../../utils/availabilityHelpers';

const TZ = 'Europe/Brussels';
const member = (blockedDates: string[] = []) => ({ blockedDates: new Set(blockedDates), blockedRanges: [] as any[] });

describe('hour-mode attendance checks every date inside the buffer', () => {
  // Mon 2 Nov 2026 09:00-12:00 Brussels (08:00Z-11:00Z), buffer Tue 09:00 -> Fri 09:00.
  const start = new Date('2026-11-02T08:00:00.000Z');
  const end = new Date('2026-11-02T11:00:00.000Z');
  const bufferStart = new Date('2026-11-03T08:00:00.000Z');
  const bufferEnd = new Date('2026-11-06T08:00:00.000Z');
  const policy = { minResources: 1, minOverlapPercentage: 100, totalResources: 2 };

  it('skips a resource absent on a date in the middle of the buffer', () => {
    const blocked = new Map([['pro', member(['2026-11-04'])], ['emp', member()]]);
    expect(findFirstEligibleSubsetForHours(blocked, DEFAULT_AVAILABILITY, start, end, policy, ['pro', 'emp'], TZ, bufferStart, bufferEnd))
      .toEqual(['emp']);
  });

  it('keeps the buffer end exclusive', () => {
    // The buffer ends at Fri 00:00 local: Friday itself is outside it.
    const blocked = new Map([['pro', member(['2026-11-06'])]]);
    const midnightEnd = new Date('2026-11-05T23:00:00.000Z');
    expect(findFirstEligibleSubsetForHours(blocked, DEFAULT_AVAILABILITY, start, end, policy, ['pro'], TZ, bufferStart, midnightEnd))
      .toEqual(['pro']);
  });
});
