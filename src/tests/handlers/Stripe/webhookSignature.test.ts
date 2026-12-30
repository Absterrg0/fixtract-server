import { beforeEach, describe, expect, it, vi } from 'vitest';
import Stripe from 'stripe';

const { config, updateOne } = vi.hoisted(() => ({
  config: { webhookSecret: '', connectWebhookSecret: '' },
  updateOne: vi.fn(),
}));

vi.mock('../../../services/stripe', async () => {
  const { default: StripeSdk } = await import('stripe');
  const stripe = new StripeSdk('sk_test_dummy');
  return {
    stripe,
    default: stripe,
    STRIPE_CONFIG: Object.assign(config, { supportedCurrencies: ['EUR'], defaultCurrency: 'EUR' }),
  };
});
vi.mock('../../../models/stripeEvent', () => ({ default: { updateOne } }));

import { handleWebhook } from '../../../handlers/Stripe/webhooks';

const payload = JSON.stringify({ id: 'evt_1', object: 'event', type: 'test.event', created: 1, data: { object: {} } });

const post = async (secret: string) => {
  const signature = new Stripe('sk_test_dummy').webhooks.generateTestHeaderString({ payload, secret });
  const res: any = { statusCode: 200 };
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.send = () => res;
  res.json = () => res;
  await handleWebhook({ headers: { 'stripe-signature': signature }, body: Buffer.from(payload) } as any, res);
  return res.statusCode;
};

describe('Stripe webhook signature', () => {
  beforeEach(() => {
    updateOne.mockReset().mockResolvedValue({ upsertedCount: 1 });
    config.webhookSecret = 'whsec_platform';
    config.connectWebhookSecret = 'whsec_connect';
  });

  it('accepts events of the platform and the Connect endpoint', async () => {
    expect(await post('whsec_platform')).toBe(200);
    expect(await post('whsec_connect')).toBe(200);
  });

  it('refuses an unknown secret', async () => {
    expect(await post('whsec_other')).toBe(400);
    expect(updateOne).not.toHaveBeenCalled();
  });

  it('works without a Connect secret and never accepts an empty one', async () => {
    config.connectWebhookSecret = '';
    expect(await post('whsec_platform')).toBe(200);
    config.webhookSecret = '';
    expect(await post('')).toBe(400);
  });
});
