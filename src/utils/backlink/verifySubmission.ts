import mongoose from 'mongoose';
import { waitUntil } from '@vercel/functions';
import BacklinkConfig from '../../models/backlinkConfig';
import BacklinkSubmission from '../../models/backlinkSubmission';
import { scrapePageForLinks } from '../firecrawlClient';
import { extractFixtractLinks } from './verification';
import { getEffectiveAllowedDomains } from './domains';
import { rejectSubmission, verifyAndReward, reconcileVerifiedWithoutTransaction } from './rewards';
import { safeErrorSummary } from '../safeErrorLog';

const LOG_PREFIX = '[backlink]';
const STUCK_VERIFYING_MS = 10 * 60 * 1000;

async function rejectStuckVerifying(
  submissionId: mongoose.Types.ObjectId,
  reason: string,
): Promise<void> {
  const config = await BacklinkConfig.getCurrentConfig();
  const submission = await BacklinkSubmission.findOne({
    _id: submissionId,
    status: 'verifying',
  });
  if (!submission) return;
  await rejectSubmission(submission, reason, config);
}

/**
 * Crawl the submitted URL via Firecrawl, check for a Fixtract link, and
 * transition the submission to verified (+ award points) or rejected.
 */
export async function verifyBacklinkSubmission(
  submissionId: mongoose.Types.ObjectId,
): Promise<void> {
  const submission = await BacklinkSubmission.findOneAndUpdate(
    { _id: submissionId, status: 'pending_verification' },
    { $set: { status: 'verifying' } },
    { new: true },
  );

  if (!submission) {
    console.log(
      `${LOG_PREFIX} Skipping ${submissionId} — not in pending_verification state`,
    );
    return;
  }

  try {
    const config = await BacklinkConfig.getCurrentConfig();

    if (!config.isEnabled) {
      await rejectSubmission(submission, 'Program disabled', config);
      return;
    }

    const allowedDomains = getEffectiveAllowedDomains(config);

    let scrapeResult;
    try {
      scrapeResult = await scrapePageForLinks(
        submission.submittedUrl,
        config.crawlTimeoutMs,
      );
    } catch (err) {
      console.error(
        `${LOG_PREFIX} Crawl failed for ${String(submission.submittedUrl || "").split("?")[0].slice(0, 200)}:`,
        safeErrorSummary(err),
      );
      const timedOut = err instanceof Error && /timed out/i.test(err.message);
      const reason = timedOut
        ? 'We could not reach your page in time. Make sure it is publicly accessible and try again.'
        : 'We could not verify your page right now. Make sure it is publicly accessible and try again.';

      await rejectSubmission(submission, reason, config);
      return;
    }

    const foundLinks = extractFixtractLinks(
      scrapeResult,
      allowedDomains,
      config.requireFollowLink,
    );

    if (foundLinks.length === 0) {
      await rejectSubmission(
        submission,
        `No link to ${allowedDomains.join(' or ')} was found on the page`,
        config,
      );
      return;
    }

    await verifyAndReward(submission, foundLinks, scrapeResult, config);
  } catch (err) {
    console.error(
      `${LOG_PREFIX} Unhandled error in verifyBacklinkSubmission for ${submissionId}:`,
      err,
    );
    await rejectStuckVerifying(
      submissionId,
      'Verification failed unexpectedly — please try again later',
    );
  }
}

/** Reject submissions left in `verifying` long after a crawl should have finished. */
export async function recoverStuckVerifyingSubmissions(): Promise<void> {
  const cutoff = new Date(Date.now() - STUCK_VERIFYING_MS);
  const stuck = await BacklinkSubmission.find({
    status: 'verifying',
    updatedAt: { $lt: cutoff },
  }).select('_id');

  for (const submission of stuck) {
    await rejectStuckVerifying(
      submission._id,
      'Verification timed out — please resubmit',
    );
  }

  await reconcileVerifiedWithoutTransaction();
}

/**
 * Verify in the background, after the response. The crawl can take 30 seconds
 * or more, so waitUntil keeps the Vercel instance alive until it settles.
 */
export function scheduleVerification(
  submissionId: mongoose.Types.ObjectId,
): void {
  waitUntil(
    verifyBacklinkSubmission(submissionId)
      .catch((err) => {
        console.error(
          `${LOG_PREFIX} Unhandled error in verifyBacklinkSubmission for ${submissionId}:`,
          err,
        );
        return rejectStuckVerifying(
          submissionId,
          'Verification failed unexpectedly — please try again later',
        );
      })
      .catch((cleanupErr) => {
        console.error(
          `${LOG_PREFIX} rejectStuckVerifying failed for ${submissionId}:`,
          cleanupErr,
        );
      }),
  );
}
