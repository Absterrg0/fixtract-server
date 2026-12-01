import PointTransaction from '../models/pointTransaction';

const LEGACY_INDEX_NAME = 'userId_1_relatedBooking_1_source_1';
let ensured = false;
let inFlight: Promise<void> | null = null;

/**
 * FT3 #12 round 3b: drop the legacy unique { userId, relatedBooking, source }
 * index (it blocked a second points redemption on the same booking, e.g. the
 * next milestone, and a second admin adjustment for the same user) and build
 * the indexes the model now declares. Mongoose never drops an index on its
 * own. Idempotent and safe to re-run; documents are not modified.
 */
export async function ensurePointTransactionIndexes(): Promise<void> {
  if (ensured) return;
  if (!inFlight) {
    inFlight = run().then(() => { ensured = true; }).finally(() => { inFlight = null; });
  }
  await inFlight;
}

async function run(): Promise<void> {
  let indexes: Array<{ name?: string; unique?: boolean; partialFilterExpression?: unknown }> = [];
  try {
    indexes = await PointTransaction.collection.indexes();
  } catch (error: any) {
    // The collection does not exist yet: nothing to drop.
    if (error?.codeName !== 'NamespaceNotFound' && error?.code !== 26) throw error;
  }
  const legacy = indexes.find((index) => index.name === LEGACY_INDEX_NAME
    && index.unique && !index.partialFilterExpression);
  if (legacy) {
    console.log(`Dropping legacy unique point transaction index "${LEGACY_INDEX_NAME}"`);
    try {
      await PointTransaction.collection.dropIndex(LEGACY_INDEX_NAME);
    } catch (error: any) {
      if (error?.code !== 27 && error?.codeName !== 'IndexNotFound') throw error;
    }
  }
  await PointTransaction.createIndexes();
}
