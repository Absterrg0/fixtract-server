/**
 * CodeRabbit (round 4): the availability pre-pass (availability sort and
 * date-window searches) ran every candidate's schedule in one Promise.all
 * without a per-candidate guard, so one project whose schedule build threw
 * turned the whole search into a 500.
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

const failing = vi.hoisted(() => ({ projectIds: new Set<string>() }));
vi.mock('../../utils/scheduleEngine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/scheduleEngine')>();
  return {
    ...actual,
    buildProjectScheduleProposalsWithData: vi.fn(async (project: any, ...rest: any[]) => {
      if (failing.projectIds.has(String(project?._id))) throw new Error('blocked data unavailable');
      return (actual.buildProjectScheduleProposalsWithData as any)(project, ...rest);
    }),
  };
});

const week = Object.fromEntries(
  ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'].map((key) => [key, { available: true, startTime: '08:00', endTime: '17:00' }]),
);

describeDb('search availability pre-pass isolates one project failure', () => {
  const pro = new Types.ObjectId();
  const healthy = new Types.ObjectId();
  const broken = new Types.ObjectId();
  let server: Server;
  let baseUrl = '';

  beforeAll(async () => {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    await mongoose.connect(testUri!, { dbName: `search_prepass_${process.pid}_${Date.now().toString(36)}` });
    await mongoose.connection.collection('users').insertOne({
      _id: pro, name: 'Pro', email: 'pro-prepass@test.example', role: 'professional', professionalStatus: 'approved',
      businessInfo: { timezone: 'Europe/Brussels', country: 'Belgium' }, companyAvailability: week, createdAt: new Date(),
    });
    const doc = (_id: Types.ObjectId, title: string) => ({
      _id, title, professionalId: pro, status: 'published', category: 'Interior', service: 'Painting', priceModel: 'fixed',
      resources: [String(pro)], timeMode: 'days', executionDuration: { value: 1, unit: 'days' },
      subprojects: [{ name: 'Std', pricing: { type: 'fixed', amount: 100 }, executionDuration: { value: 1, unit: 'days' } }],
      createdAt: new Date(),
    });
    await mongoose.connection.collection('projects').insertMany([doc(healthy, 'Healthy'), doc(broken, 'Broken')]);
    failing.projectIds.add(String(broken));
    const searchRouter = (await import('../../routes/Search')).default;
    const app = express();
    app.use('/api/search', searchRouter);
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server did not bind');
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 60000);

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await mongoose.connection.getClient().db(mongoose.connection.name).dropDatabase();
    await mongoose.disconnect();
  });

  const search = async (query: string) => {
    const response = await fetch(`${baseUrl}/api/search?type=projects&limit=20${query}`);
    return { status: response.status, body: await response.json() };
  };

  it('availability sort: 200, the failing project is listed last without a date', async () => {
    const { status, body } = await search('&sortBy=availability');
    expect(status).toBe(200);
    expect(body.results.map((card: any) => card.title)).toEqual(['Healthy', 'Broken']);
    expect(body.results[0].firstAvailableDate).toBeTruthy();
    expect(body.results[1].firstAvailableDate ?? null).toBeNull();
  });

  it('date window: 200, the failing project does not match the window', async () => {
    const from = new Date().toISOString().slice(0, 10);
    const to = new Date(Date.now() + 60 * 86400000).toISOString().slice(0, 10);
    const { status, body } = await search(`&startDateFrom=${from}&startDateTo=${to}`);
    expect(status).toBe(200);
    expect(body.results.map((card: any) => card.title)).toEqual(['Healthy']);
  });
});
