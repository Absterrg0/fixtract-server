import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ waitUntil: vi.fn(), scrape: vi.fn() }));
vi.mock('@vercel/functions', () => ({ waitUntil: mocks.waitUntil }));
vi.mock('../../utils/firecrawlClient', () => ({ scrapePageForLinks: mocks.scrape }));
vi.mock('../../utils/notifications/notify', () => ({ notify: vi.fn(async () => undefined), notifyAsync: vi.fn() }));
vi.mock('../../utils/notifications/runNotificationReminders', () => ({
  runNotificationReminders: vi.fn(async () => ({ unreadChat: 0, errors: [] })),
}));

import BacklinkConfig from '../../models/backlinkConfig';
import BacklinkSubmission from '../../models/backlinkSubmission';
import { runNotificationRemindersCron } from '../../handlers/Public/cron';
import { scheduleVerification } from '../../utils/backlink/verifySubmission';

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const hasDisposableMongo = Boolean(testUri && /test/i.test(testUri));
const describeDb = hasDisposableMongo ? describe : describe.skip;

const submit = (status: string) => BacklinkSubmission.create({
  userId: new mongoose.Types.ObjectId(),
  submittedUrl: 'https://blog.example/post',
  normalizedUrl: `https://blog.example/${new mongoose.Types.ObjectId()}`,
  domain: 'blog.example',
  status,
  verificationMethod: 'firecrawl',
});
const statusOf = async (id: unknown) => (await BacklinkSubmission.findById(id).lean())?.status;

describeDb('backlink verification on serverless', () => {
  beforeAll(async () => {
    await mongoose.connect(testUri!, { dbName: `fixera_backlink_test_${process.pid}` });
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  beforeEach(async () => {
    vi.clearAllMocks();
    await BacklinkSubmission.deleteMany({});
    await BacklinkConfig.getCurrentConfig();
    await BacklinkConfig.updateOne({}, { $set: { isEnabled: true } });
  });

  it('keeps the instance alive until the crawl has settled the submission', async () => {
    let finishCrawl!: (error: Error) => void;
    mocks.scrape.mockReturnValue(new Promise((_, reject) => { finishCrawl = reject; }));
    const submission = await submit('pending_verification');

    scheduleVerification(submission._id as mongoose.Types.ObjectId);
    expect(mocks.waitUntil).toHaveBeenCalledTimes(1);
    const background = mocks.waitUntil.mock.calls[0][0] as Promise<unknown>;

    await vi.waitFor(() => expect(mocks.scrape).toHaveBeenCalled());
    expect(await statusOf(submission._id)).toBe('verifying');
    finishCrawl(new Error('site down'));
    await background;
    expect(await statusOf(submission._id)).toBe('rejected');
  });

  it('daily cron rejects a stuck submission and leaves a recent one alone', async () => {
    const stuck = await submit('verifying');
    const recent = await submit('verifying');
    await BacklinkSubmission.collection.updateOne(
      { _id: stuck._id as any },
      { $set: { updatedAt: new Date(Date.now() - 11 * 60 * 1000) } },
    );

    vi.stubEnv('CRON_SECRET', 'test-cron-secret');
    const res: any = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
    const headers: Record<string, string> = { authorization: 'Bearer test-cron-secret' };
    await runNotificationRemindersCron(
      { headers, query: {}, get: (name: string) => headers[name.toLowerCase()] } as any,
      res,
    );
    vi.unstubAllEnvs();

    expect(res.status).not.toHaveBeenCalledWith(401);
    expect(await statusOf(stuck._id)).toBe('rejected');
    expect(await statusOf(recent._id)).toBe('verifying');
  });
});
