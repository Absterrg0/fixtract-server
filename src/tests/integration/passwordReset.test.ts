import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import express from 'express';
import cookieParser from 'cookie-parser';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import type { Server } from 'node:http';

// Round 5, Final Touches Part 4 item 8: forgot / reset password flow.
const { sendEmailMock } = vi.hoisted(() => ({ sendEmailMock: vi.fn(async () => true) }));
vi.mock('../../utils/emailService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/emailService')>();
  return { ...actual, sendEmail: sendEmailMock };
});

import authRouter from '../../routes/Auth';
import User from '../../models/user';
import { localizeApiResponses } from '../../i18n/middleware';
import { forgotPasswordTiming } from '../../handlers/Auth/passwordReset';
import {
  PASSWORD_RESET_TTL_MS,
  hashPasswordResetToken,
  isSessionRevokedByPasswordChange,
} from '../../utils/passwordReset';
import generateToken from '../../utils/functions';

describe('isSessionRevokedByPasswordChange', () => {
  it('keeps sessions when no reset happened', () => {
    expect(isSessionRevokedByPasswordChange({ iat: 1 }, {})).toBe(false);
  });
  it('revokes tokens issued before the reset and keeps later ones', () => {
    const changedAt = new Date('2026-12-04T10:00:00.500Z');
    const seconds = Math.floor(changedAt.getTime() / 1000);
    expect(isSessionRevokedByPasswordChange({ iat: seconds - 1 }, { passwordChangedAt: changedAt })).toBe(true);
    expect(isSessionRevokedByPasswordChange({ iat: seconds }, { passwordChangedAt: changedAt })).toBe(false);
    expect(isSessionRevokedByPasswordChange({ iat: seconds + 60 }, { passwordChangedAt: changedAt })).toBe(false);
    expect(isSessionRevokedByPasswordChange({}, { passwordChangedAt: changedAt })).toBe(true);
  });
});

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = testUri ? describe : describe.skip;

let server: Server;
let baseUrl = '';
let ipCounter = 0;

