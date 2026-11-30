/**
 * Round 4 staging O2: the search card said "Available: 30 Nov" for an
 * hour-mode project with a 1-day preparation while the booking wizard's first
 * slot was 1 Dec 08:00.
 *
 * Root cause: preparation is a package setting, the wizard always books a
 * package (schedule-proposals?subprojectIndex=N), but the card's own date came
 * from the package-less project proposal, which has no preparation. The card
 * date must be the earliest package proposal — what the wizard offers.
 *
 * Disposable-DB tests: run only with a local FIXERA_TEST_MONGODB_URI.
 */
import mongoose, { Types } from 'mongoose';
import express from 'express';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { isLocalMongoTestUri } from '../localMongoUri';

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = isLocalMongoTestUri(testUri) ? describe : describe.skip;

vi.hoisted(() => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'round4-search-first-available';
});

import { buildProjectScheduleProposals } from '../../utils/scheduleEngine';

const week = Object.fromEntries(
  ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'].map((key) => [key, { available: true, startTime: '08:00', endTime: '17:00' }]),
);

describeDb('round 4 O2: search card first-available date = booking wizard first slot', () => {
  const pro = new Types.ObjectId();
  const hourProject = new Types.ObjectId();
  const twoPackages = new Types.ObjectId();
  const noPackages = new Types.ObjectId();
  let server: Server;
  let baseUrl = '';

  beforeAll(async () => {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    await mongoose.connect(testUri!, { dbName: `r4_search_first_${process.pid}_${Date.now().toString(36)}` });
    vi.useFakeTimers({ toFake: ['Date'] });
    // Monday 30 Nov 2026, 05:00 in Brussels (the staging run).
    vi.setSystemTime(new Date('2026-11-30T04:00:00Z'));
    await mongoose.connection.collection('users').insertOne({
      _id: pro, name: 'Sophie', email: 'sophie-o2@test.example', role: 'professional', professionalStatus: 'approved',
      businessInfo: { timezone: 'UTC', country: 'Belgium', city: 'Antwerp' }, companyAvailability: week,
      createdAt: new Date('2026-01-01T00:00:00Z'),
    });
    const base = {
      professionalId: pro, status: 'published', category: 'Interior', service: 'Painting', priceModel: 'hourly',
      resources: [String(pro)], minResources: 1, timeMode: 'hours',
      distance: { address: 'Meir 1, Antwerp', maxKmRange: 60, noBorders: true },
    };
    const pkg = (name: string, prepDays: number) => ({
      name, pricing: { type: 'fixed', amount: 100 },
      preparationDuration: { value: prepDays, unit: 'days' },
      executionDuration: { value: 2, unit: 'hours' },
      buffer: { value: 1, unit: 'hours' },
    });
    await mongoose.connection.collection('projects').insertMany([
      {
        // The staging QA r4 project: durations on the project AND the package.
        ...base, _id: hourProject, title: 'QA r4 Paint 1d-2-1 hours',
        preparationDuration: { value: 1, unit: 'days' },
        executionDuration: { value: 2, unit: 'hours' },
        bufferDuration: { value: 1, unit: 'hours' },
        subprojects: [pkg('QA r4 standard 2 hours', 1)],
        createdAt: new Date('2026-11-29T00:00:00Z'),
      },
      {
        ...base, _id: twoPackages, title: 'Two packages 3d / 1d',
        executionDuration: { value: 2, unit: 'hours' },
        subprojects: [pkg('Slow', 3), pkg('Quick', 1)],
        createdAt: new Date('2026-11-28T00:00:00Z'),
      },
      {
        ...base, _id: noPackages, title: 'No packages',
        executionDuration: { value: 2, unit: 'hours' },
        subprojects: [],
        createdAt: new Date('2026-11-27T00:00:00Z'),
      },
    ]);
    const searchRouter = (await import('../../routes/Search')).default;
    const app = express();
    app.set('trust proxy', 1);
    app.use('/api/search', searchRouter);
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server did not bind');
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 60000);

  afterAll(async () => {
    vi.useRealTimers();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await mongoose.connection.getClient().db(mongoose.connection.name).dropDatabase();
    await mongoose.disconnect();
  });

  const cards = async (query = '') => {
    const response = await fetch(`${baseUrl}/api/search?type=projects&limit=20${query}`);
    expect(response.status).toBe(200);
    const body = await response.json();
    return new Map<string, any>(body.results.map((card: any) => [String(card._id), card]));
  };
  // What the booking wizard requests: /schedule-proposals?subprojectIndex=N.
  const wizard = async (project: Types.ObjectId, index?: number) =>
    (await buildProjectScheduleProposals(String(project), index))!;

  for (const sort of ['', '&sortBy=availability']) {
    it(`hour mode, 1-day package preparation: card date is the wizard's first day (1 Dec), not today${sort ? ' (availability sort)' : ''}`, async () => {
      const card = (await cards(sort)).get(String(hourProject))!;
      const wizardProposals = await wizard(hourProject, 0);
      expect(new Date(wizardProposals.earliestBookableDate!).toISOString()).toBe('2026-11-30T23:00:00.000Z');
      expect(card.firstAvailableDate).toBe('2026-11-30T23:00:00.000Z');
      expect(card.subprojects[0].firstAvailableDate).toBe(card.firstAvailableDate);
      // The window shown on the card is the wizard's first slot, 1 Dec 08:00 Brussels.
      expect(new Date(card.firstAvailableWindow.start).toISOString()).toBe(new Date(wizardProposals.earliestProposal!.start).toISOString());
      expect(new Date(card.firstAvailableWindow.start).toISOString()).toBe('2026-12-01T07:00:00.000Z');
    });

    it(`several packages: the card shows the earliest package the wizard can book${sort ? ' (availability sort)' : ''}`, async () => {
      const card = (await cards(sort)).get(String(twoPackages))!;
      const slow = await wizard(twoPackages, 0);
      const quick = await wizard(twoPackages, 1);
      expect(new Date(quick.earliestBookableDate!).getTime()).toBeLessThan(new Date(slow.earliestBookableDate!).getTime());
      expect(card.firstAvailableDate).toBe(new Date(quick.earliestBookableDate!).toISOString());
    });

    it(`a project without packages keeps the project-level proposal${sort ? ' (availability sort)' : ''}`, async () => {
      const card = (await cards(sort)).get(String(noPackages))!;
      const proposals = await wizard(noPackages);
      expect(card.firstAvailableDate).toBe(new Date(proposals.earliestBookableDate!).toISOString());
    });
  }
});
