/**
 * Round 4 staging B1 (client 4.2, "profile pic shows as the default letter").
 *
 * The frontend's session user comes from POST /auth/login, POST /auth/signup
 * and GET /auth/me (AuthContext), not from /user/me. Round 4 only added the
 * picture to /user/me, so profile settings and the header avatar kept
 * rendering the letter after every upload. Every session-user response must
 * carry the picture, signed (the bucket is private).
 *
 * Disposable-DB tests: run only with a test-named FIXERA_TEST_MONGODB_URI.
 */
import mongoose, { Types } from 'mongoose';
import express from 'express';
import cookieParser from 'cookie-parser';
import bcrypt from 'bcrypt';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = testUri && /test/i.test(testUri) ? describe : describe.skip;

vi.hoisted(() => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'round4-session-avatar-secret';
});

const BUCKET = 'https://fixera-uploads.s3.us-east-1.amazonaws.com';
const pictureFor = (id: string) => `${BUCKET}/profile-images/${id}/1730000000000-aabbccddeeff0011.png`;

vi.mock('../../utils/emailService', () => ({
  generateOTP: vi.fn(() => '123456'),
  sendOTPEmail: vi.fn().mockResolvedValue(true),
  sendWelcomeEmail: vi.fn().mockResolvedValue(true),
  sendIdExpiredEmail: vi.fn().mockResolvedValue(true),
  sendProfessionalWelcomeEmail: vi.fn().mockResolvedValue(true),
}));
vi.mock('../../utils/s3Upload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/s3Upload')>();
  return {
    ...actual,
    validateImageFileBuffer: vi.fn().mockResolvedValue({ valid: true, detectedMime: 'image/png' }),
    uploadToS3: vi.fn(async (_file: unknown, key: string) => ({ key, url: `${BUCKET}/${key}` })),
    deleteFromS3: vi.fn().mockResolvedValue(undefined),
  };
});

import User from '../../models/user';
import { LogIn, getMe } from '../../handlers/Auth';
import { uploadProfileImage } from '../../handlers/User/profileManagement';
import { signProfileImages } from '../../middlewares/signProfileImages';

const isSigned = (value: unknown) =>
  typeof value === 'string' && new URL(value).searchParams.has('X-Amz-Signature');

describeDb('round 4 B1: the session user carries the profile picture', () => {
  const customerId = new Types.ObjectId();
  const PASSWORD = 'Secret-pass-123';
  let server: Server;
  let base: string;

  beforeAll(async () => {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    await mongoose.connect(testUri!, { dbName: `r4_avatar_${process.pid}_${Date.now().toString(36)}` });
    await User.collection.insertOne({
      _id: customerId,
      name: 'Farouk Customer',
      email: 'farouk-avatar@example.com',
      phone: '+32470000001',
      password: await bcrypt.hash(PASSWORD, 4),
      role: 'customer',
      isEmailVerified: true,
      profileImage: pictureFor(String(customerId)),
      createdAt: new Date(),
      updatedAt: new Date(),
    } as any);

    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use('/api', signProfileImages);
    app.post('/api/auth/login', LogIn);
    app.get('/api/auth/me', getMe);
    app.post(
      '/api/user/profile-image',
      (req, _res, next) => {
        (req as any).user = { id: String(customerId) };
        (req as any).file = { originalname: 'me.png', mimetype: 'image/png', buffer: Buffer.from('png'), size: 3 };
        next();
      },
      uploadProfileImage,
    );
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await mongoose.connection.getClient().db(mongoose.connection.name).dropDatabase();
    await mongoose.disconnect();
  });

  const login = async () => {
    const response = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'farouk-avatar@example.com', password: PASSWORD }),
    });
    const cookie = (response.headers.get('set-cookie') || '').split(';')[0];
    return { body: await response.json(), cookie };
  };

  it('login returns the signed profile picture', async () => {
    const { body } = await login();
    expect(body.success).toBe(true);
    expect(body.user.profileImage?.startsWith(`${pictureFor(String(customerId))}?`)).toBe(true);
    expect(isSigned(body.user.profileImage)).toBe(true);
  });

  it('/auth/me (what AuthContext hydrates from) returns the signed profile picture', async () => {
    const { cookie } = await login();
    const me = await (await fetch(`${base}/api/auth/me`, { headers: { cookie } })).json();
    expect(me.authenticated).toBe(true);
    expect(isSigned(me.user.profileImage)).toBe(true);
  });

  it('after an upload, the upload response and the next /auth/me carry the new picture', async () => {
    const { cookie } = await login();
    const upload = await (await fetch(`${base}/api/user/profile-image`, { method: 'POST' })).json();
    expect(upload.success).toBe(true);
    expect(isSigned(upload.data.profileImage)).toBe(true);
    const stored = (await User.findById(customerId).lean())!.profileImage!;
    expect(stored).not.toBe(pictureFor(String(customerId)));
    expect(upload.data.profileImage.startsWith(`${stored}?`)).toBe(true);

    const me = await (await fetch(`${base}/api/auth/me`, { headers: { cookie } })).json();
    expect(me.user.profileImage.startsWith(`${stored}?`)).toBe(true);
  });

  it('a user without a picture gets profileImage null (the letter fallback)', async () => {
    await User.updateOne({ _id: customerId }, { $unset: { profileImage: 1 } });
    const { body } = await login();
    expect(body.user.profileImage).toBeNull();
  });
});
