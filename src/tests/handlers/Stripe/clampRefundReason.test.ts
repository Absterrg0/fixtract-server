import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../services/stripe', () => ({ stripe: {}, STRIPE_CONFIG: { supportedCurrencies: ['EUR'], defaultCurrency: 'EUR', environment: 'test' } }));

import { clampRefundReason, REFUND_REASON_MAX_LENGTH } from '../../../handlers/Stripe/payment';

const isWellFormed = (value: string) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value);

describe('clampRefundReason', () => {
  it('keeps short reasons and trims them', () => {
    expect(clampRefundReason('  Stop the work  ')).toBe('Stop the work');
    expect(clampRefundReason('   ')).toBeUndefined();
    expect(clampRefundReason(42)).toBeUndefined();
  });

  it('cuts long reasons to the limit with an ellipsis', () => {
    const clamped = clampRefundReason('a'.repeat(800))!;
    expect(clamped.length).toBe(REFUND_REASON_MAX_LENGTH);
    expect(clamped.endsWith('…')).toBe(true);
  });

  // CodeRabbit (round 4): 498 ASCII chars + an emoji used to keep half the
  // emoji (a lone surrogate) before the ellipsis.
  it('never splits an emoji', () => {
    const clamped = clampRefundReason(`${'a'.repeat(498)}😀 and more text after it`)!;
    expect(isWellFormed(clamped)).toBe(true);
    expect(clamped.length).toBeLessThanOrEqual(REFUND_REASON_MAX_LENGTH);
    expect(clamped).toBe(`${'a'.repeat(498)}…`);
  });

  it('keeps a whole emoji that fits before the ellipsis', () => {
    const clamped = clampRefundReason(`${'a'.repeat(497)}😀 and more text after it`)!;
    expect(clamped).toBe(`${'a'.repeat(497)}😀…`);
    expect(clamped.length).toBe(REFUND_REASON_MAX_LENGTH);
  });
});
