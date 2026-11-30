import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  bookingFindById: vi.fn(),
  paymentFindOneAndUpdate: vi.fn(),
  stripeCreate: vi.fn(),
  stripeCancel: vi.fn(),
  stripeRetrieve: vi.fn(),
  platformConfig: vi.fn(),
  loyaltyConfig: vi.fn(),
  startSession: vi.fn(),
  convertToStripeAmount: vi.fn(),
  buildPaymentMetadata: vi.fn(),
  generateIdempotencyKey: vi.fn(),
  supplierVat: vi.fn(),
}));

vi.mock('../../../models/booking', () => ({ default: { findById: mocks.bookingFindById } }));
vi.mock('../../../models/user', () => ({ default: { findById: vi.fn() } }));
vi.mock('../../../models/platformSettings', () => ({ default: { getCurrentConfig: mocks.platformConfig } }));
vi.mock('../../../models/loyaltyConfig', () => ({ default: { getCurrentConfig: mocks.loyaltyConfig } }));
vi.mock('../../../models/payment', () => ({ default: { findOneAndUpdate: mocks.paymentFindOneAndUpdate } }));
vi.mock('../../../services/stripe', () => ({
  stripe: { paymentIntents: { create: mocks.stripeCreate, cancel: mocks.stripeCancel, retrieve: mocks.stripeRetrieve } },
  STRIPE_CONFIG: { environment: 'test' },
}));
vi.mock('../../../utils/payment', () => ({
  convertToStripeAmount: mocks.convertToStripeAmount,
  buildPaymentMetadata: mocks.buildPaymentMetadata,
  generateIdempotencyKey: mocks.generateIdempotencyKey,
}));
vi.mock('../../../utils/supplierPayoutVat', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/supplierPayoutVat')>()),
  resolveSupplierPayoutVatRate: mocks.supplierVat,
}));
vi.mock('mongoose', async (importOriginal) => {
  const actual = await importOriginal<typeof import('mongoose')>();
  return { ...actual, default: { ...actual.default, startSession: mocks.startSession } };
});

import { createExtraCostPaymentIntent } from '../../../handlers/Booking/completion';

const paymentTerms = {
  vatRate: 21,
  reverseCharge: false,
  currency: 'EUR',
};

