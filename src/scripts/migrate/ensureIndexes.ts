/**
 * Builds the indexes declared in src/models. The app does not do this on
 * Vercel, where it would repeat on every cold start.
 *
 * Vercel runs this once per deploy through the `vercel-build` script, and only
 * production deploys touch the database. To run it by hand:
 *   npm run migrate:indexes
 */
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import { ensureAllIndexes } from '../../utils/ensureAllIndexes';

dotenv.config();

const main = async () => {
  if (process.argv.includes('--deploy') && process.env.VERCEL_ENV !== 'production') {
    console.log(`[indexes] Skipped: not a production deploy (${process.env.VERCEL_ENV || 'unknown'}).`);
    return;
  }
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!uri) throw new Error('MONGODB_URI or MONGO_URI is not defined');

  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, maxPoolSize: 5 });
  try {
    const { models, failures } = await ensureAllIndexes();
    // Reported, not fatal: one bad index must not block an unrelated deploy.
    for (const failure of failures) console.error(`[indexes] FAILED ${failure}`);
    console.log(`[indexes] Checked ${models} models, ${failures.length} failed.`);
  } finally {
    await mongoose.disconnect();
  }
};

main().catch((error) => {
  console.error('[indexes] Could not check indexes:', error);
  process.exit(1);
});
