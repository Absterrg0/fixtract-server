/**
 * FT3.2 #20 — a project with a small service radius (10 km) must be found by
 * a customer at (or next to) the project's own address, against the real
 * $geoNear pipeline on a disposable local MongoDB.
 */
import mongoose, { Types } from 'mongoose';
import express from 'express';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { isLocalMongoTestUri } from '../localMongoUri';

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = isLocalMongoTestUri(testUri) ? describe : describe.skip;

vi.hoisted(() => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'search-radius-test-jwt-secret';
});

// Bouchoutlaan 1, 1860 Meise, Belgium (Google geocode).
const MEISE = { lat: 50.9293, lng: 4.3271 };
let server: Server;
let baseUrl = '';
const proId = new Types.ObjectId();
const projectId = new Types.ObjectId();

const search = async (params: Record<string, string>) => {
  const query = new URLSearchParams({ type: 'projects', limit: '20', ...params });
  const response = await fetch(`${baseUrl}/api/search?${query.toString()}`);
  return { status: response.status, body: await response.json() };
};
const ids = (body: any) => (body.results || []).map((project: any) => String(project._id));

describeDb('project search service radius (disposable local MongoDB)', () => {
  beforeAll(async () => {
    await mongoose.connect(testUri!, { dbName: `search_radius_${process.pid}_${Date.now().toString(36)}` });
    const Project = (await import('../../models/project')).default;
    await Project.createIndexes();
    await mongoose.connection.collection('users').insertOne({
      _id: proId,
      role: 'professional',
      professionalStatus: 'approved',
      name: 'Radius Pro',
      username: 'radius-pro',
      email: 'pro@search-radius-test.example',
      phone: '+3200000001',
      businessInfo: { timezone: 'Europe/Brussels', city: 'Meise', country: 'Belgium' },
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    });
    await mongoose.connection.collection('projects').insertOne({
      _id: projectId,
      title: 'Painting in Meise',
      description: 'Walls and ceilings',
      status: 'published',
      professionalId: proId,
      category: 'Interior',
      service: 'Painter & Wallpaperer',
      priceModel: 'fixed',
      timeMode: 'days',
      executionDuration: { value: 2, unit: 'days' },
      distance: {
        address: 'Bouchoutlaan 1, 1860 Meise, België',
        useCompanyAddress: false,
        maxKmRange: 10,
        noBorders: false,
        location: { type: 'Point', coordinates: [MEISE.lng, MEISE.lat] },
      },
      subprojects: [{ name: 'Basic', pricing: { type: 'fixed', amount: 100 }, executionDuration: { value: 2, unit: 'days' } }],
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    });

    const searchRouter = (await import('../../routes/Search')).default;
    const app = express();
    app.use('/api/search', searchRouter);
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server did not bind');
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 120000);

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (mongoose.connection.name?.startsWith('search_radius_')) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it('finds the 10 km project for a customer at the same address', async () => {
    const { status, body } = await search({
      loc: 'Meise, België',
      customerCity: 'Meise',
      customerCountry: 'België',
      customerAddress: 'Meise, België',
      customerLat: String(MEISE.lat),
      customerLon: String(MEISE.lng),
    });
    expect(status).toBe(200);
    expect(ids(body)).toEqual([String(projectId)]);
  });

  it('finds it from ~6 km away and drops it beyond 10 km', async () => {
    // Vilvoorde centre (~6 km) and Aalst (~25 km).
    const near = await search({ customerLat: '50.9281', customerLon: '4.4295', customerCountry: 'Belgium' });
    expect(near.status).toBe(200);
    expect(ids(near.body)).toEqual([String(projectId)]);
    const far = await search({ customerLat: '50.9378', customerLon: '4.0403', customerCountry: 'Belgium' });
    expect(far.status).toBe(200);
    expect(ids(far.body)).toEqual([]);
  });

  it('re-geocodes the customer profile address so the search uses the new location', async () => {
    const { updateCustomerProfile } = await import('../../handlers/User/profileManagement');
    const User = (await import('../../models/user')).default;
    const customerId = new Types.ObjectId();
    // Signed up in Ghent (≈50 km away), never geocoded again before the fix.
    await mongoose.connection.collection('users').insertOne({
      _id: customerId,
      role: 'customer',
      customerType: 'individual',
      name: 'Radius Customer',
      email: 'customer@search-radius-test.example',
      phone: '+3200000002',
      location: { type: 'Point', coordinates: [3.7174, 51.0543], address: 'Korenmarkt 1', city: 'Gent', country: 'Belgium', postalCode: '9000' },
    });
    const realFetch = globalThis.fetch;
    const geocoded: string[] = [];
    process.env.GOOGLE_MAPS_API_KEY = 'test-key';
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input);
      if (!url.startsWith('https://maps.googleapis.com/')) return realFetch(input, init);
      geocoded.push(decodeURIComponent(new URL(url).searchParams.get('address') || ''));
      return new Response(JSON.stringify({ status: 'OK', results: [{ geometry: { location: MEISE } }] }), { status: 200 });
    }) as typeof fetch;
    try {
      const res: any = { statusCode: 0, body: null, status(code: number) { this.statusCode = code; return this; }, json(body: any) { this.body = body; return this; } };
      await updateCustomerProfile(
        { body: { address: 'Bouchoutlaan 1', city: 'Meise', country: 'Belgium', postalCode: '1860' }, user: { id: String(customerId) } } as any,
        res,
        (() => undefined) as any,
      );
      expect(res.statusCode).toBe(200);
      expect(geocoded).toEqual(['Bouchoutlaan 1, 1860 Meise, Belgium']);
      const saved: any = await User.findById(customerId).lean();
      expect(saved.location.coordinates).toEqual([MEISE.lng, MEISE.lat]);

      // A geocoding failure keeps the last known point (booking creation
      // needs one) instead of wiping it.
      globalThis.fetch = (async (input: any, init?: any) => {
        const url = String(input);
        if (!url.startsWith('https://maps.googleapis.com/')) return realFetch(input, init);
        return new Response(JSON.stringify({ status: 'ZERO_RESULTS', results: [] }), { status: 200 });
      }) as typeof fetch;
      await updateCustomerProfile(
        { body: { address: 'Nowhere 99', city: 'Meise', country: 'Belgium', postalCode: '1860' }, user: { id: String(customerId) } } as any,
        res,
        (() => undefined) as any,
      );
      expect(res.statusCode).toBe(200);
      const kept: any = await User.findById(customerId).lean();
      expect(kept.location.coordinates).toEqual([MEISE.lng, MEISE.lat]);
      expect(kept.location.address).toBe('Nowhere 99');
      expect(kept.location.geocodePending).toBe(true);

      // Submitting the same address again once geocoding recovers retries it:
      // the kept point belongs to the previous address, not to this one.
      const NOWHERE = { lat: 50.94, lng: 4.33 };
      const retried: string[] = [];
      globalThis.fetch = (async (input: any, init?: any) => {
        const url = String(input);
        if (!url.startsWith('https://maps.googleapis.com/')) return realFetch(input, init);
        retried.push(decodeURIComponent(new URL(url).searchParams.get('address') || ''));
        return new Response(JSON.stringify({ status: 'OK', results: [{ geometry: { location: NOWHERE } }] }), { status: 200 });
      }) as typeof fetch;
      await updateCustomerProfile(
        { body: { address: 'Nowhere 99', city: 'Meise', country: 'Belgium', postalCode: '1860' }, user: { id: String(customerId) } } as any,
        res,
        (() => undefined) as any,
      );
      expect(res.statusCode).toBe(200);
      expect(retried).toEqual(['Nowhere 99, 1860 Meise, Belgium']);
      const resolved: any = await User.findById(customerId).lean();
      expect(resolved.location.coordinates).toEqual([NOWHERE.lng, NOWHERE.lat]);
      expect(resolved.location.geocodePending).toBeUndefined();

      // A resolved address submitted unchanged is not geocoded again.
      await updateCustomerProfile(
        { body: { address: 'Nowhere 99', city: 'Meise', country: 'Belgium', postalCode: '1860' }, user: { id: String(customerId) } } as any,
        res,
        (() => undefined) as any,
      );
      expect(retried).toHaveLength(1);
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.GOOGLE_MAPS_API_KEY;
    }

    const found = await search({ customerLat: String(MEISE.lat), customerLon: String(MEISE.lng), customerCountry: 'Belgium' });
    expect(ids(found.body)).toEqual([String(projectId)]);
  });

  it('ignores the legacy (0, 0) placeholder and falls back to the address match', async () => {
    const { body } = await search({ loc: 'Meise, België', customerCity: 'Meise', customerCountry: 'België', customerLat: '0', customerLon: '0' });
    expect(ids(body)).toEqual([String(projectId)]);
  });
});
