import { describe, expect, it } from 'vitest';
import { toSearchProjectCard } from '../../utils/search/projectCard';

describe('search project card schedule zone', () => {
  it('keeps the schedule time zone so the card can show the bookable day the wizard uses', () => {
    const card = toSearchProjectCard({ _id: 'p1', title: 'Paint', scheduleTimeZone: 'Europe/Brussels', firstAvailableDate: '2026-11-30T23:00:00.000Z' });
    expect(card.scheduleTimeZone).toBe('Europe/Brussels');
  });
});
