import { describe, expect, it, vi } from 'vitest';

vi.mock('../../utils/notifications/notify', () => ({ notifyAsync: vi.fn(), notify: vi.fn(async () => undefined) }));

import { nextTierAfterLevel, preferredActiveCustomerTier } from '../../utils/loyaltySystem';

const tier = (name: string, minSpendingAmount: number, discountPercentage: number, isActive = true) =>
  ({ name, minSpendingAmount, discountPercentage, isActive } as any);
const allTiers = [tier('Bronze', 0, 0), tier('Silver', 1000, 2), tier('Gold', 5000, 5), tier('Platinum', 10000, 8)];

describe('preferredActiveCustomerTier', () => {
  it('keeps an active admin-set Gold when the stored Platinum tier was deactivated', () => {
    const active = allTiers.filter((t) => t.name !== 'Platinum');
    const picked = preferredActiveCustomerTier({ manualCustomerLevelOverride: 'Gold', loyaltyLevel: 'Platinum' }, active);
    expect(picked?.name).toBe('Gold');
  });

  it('picks the higher of the admin-set and stored levels when both are active', () => {
    expect(preferredActiveCustomerTier({ manualCustomerLevelOverride: 'Silver', loyaltyLevel: 'Gold' }, allTiers)?.name).toBe('Gold');
    expect(preferredActiveCustomerTier({ manualCustomerLevelOverride: 'Platinum', loyaltyLevel: 'Gold' }, allTiers)?.name).toBe('Platinum');
  });

  it('is undefined when neither level is an active tier (caller uses the spend tier)', () => {
    const active = allTiers.filter((t) => t.name !== 'Gold');
    expect(preferredActiveCustomerTier({ loyaltyLevel: 'Gold' }, active)).toBeUndefined();
    expect(preferredActiveCustomerTier(null, allTiers)).toBeUndefined();
  });
});

describe('nextTierAfterLevel', () => {
  it('progresses an inactive held Gold towards the next active tier above it, never a lower spend tier', () => {
    const tiers = allTiers.map((t) => (t.name === 'Gold' ? { ...t, isActive: false } : t));
    const progression = nextTierAfterLevel(tiers, 'Gold', 600);
    expect(progression?.nextTier?.name).toBe('Platinum');
    expect(progression).toMatchObject({ amountNeeded: 9400, progress: 6 });
  });

  it('reports the top (no next tier) when nothing active is above the held level', () => {
    const tiers = allTiers.map((t) => (t.name === 'Gold' || t.name === 'Platinum' ? { ...t, isActive: false } : t));
    expect(nextTierAfterLevel(tiers, 'Gold', 600)).toEqual({});
  });

  it('keeps the progression of an active held level', () => {
    expect(nextTierAfterLevel(allTiers, 'Gold', 6000)).toMatchObject({ nextTier: { name: 'Platinum' }, amountNeeded: 4000, progress: 60 });
  });
});
