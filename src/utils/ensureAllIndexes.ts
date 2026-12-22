import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import BacklinkSubmission from '../models/backlinkSubmission';
import { ensureNonUniquePhoneIndex } from './ensureNonUniquePhoneIndex';
import { ensurePointTransactionIndexes } from './ensurePointTransactionIndexes';

const MODELS_DIR = path.resolve(__dirname, '../models');

/** Registers every model so a new file in src/models is picked up without a list to maintain. */
async function loadAllModels(): Promise<void> {
  const files = fs.readdirSync(MODELS_DIR).filter((file) => /\.(ts|js)$/.test(file) && !file.endsWith('.d.ts'));
  for (const file of files) await import(path.join(MODELS_DIR, file));
}

/**
 * Builds every index declared on a model, after removing the legacy ones that
 * conflict with them. Needs an open mongoose connection. Safe to re-run.
 *
 * One failing index does not stop the others; failures are returned.
 */
export async function ensureAllIndexes(): Promise<{ models: number; failures: string[] }> {
  await loadAllModels();
  const failures: string[] = [];
  const attempt = async (label: string, work: () => Promise<unknown>) => {
    try {
      await work();
    } catch (error) {
      failures.push(`${label}: ${(error as Error).message}`);
    }
  };

  await attempt('User legacy phone index', ensureNonUniquePhoneIndex);
  await attempt('PointTransaction legacy index', ensurePointTransactionIndexes);
  await attempt('BacklinkSubmission', () => BacklinkSubmission.syncIndexes());

  const models = Object.values(mongoose.models);
  for (const model of models) {
    if (model.modelName === BacklinkSubmission.modelName) continue;
    await attempt(model.modelName, () => model.createIndexes());
  }
  return { models: models.length, failures };
}
