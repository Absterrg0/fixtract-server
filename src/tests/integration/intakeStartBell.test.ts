import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Notion "Renovation RFQ" 1c (client remark Dec 29): when an accepted intake
 * starts, the professional gets the quotation request. Real notification
 * sender; only the email provider is replaced.
 */
const { sendEmail } = vi.hoisted(() => ({ sendEmail: vi.fn(async (..._args: any[]) => true) }));
vi.mock('../../utils/emailService', async (original) => ({ ...(await original<object>()), sendNotificationEmail: sendEmail }));

import Booking from '../../models/booking';
import Notification from '../../models/notification';
import { listNotifications } from '../../handlers/User/notificationInbox';
import { resetIntakeStartRequestSweep, sweepIntakeStartsOnRequest } from '../../utils/renovationIntakeStart';

const uri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = uri && /test/i.test(uri) ? describe : describe.skip;
const pro = new Types.ObjectId();
const otherPro = new Types.ObjectId();
const customer = new Types.ObjectId();
const MINUTE = 60 * 1000;
let number = 0;

const intake = async (startsInMs: number, fields: Record<string, unknown> = {}, status = 'accepted') => {
  const startDate = new Date(Date.now() + startsInMs);
  const _id = new Types.ObjectId();
  await Booking.collection.insertOne({
    _id, bookingNumber: `BK-BELL-${++number}`, bookingType: 'project', status: 'rfq', professional: pro, customer,
    intakeSchedule: { startDate, endDate: new Date(startDate.getTime() + 120 * MINUTE), resources: [pro], status }, ...fields,
  } as any);
  return String(_id);
};
const bell = async (userId: Types.ObjectId, role = 'professional', query: Record<string, string> = {}) => {
  const res = { statusCode: 200, body: undefined as any, status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { this.body = body; return this; } };
  await listNotifications({ user: { _id: userId, role }, query } as any, res as any);
  expect(res.statusCode).toBe(200);
  return (res.body.data.items as any[]).map((item) => [item.eventKey, item.entityId]);
};
const REQUEST = 'professional.renovation_quotation_request';

describeDb('Quotation request in the bell when the intake starts', () => {
  beforeAll(async () => {
    await mongoose.connect(uri!, { dbName: `intake_bell_test_${process.pid}_${Date.now().toString(36)}` });
    await mongoose.connection.collection('users').insertMany([
      { _id: pro, name: 'Reno Pro', username: 'bellpro', email: 'bell-pro@test.example', role: 'professional' },
      { _id: otherPro, name: 'Other Pro', username: 'bellother', email: 'bell-other@test.example', role: 'professional' },
      { _id: customer, name: 'Reno Customer', email: 'bell-customer@test.example', role: 'customer' },
    ]);
  });
  afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
  beforeEach(async () => {
    resetIntakeStartRequestSweep();
    sendEmail.mockReset().mockResolvedValue(true);
    await Promise.all([Booking.deleteMany({}), Notification.deleteMany({})]);
  });

  it('is in the first list after the start, once, with one email', async () => {
    const id = await intake(-1000);
    expect(await bell(pro)).toEqual([[REQUEST, id]]);
    expect(await bell(pro)).toEqual([[REQUEST, id]]);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0][0]).toMatchObject({ to: 'bell-pro@test.example', title: 'Quotation request' });
  });

  it('is sent once when the bell loads twice at the same time', async () => {
    const id = await intake(-1000);
    await Promise.all([bell(pro), bell(pro)]);
    expect(await bell(pro)).toEqual([[REQUEST, id]]);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it('shows an intake that the check of the same request already picked up', async () => {
    const id = await intake(-1000);
    void sweepIntakeStartsOnRequest({ enabled: true });
    expect(await bell(pro)).toEqual([[REQUEST, id]]);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it('sends nothing for intakes that have not started, are unanswered or cancelled, or whose request is closed', async () => {
    await intake(5 * MINUTE);
    await intake(-1000, {}, 'requested');
    await intake(-1000, {}, 'cancelled');
    await intake(-1000, { status: 'rejected' });
    expect(await bell(pro)).toEqual([]);
  });

  it("another professional's bell neither shows nor sends it, nor does the customer's", async () => {
    const id = await intake(-1000);
    expect(await bell(otherPro)).toEqual([]);
    expect(await bell(customer, 'customer')).toEqual([]);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(await bell(pro)).toEqual([[REQUEST, id]]);
  });

  it('still answers with the request when the email provider hangs', async () => {
    const id = await intake(-1000);
    let release = (_sent: boolean) => {};
    sendEmail.mockImplementation(() => new Promise<boolean>((resolve) => { release = resolve; }));
    const startedAt = Date.now();
    expect(await bell(pro)).toEqual([[REQUEST, id]]);
    expect(Date.now() - startedAt).toBeLessThan(5000);
    release(true);
  });
});
