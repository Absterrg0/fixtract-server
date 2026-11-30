/**
 * Client remark 4.3 (optional repair): balances keep the expiry date stored
 * when their points were last earned. A balance earned while "Loyalty &
 * Points → Expiry Months" was 12 therefore still shows that 12-month date
 * after the setting was lowered, until the user earns again.
 *
 * This script re-bases every balance to "last earning + current Expiry
 * Months". Default is a dry run (read-only report); pass `--apply` to write.
 * Balances the new date would expire immediately are skipped and counted.
 *
 * Usage: npx tsx src/scripts/fix/rebasePointsExpiry.ts [--apply]
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import path from 'path';
import { rebasePointsExpiries } from '../../utils/pointsSystem';

dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const unknown = argv.filter((arg) => arg !== '--apply' && arg !== '--dry-run');
  if (unknown.length > 0 || (argv.includes('--apply') && argv.includes('--dry-run'))) {
    throw new Error(`Usage: rebasePointsExpiry.ts [--apply] (got ${argv.join(' ')})`);
  }
  const apply = argv.includes('--apply');
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!uri) throw new Error('MONGODB_URI (or MONGO_URI) is required');
  await mongoose.connect(uri);
  try {
    const report = await rebasePointsExpiries({ apply });
    console.log(`${apply ? 'Applied' : 'Dry run'}: ${JSON.stringify(report)}`);
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) main().catch((error) => {
  console.error('Points expiry rebase failed:', error);
  process.exitCode = 1;
});