const createBooking = (overrides: Record<string, any> = {}) => {
  const booking: any = {
    _id: { toString: () => 'booking-1' },
    bookingNumber: 'BK-1',
    status: 'professional_completed',
    customer: { _id: { toString: () => 'customer-1' }, loyaltyLevel: 'Bronze' },
    professional: { _id: { toString: () => 'pro-1' }, stripe: { accountId: 'acct_1' } },
    project: null,
    extraCostTotal: 21.9,
    extraCosts: [{ amount: 21.9 }],
    payment: { ...paymentTerms },
    set: vi.fn(function (this: any, path: string, value: unknown) {
      const keys = path.split('.');
      let target = this;
      for (const key of keys.slice(0, -1)) target = target[key] ??= {};
      target[keys[keys.length - 1]] = value;
    }),
    save: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  return booking;
};

const request = { params: { bookingId: 'booking-1' }, user: { _id: 'customer-1' } } as any;

const callEndpoint = async () => {
  const json = vi.fn();
  const status = vi.fn().mockReturnThis();
  await createExtraCostPaymentIntent(request, { json, status } as any);
  return { json, status };
};

describe('createExtraCostPaymentIntent response terms', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.bookingFindById.mockImplementation(() => {
      const query: any = { populate: vi.fn(() => query) };
      query.then = (resolve: (value: unknown) => unknown) => Promise.resolve(createBooking()).then(resolve);
      return query;
    });
    mocks.platformConfig.mockResolvedValue({ commissionPercent: 0 });
    mocks.loyaltyConfig.mockResolvedValue({ globalSettings: { isEnabled: false }, tiers: [] });
    mocks.convertToStripeAmount.mockImplementation((amount: number) => Math.round(amount * 100));
    mocks.buildPaymentMetadata.mockReturnValue({});
    mocks.generateIdempotencyKey.mockReturnValue('extra-cost-key');
    mocks.stripeCreate.mockResolvedValue({ id: 'pi_extra', client_secret: 'secret_extra' });
    mocks.paymentFindOneAndUpdate.mockResolvedValue({});
    mocks.supplierVat.mockResolvedValue({ rate: 0, reverseCharge: false });
    mocks.startSession.mockResolvedValue({
      withTransaction: (callback: () => Promise<void>) => callback(),
      endSession: vi.fn().mockResolvedValue(undefined),
    });
  });

  it('stops before creating the intent when the supplier VAT lookup fails', async () => {
    const booking = createBooking();
    mocks.bookingFindById.mockImplementation(() => {
      const query: any = { populate: vi.fn(() => query) };
      query.then = (resolve: (value: unknown) => unknown) => Promise.resolve(booking).then(resolve);
      return query;
    });
    mocks.supplierVat.mockRejectedValue(new Error('vat lookup timed out'));
    const { json, status } = await callEndpoint();
    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({
      success: false, error: expect.objectContaining({ code: 'SUPPLIER_VAT_UNAVAILABLE' }),
    }));
    expect(mocks.stripeCreate).not.toHaveBeenCalled();
    expect(booking.save).not.toHaveBeenCalled();
    expect(mocks.paymentFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it('returns net, VAT, and VAT rate for a fresh VAT-inclusive intent', async () => {
    const { json } = await callEndpoint();

    expect(json).toHaveBeenCalledWith(expect.objectContaining({
      success: true,
      data: expect.objectContaining({
        customerChargeAmount: 26.5,
        customerNetChargeAmount: 21.9,
        vatAmount: 4.6,
        vatRate: 21,
      }),
    }));
    expect(mocks.stripeCreate).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 2650 }),
      expect.anything(),
    );
  });

  it('records the commission percent the charge was built with on the booking and the Payment row', async () => {
    mocks.platformConfig.mockResolvedValue({ commissionPercent: 12.5 });
    const booking = createBooking();
    mocks.bookingFindById.mockImplementation(() => {
      const query: any = { populate: vi.fn(() => query) };
      query.then = (resolve: (value: unknown) => unknown) => Promise.resolve(booking).then(resolve);
      return query;
    });

    await callEndpoint();

    expect(booking.payment.extraCostCommissionPercent).toBe(12.5);
    expect(mocks.paymentFindOneAndUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ $set: expect.objectContaining({ extraCostCommissionPercent: 12.5 }) }),
      expect.anything(),
    );
  });

  it('returns the stored VAT terms when reusing an existing intent', async () => {
    const booking = createBooking({
      payment: {
        ...paymentTerms,
        extraCostStripePaymentIntentId: 'pi_existing',
        extraCostClientSecret: 'secret_existing',
        extraCostAmount: 26.5,
        extraCostCustomerNetAmount: 21.9,
        extraCostVatAmount: 4.6,
      },
    });
    mocks.bookingFindById.mockImplementation(() => {
      const query: any = { populate: vi.fn(() => query) };
      query.then = (resolve: (value: unknown) => unknown) => Promise.resolve(booking).then(resolve);
      return query;
    });

    const { json } = await callEndpoint();

    expect(json).toHaveBeenCalledWith(expect.objectContaining({
      success: true,
      data: expect.objectContaining({
        clientSecret: 'secret_existing',
        customerChargeAmount: 26.5,
        customerNetChargeAmount: 21.9,
        vatAmount: 4.6,
        vatRate: 21,
      }),
    }));
    expect(mocks.stripeCreate).not.toHaveBeenCalled();
  });

  // CodeRabbit (round 4): an admin-changed amount cancelled the old intent
  // BEFORE the supplier VAT lookup; a lookup failure then left the booking on a
  // cancelled intent and every retry failed with 409 trying to cancel it again.
  const staleBooking = () => createBooking({
    extraCostTotal: 30,
    extraCosts: [{ amount: 30 }],
    payment: {
      ...paymentTerms,
      extraCostStripePaymentIntentId: 'pi_stale',
      extraCostClientSecret: 'secret_stale',
      extraCostNetAmount: 21.9,
    },
  });
  const serve = (booking: any) => mocks.bookingFindById.mockImplementation(() => {
    const query: any = { populate: vi.fn(() => query) };
    query.then = (resolve: (value: unknown) => unknown) => Promise.resolve(booking).then(resolve);
    return query;
  });

  it('a supplier VAT failure leaves the stale intent untouched, and the retry replaces it', async () => {
    const booking = staleBooking();
    serve(booking);
    mocks.supplierVat.mockRejectedValueOnce(new Error('vat lookup timed out'));
    const failed = await callEndpoint();
    expect(failed.status).toHaveBeenCalledWith(503);
    expect(mocks.stripeCancel).not.toHaveBeenCalled();
    expect(mocks.stripeCreate).not.toHaveBeenCalled();

    mocks.stripeCancel.mockResolvedValueOnce({ id: 'pi_stale', status: 'canceled' });
    const retried = await callEndpoint();
    expect(retried.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(mocks.stripeCancel).toHaveBeenCalledWith('pi_stale');
    expect(mocks.stripeCancel.mock.invocationCallOrder[0]).toBeLessThan(mocks.stripeCreate.mock.invocationCallOrder[0]);
    expect(booking.payment.extraCostStripePaymentIntentId).toBe('pi_extra');
  });

  it('a retry finding the stale intent already cancelled creates the replacement instead of a 409', async () => {
    const booking = staleBooking();
    serve(booking);
    mocks.stripeCancel.mockRejectedValueOnce(Object.assign(new Error('This PaymentIntent has already been canceled'),
      { type: 'StripeInvalidRequestError', code: 'payment_intent_unexpected_state' }));
    mocks.stripeRetrieve.mockResolvedValueOnce({ id: 'pi_stale', status: 'canceled' });
    const { json } = await callEndpoint();
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(booking.payment.extraCostStripePaymentIntentId).toBe('pi_extra');
  });

  it('a stale intent that could not be cancelled still blocks a second live intent', async () => {
    serve(staleBooking());
    mocks.stripeCancel.mockRejectedValueOnce(new Error('network'));
    mocks.stripeRetrieve.mockResolvedValueOnce({ id: 'pi_stale', status: 'requires_payment_method' });
    const { status } = await callEndpoint();
    expect(status).toHaveBeenCalledWith(409);
    expect(mocks.stripeCreate).not.toHaveBeenCalled();
  });
});

