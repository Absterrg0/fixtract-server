import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  waitUntil: vi.fn(),
  peppol: vi.fn(),
  push: vi.fn(),
  warranty: vi.fn(),
  rfq: vi.fn(),
  disputes: vi.fn(),
  refunds: vi.fn(),
  referrals: vi.fn(),
  autoAccept: vi.fn(),
}));
vi.mock('@vercel/functions', () => ({ waitUntil: mocks.waitUntil }));
vi.mock('../../../utils/fcmService', () => ({ sendPushToUser: mocks.push }));
vi.mock('../../../utils/retryPeppolDispatches', async (original) => ({
  ...(await original<typeof import('../../../utils/retryPeppolDispatches')>()),
  retryStuckPeppolDispatches: mocks.peppol,
}));
vi.mock('../../../utils/notifications/runNotificationReminders', () => ({
  runNotificationReminders: vi.fn(async () => ({ unreadChat: 0, errors: [] })),
}));
vi.mock('../../../utils/renovationIntakeStart', () => ({
  runRenovationIntakeStartSweep: vi.fn(async () => ({ checked: 0, notified: 0, errors: [] })),
}));
vi.mock('../../../utils/backlink/verifySubmission', () => ({ recoverStuckVerifyingSubmissions: vi.fn() }));
vi.mock('../../../utils/warrantyClaimChecks', () => ({ runWarrantyClaimChecks: mocks.warranty }));
vi.mock('../../../utils/rfqDeadlineCheck', () => ({ runRfqDeadlineCheck: mocks.rfq }));
vi.mock('../../../utils/disputeSlaCheck', () => ({ runDisputeSlaCheck: mocks.disputes }));
vi.mock('../../../utils/refundNegotiationSlaCheck', () => ({ runRefundNegotiationSlaCheck: mocks.refunds }));
vi.mock('../../../utils/referralSystem', async (original) => ({
  ...(await original<typeof import('../../../utils/referralSystem')>()),
  expirePendingReferrals: mocks.referrals,
}));
vi.mock('../../../utils/notifications/runCompletionAutoAccept', async (original) => ({
  ...(await original<typeof import('../../../utils/notifications/runCompletionAutoAccept')>()),
  runCompletionAutoAccept: mocks.autoAccept,
}));
vi.mock('../../../utils/checkoutSession', () => ({
  expireStaleCheckoutSessions: vi.fn(async () => ({ checked: 0, abandoned: 0, promoted: 0, inFlight: 0, errors: [] })),
}));
vi.mock('../../../utils/pointsReservationSweep', () => ({
  releaseOrphanedRedemptionReservations: vi.fn(async () => ({ checked: 0, released: 0, bound: 0, errors: [] })),
}));
// The marketing and KPI jobs need a database; without one they must fail alone.
vi.mock('../../../utils/marketing/audience', () => ({
  syncPendingBrevoResubscribes: vi.fn().mockRejectedValue(new Error('no database')),
  syncPendingBrevoUnsubscribes: vi.fn().mockRejectedValue(new Error('no database')),
  syncSubscribersFromUsers: vi.fn().mockRejectedValue(new Error('no database')),
}));
vi.mock('../../../models/marketingCampaign', () => ({ default: { find: () => { throw new Error('no database'); } } }));

import { runNotificationRemindersCron } from '../../../handlers/Public/cron';
import { notifyVerificationRejected } from '../../../utils/backlink/notifications';
import { notifyAsync } from '../../../utils/notifications/notify';

const response = () => {
  const res: any = {};
  res.status = vi.fn(() => res);
  res.json = vi.fn(() => res);
  return res;
};

describe('Vercel free tier', () => {
  beforeEach(() => { vi.clearAllMocks(); vi.stubEnv('CRON_SECRET', 'test-secret'); });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it('has a single cron, running once a day', () => {
    const config = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../../vercel.json'), 'utf8'));
    expect(config.crons).toHaveLength(1);
    expect(config.crons[0].path).toBe('/api/public/cron/notification-reminders');
    expect(config.crons[0].schedule).toMatch(/^\d+ \d+ \* \* \*$/);
  });

  it('runs the Peppol retry from the daily cron within the remaining time', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.peppol.mockResolvedValue({ checked: 1, results: [] });
    await runNotificationRemindersCron({ headers: { authorization: 'Bearer test-secret' } } as any, response());
    expect(mocks.peppol).toHaveBeenCalledTimes(1);
    const { timeBudgetMs } = mocks.peppol.mock.calls[0][0];
    expect(timeBudgetMs).toBeGreaterThan(0);
    expect(timeBudgetMs).toBeLessThanOrEqual(220_000);
  });

  it('applies every deadline once a day, and one failing job does not stop the others', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.rfq.mockRejectedValue(new Error('booking 123 broke'));
    mocks.refunds.mockResolvedValue({ scanned: 2, escalated: 2, errors: 0 });
    mocks.warranty.mockResolvedValue({ escalated: 1, closed: 3, errors: ['Failed to auto-close claim 456'] });
    mocks.disputes.mockResolvedValue({ scanned: 1, notified: 1, errors: 0 });
    mocks.referrals.mockResolvedValue(4);
    mocks.autoAccept.mockResolvedValue({ autoAccepted: 5, recovered: 0, skipped: 0, errors: [] });
    const res = response();
    await runNotificationRemindersCron({ headers: { authorization: 'Bearer test-secret' } } as any, res);

    for (const job of [mocks.rfq, mocks.refunds, mocks.warranty, mocks.disputes, mocks.referrals, mocks.autoAccept, mocks.peppol]) {
      expect(job).toHaveBeenCalledTimes(1);
    }
    const { timeBudgetMs } = mocks.autoAccept.mock.calls[0][0];
    expect(timeBudgetMs).toBeGreaterThan(0);
    expect(timeBudgetMs).toBeLessThanOrEqual(120_000);
    const { deadlines } = res.json.mock.calls[0][0].data;
    expect(deadlines.failed).toEqual(['RFQ deadlines', 'Warranty deadlines']);
    expect(deadlines.summary).toMatchObject({ refundsEscalated: 2, warrantyClosed: 3, disputesNotified: 1, referralsExpired: 4, completionsAccepted: 5 });
    expect(JSON.stringify(res.json.mock.calls[0][0])).not.toMatch(/123|456/);
  });

  it('hands background notifications to waitUntil', async () => {
    notifyAsync({ userId: '64b000000000000000000001', eventKey: 'unknown.event' } as any);
    expect(mocks.waitUntil).toHaveBeenCalledTimes(1);
    await expect(mocks.waitUntil.mock.calls[0][0]).resolves.toMatchObject({ skipped: 'unknown_event' });
  });

  it('hands backlink push messages to waitUntil', async () => {
    const id = new mongoose.Types.ObjectId();
    notifyVerificationRejected(id, id, 'blog.example', 'No link found', 24);
    expect(mocks.waitUntil).toHaveBeenCalledTimes(1);
    await expect(mocks.waitUntil.mock.calls[0][0]).resolves.toBeUndefined();
  });
});
