import mongoose from 'mongoose';
import dotenv from 'dotenv';
import { ensurePointTransactionIndexes } from '../../utils/ensurePointTransactionIndexes';

dotenv.config();

/**
 * FT3 #12 round 3b: drop the legacy unique point-transaction index and build
 * the current ones. Deploys also do this (ensureIndexes.ts); this script runs it
 * explicitly. Usage: npx tsx src/scripts/migrate/fixPointTransactionIndexes.ts
 */
const main = async () => {
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!uri) throw new Error('MONGODB_URI or MONGO_URI is not defined');
  await mongoose.connect(uri);
  try {
    await ensurePointTransactionIndexes();
    console.log('Point transaction indexes are up to date.');
  } finally {
    await mongoose.disconnect();
  }
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
