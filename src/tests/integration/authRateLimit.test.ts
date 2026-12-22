import mongoose from 'mongoose';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isLocalMongoTestUri } from '../localMongoUri';
import { loginAccountLimiter, MongoRateLimitStore, otpSendLimiter } from '../../middlewares/authRateLimit';
import RateLimitCounter from '../../models/rateLimitCounter';

const uri = process.env.FIXERA_TEST_MONGODB_URI;
const local = isLocalMongoTestUri(uri);

describe.skipIf(!local)('sign-in rate limits', () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    await mongoose.connect(uri!, { dbName: `auth_rate_limit_${process.pid}` });
    const app = express();
    app.set('trust proxy', 1);
    app.use(express.json());
    app.post('/login', loginAccountLimiter, (_req, res) => { res.status(401).json({ success: false }); });
    app.post('/otp', (req, _res, next) => { (req as any).user = { _id: req.headers['x-user'] }; next(); }, otpSendLimiter, (_req, res) => { res.json({ success: true }); });
    await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(async () => { await RateLimitCounter.deleteMany({}); });
  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => { server.close(() => resolve()); });
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  const login = (email: unknown, ip = '203.0.113.1') =>
    fetch(`${base}/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify({ email, password: 'x' }) });

  it('stops guessing one account after 10 attempts, without affecting others', async () => {
    const statuses = await Promise.all(Array.from({ length: 12 }, (_, i) => login(i % 2 ? 'A@x.example ' : 'a@x.example').then((r) => r.status)));
    expect(statuses.filter((status) => status === 401)).toHaveLength(10);
    const blocked = await login('a@x.example');
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({ code: 'RATE_LIMITED' });
    expect((await login('b@x.example')).status).toBe(401);
    // The account's owner, elsewhere, is not locked out.
    expect((await login('a@x.example', '203.0.113.2')).status).toBe(401);
    expect((await login({ $gt: '' })).status).toBe(401);
  });

  it('limits code sends per user', async () => {
    const send = (user: string) => fetch(`${base}/otp`, { method: 'POST', headers: { 'x-user': user } }).then((r) => r.status);
    for (let i = 0; i < 10; i++) expect(await send('u1')).toBe(200);
    expect(await send('u1')).toBe(429);
    expect(await send('u2')).toBe(200);
  });

  it('shares the count between server instances, restarts after the window and stores no personal data', async () => {
    const instance = () => { const store = new MongoRateLimitStore('t'); store.init({ windowMs: 60_000 } as any); return store; };
    const [a, b] = [instance(), instance()];
    await a.increment('a@x.example');
    expect((await b.increment('a@x.example')).totalHits).toBe(2);
    const [row] = await RateLimitCounter.find().lean();
    expect(row._id).not.toContain('x.example');
    await RateLimitCounter.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const restarted = await a.increment('a@x.example');
    expect(restarted.totalHits).toBe(1);
    expect(restarted.resetTime!.getTime()).toBeGreaterThan(Date.now());
  });

  it('lets people sign in when the counter is unavailable', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const broken = vi.spyOn(RateLimitCounter, 'findOneAndUpdate').mockImplementation(() => { throw new Error('down'); });
    expect((await login('a@x.example')).status).toBe(401);
    broken.mockRestore();
  });
});