const post = (path: string, body: unknown, language = 'en') =>
  fetch(`${baseUrl}/api/auth${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'accept-language': language,
      'x-forwarded-for': `198.18.7.${(ipCounter = (ipCounter % 250) + 1)}`,
    },
    body: JSON.stringify(body),
  });

const tokenFromLastEmail = (): string => {
  const calls = sendEmailMock.mock.calls as unknown as Array<[string, string, string, Record<string, unknown>]>;
  const html = calls[calls.length - 1][2];
  const match = /reset-password\?token=([a-f0-9]{64})/.exec(html);
  if (!match) throw new Error('no reset link in email');
  return match[1];
};

describeDb('forgot / reset password (real Mongo)', () => {
  let userId: mongoose.Types.ObjectId;

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
    process.env.FRONTEND_URL = 'https://staging.fixtract.test/';
    forgotPasswordTiming.minimumResponseMs = 0;
    await mongoose.connect(testUri!, { dbName: `fixera_test_password_reset_${Date.now()}` });
    const app = express();
    app.set('trust proxy', 1);
    app.use(express.json());
    app.use(cookieParser());
    app.use(localizeApiResponses);
    app.use('/api/auth', authRouter);
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server did not bind');
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    await mongoose.connection.db?.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    sendEmailMock.mockClear();
    sendEmailMock.mockResolvedValue(true);
    await User.deleteMany({});
    const user = await User.create({
      name: 'Jan Peeters',
      email: 'jan@example.com',
      phone: '+32470000001',
      password: await bcrypt.hash('oldpass1', 4),
      role: 'customer',
      marketingLocale: 'nl',
    });
    userId = user._id as mongoose.Types.ObjectId;
  });

  it('answers the same for known and unknown addresses (no enumeration)', async () => {
    const known = await post('/forgot-password', { email: 'JAN@example.com ' });
    const unknown = await post('/forgot-password', { email: 'nobody@example.com' });
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(await known.json()).toEqual(await unknown.json());
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });

  it('stores only a hash of the token, with a 1 hour expiry, and mails a localized link', async () => {
    const before = Date.now();
    await post('/forgot-password', { email: 'jan@example.com' }, 'fr');
    const token = tokenFromLastEmail();
    const [to, subject, html, meta] = sendEmailMock.mock.calls[0] as unknown as [string, string, string, Record<string, unknown>];
    expect(to).toBe('jan@example.com');
    expect(subject).toBe('Réinitialisez votre mot de passe Fixtract');
    expect(html).toContain('https:&#x2F;&#x2F;staging.fixtract.test&#x2F;reset-password?token=');
    expect(meta).toMatchObject({ template: 'password_reset', redactLogUrls: true });

    const stored = await User.findById(userId)
      .select('+passwordResetTokenHash +passwordResetExpires')
      .lean();
    expect(stored?.passwordResetTokenHash).toBe(hashPasswordResetToken(token));
    expect(stored?.passwordResetTokenHash).not.toContain(token);
    const expiresIn = new Date(stored!.passwordResetExpires!).getTime() - before;
    expect(expiresIn).toBeGreaterThan(PASSWORD_RESET_TTL_MS - 5000);
    expect(expiresIn).toBeLessThanOrEqual(PASSWORD_RESET_TTL_MS + 5000);
  });

  it('falls back to the account language when the request has none', async () => {
    await fetch(`${baseUrl}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.18.8.1' },
      body: JSON.stringify({ email: 'jan@example.com' }),
    });
    expect(sendEmailMock.mock.calls[0][1]).toBe('Stel je Fixtract-wachtwoord opnieuw in');
  });

  it('resets the password once, revokes older sessions and rejects reuse', async () => {
    const oldSession = jwt.sign({ id: userId }, process.env.JWT_SECRET!, {
      expiresIn: '30d',
    });
    // Make the old session clearly older than the reset (iat has second precision).
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await post('/forgot-password', { email: 'jan@example.com' });
    const token = tokenFromLastEmail();

    const tooShort = await post('/reset-password', { token, newPassword: '123' });
    expect(tooShort.status).toBe(400);

    const ok = await post('/reset-password', { token, newPassword: 'newpass1' });
    expect(ok.status).toBe(200);
    expect((await ok.json()).success).toBe(true);

    const user = await User.findById(userId)
      .select('+password +passwordResetTokenHash +passwordResetExpires')
      .lean();
    expect(await bcrypt.compare('newpass1', user!.password!)).toBe(true);
    expect(user?.passwordResetTokenHash).toBeUndefined();
    expect(user?.passwordChangedAt).toBeInstanceOf(Date);

    const reused = await post('/reset-password', { token, newPassword: 'another1' });
    expect(reused.status).toBe(400);
    expect((await reused.json()).code).toBe('INVALID_RESET_TOKEN');

    const meOld = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { cookie: `auth-token=${oldSession}` },
    });
    expect(meOld.status).toBe(401);
    const freshSession = generateToken(userId);
    const meNew = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { cookie: `auth-token=${freshSession}` },
    });
    expect((await meNew.json()).authenticated).toBe(true);

    const login = await post('/login', { email: 'jan@example.com', password: 'newpass1' });
    expect(login.status).toBe(200);
  });

  it('rejects an expired token', async () => {
    await post('/forgot-password', { email: 'jan@example.com' });
    const token = tokenFromLastEmail();
    await User.updateOne({ _id: userId }, { $set: { passwordResetExpires: new Date(Date.now() - 1000) } });
    const res = await post('/reset-password', { token, newPassword: 'newpass1' }, 'nl');
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('INVALID_RESET_TOKEN');
    expect(body.msg).toContain('ongeldig of verlopen');
    const user = await User.findById(userId).select('+password').lean();
    expect(await bcrypt.compare('oldpass1', user!.password!)).toBe(true);
  });

  it('rejects unknown or malformed tokens', async () => {
    for (const token of ['', 'abc', 'f'.repeat(64), { $ne: null }]) {
      const res = await post('/reset-password', { token, newPassword: 'newpass1' });
      expect(res.status).toBe(400);
    }
  });

  it('a newer request replaces the previous link, and repeat requests are throttled', async () => {
    await post('/forgot-password', { email: 'jan@example.com' });
    const first = tokenFromLastEmail();
    // Within the cooldown: same generic answer, no second email.
    const again = await post('/forgot-password', { email: 'jan@example.com' });
    expect(again.status).toBe(200);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);

    await User.updateOne(
      { _id: userId },
      { $set: { passwordResetRequestedAt: new Date(Date.now() - 2 * 60 * 1000) } },
    );
    await post('/forgot-password', { email: 'jan@example.com' });
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
    const second = tokenFromLastEmail();
    expect(second).not.toBe(first);
    expect((await post('/reset-password', { token: first, newPassword: 'newpass1' })).status).toBe(400);
    expect((await post('/reset-password', { token: second, newPassword: 'newpass1' })).status).toBe(200);
  });

  it('sends nothing for deleted or suspended accounts', async () => {
    await User.updateOne({ _id: userId }, { $set: { accountStatus: 'suspended' } });
    const res = await post('/forgot-password', { email: 'jan@example.com' });
    expect(res.status).toBe(200);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('rejects a malformed email with 400', async () => {
    const res = await post('/forgot-password', { email: 'not-an-email' });
    expect(res.status).toBe(400);
  });
});
