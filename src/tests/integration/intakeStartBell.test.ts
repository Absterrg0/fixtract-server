import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Notion "Renovation RFQ" 1c (client remark Dec 29): when an accepted intake
 * starts, the professional gets the quotation request. Real notification
 * sender; only the email provider is replaced.
 */
const { sendEmail, afterResponse } = vi.hoisted(() => ({
  sendEmail: vi.fn(async (..._args: any[]) => true),
  afterResponse: [] as Promise<unknown>[],
}));
vi.mock('@vercel/functions', () => ({ waitUntil: (task: Promise<unknown>) => { afterResponse.push(task); } }));
vi.mock('../../utils/emailService', async (original) => ({ ...(await original<object>()), sendNotificationEmail: sendEmail }));

import Booking from '../../models/booking';
import Notification from '../../models/notification';
import { listNotifications } from '../../handlers/User/notificationInbox';
import { runRenovationIntakeStartSweep } from '../../utils/renovationIntakeStart';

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
    await Notification.init();
    await mongoose.connection.collection('users').insertMany([
      { _id: pro, name: 'Reno Pro', username: 'bellpro', email: 'bell-pro@test.example', role: 'professional' },
      { _id: otherPro, name: 'Other Pro', username: 'bellother', email: 'bell-other@test.example', role: 'professional' },
      { _id: customer, name: 'Reno Customer', email: 'bell-customer@test.example', role: 'customer' },
    ]);
  });
  afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
  beforeEach(async () => {
    sendEmail.mockReset().mockResolvedValue(true);
    await Promise.all([Booking.deleteMany({}), Notification.deleteMany({})]);
  });

  /** Email and push follow the response. */
  const delivered = () => Promise.all(afterResponse.splice(0));

  it('is in every list when tabs and the scheduled check load at the same time, and sent once', async () => {
    const id = await intake(-1000);
    const [, ...lists] = await Promise.all([runRenovationIntakeStartSweep(), bell(pro), bell(pro), bell(pro)]);
    expect(lists).toEqual([[[REQUEST, id]], [[REQUEST, id]], [[REQUEST, id]]]);
    await delivered();
    expect(await bell(pro)).toEqual([[REQUEST, id]]);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0][0]).toMatchObject({ to: 'bell-pro@test.example', title: 'Quotation request' });
  });

  it('is sent by the next check when storing it failed', async () => {
    const id = await intake(-1000);
    const failing = vi.spyOn(Notification, 'findOneAndUpdate').mockRejectedValueOnce(new Error('database hiccup'));
    expect(await runRenovationIntakeStartSweep()).toMatchObject({ checked: 1, notified: 0, errors: [expect.stringContaining(id)] });
    failing.mockRestore();
    expect(sendEmail).not.toHaveBeenCalled();
    expect((await runRenovationIntakeStartSweep()).notified).toBe(1);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(await bell(pro)).toEqual([[REQUEST, id]]);
  });

  it('repeats a refused email for an hour, and never one that was sent', async () => {
    const id = await intake(-1000);
    const start = Date.now();
    sendEmail.mockResolvedValue(false);
    const sweepAfter = (minutes: number) => runRenovationIntakeStartSweep(new Date(start + minutes * MINUTE));
    expect(await sweepAfter(0)).toMatchObject({ checked: 1, notified: 0, errors: [expect.stringContaining(id)] });
    expect((await sweepAfter(5)).errors).toHaveLength(1);
    sendEmail.mockResolvedValue(true);
    expect((await sweepAfter(10)).notified).toBe(1);
    expect((await sweepAfter(15)).checked).toBe(0);
    expect(sendEmail).toHaveBeenCalledTimes(3);

    await intake(-1000);
    sendEmail.mockResolvedValue(false);
    expect((await sweepAfter(61)).checked).toBe(1);
    expect((await sweepAfter(66)).checked).toBe(0);
    expect(await bell(pro)).toHaveLength(2);
  });

  it('is not sent for a request that was cancelled while an earlier one was being emailed', async () => {
    await intake(-1000);
    await intake(-1000, { professional: otherPro });
    sendEmail.mockImplementationOnce(async ({ to }) => {
      const waiting = to === 'bell-pro@test.example' ? otherPro : pro;
      await Booking.updateOne({ professional: waiting }, { $set: { status: 'cancelled' } });
      return true;
    });
    expect((await runRenovationIntakeStartSweep()).notified).toBe(1);
    expect(await Notification.countDocuments({})).toBe(1);
  });

  it('sends nothing for intakes that have not started, are unanswered or cancelled, or whose request is closed', async () => {
    await intake(5 * MINUTE);
    await intake(-1000, {}, 'requested');
    await intake(-1000, {}, 'cancelled');
    await intake(-1000, { status: 'cancelled' });
    expect(await bell(pro)).toEqual([]);
    expect((await runRenovationIntakeStartSweep()).checked).toBe(0);
  });

  it("another professional's bell neither shows nor sends it, nor does the customer's", async () => {
    const id = await intake(-1000);
    expect(await bell(otherPro)).toEqual([]);
    expect(await bell(customer, 'customer')).toEqual([]);
    expect(await Notification.countDocuments({})).toBe(0);
    expect(await bell(pro)).toEqual([[REQUEST, id]]);
    await delivered();
  });

  it("no bell waits for an email, its own or another professional's", async () => {
    const id = await intake(-1000);
    const otherId = await intake(-1000, { professional: otherPro });
    const release: Array<(sent: boolean) => void> = [];
    sendEmail.mockImplementation(() => new Promise<boolean>((resolve) => { release.push(resolve); }));
    const sweep = runRenovationIntakeStartSweep();
    await vi.waitFor(() => expect(release).toHaveLength(1));
    expect(await bell(otherPro)).toEqual([[REQUEST, otherId]]);
    expect(await bell(pro)).toEqual([[REQUEST, id]]);
    await vi.waitFor(() => expect(release).toHaveLength(2));
    release.forEach((resolve) => resolve(true));
    await sweep;
    await delivered();
  });
});
