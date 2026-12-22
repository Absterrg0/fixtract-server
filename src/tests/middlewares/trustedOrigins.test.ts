import cookieParser from 'cookie-parser';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isTrustedOrigin, rejectUntrustedCookieWrites } from '../../middlewares/trustedOrigins';

describe('trusted origins', () => {
  let server: Server;
  let url: string;
  beforeAll(async () => {
    const app = express();
    app.use(cookieParser());
    app.use(rejectUntrustedCookieWrites);
    app.all('/x', (_req, res) => { res.json({ ok: true }); });
    await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/x`;
  });
  afterAll(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));
  beforeEach(() => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('FRONTEND_URL', 'https://site.example/');
    vi.stubEnv('ALLOWED_ORIGINS', ' https://www.site.example, not a url ,');
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('trusts only the configured websites in production', () => {
    expect(isTrustedOrigin('https://site.example')).toBe(true);
    expect(isTrustedOrigin('https://www.site.example')).toBe(true);
    for (const origin of ['https://evil.example', 'https://site.example.evil.example', 'http://site.example', 'http://localhost:3000', 'null', '']) {
      expect(isTrustedOrigin(origin), origin).toBe(false);
    }
  });

  it('trusts local development hosts outside production', () => {
    vi.stubEnv('NODE_ENV', 'development');
    expect(isTrustedOrigin('http://localhost:3000')).toBe(true);
    expect(isTrustedOrigin('https://evil.example')).toBe(false);
  });

  const send = (method: string, headers: Record<string, string>) =>
    fetch(url, { method, headers }).then((response) => response.status);

  it('blocks writes that carry the login cookie from another website', async () => {
    const cookie = 'auth-token=abc';
    expect(await send('POST', { cookie, origin: 'https://evil.example' })).toBe(403);
    expect(await send('DELETE', { cookie, origin: 'null' })).toBe(403);
    expect(await send('POST', { cookie, origin: 'https://site.example' })).toBe(200);
    expect(await send('POST', { cookie })).toBe(200);
    expect(await send('GET', { cookie, origin: 'https://evil.example' })).toBe(200);
    expect(await send('POST', { origin: 'https://evil.example' })).toBe(200);
  });
});
