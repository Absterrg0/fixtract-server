import { createHash } from 'node:crypto';
import { Request } from 'express';
import rateLimit, { ClientRateLimitInfo, ipKeyGenerator, Options, Store } from 'express-rate-limit';
import connectDB from '../config/db';
import RateLimitCounter from '../models/rateLimitCounter';

/**
 * Counts attempts in MongoDB. The default in-memory store counts per server
 * instance, so on Vercel an attacker spread over instances would never hit it.
 * Keys are hashed: no email or IP address is stored.
 */
export class MongoRateLimitStore implements Store {
  localKeys = false;
  private windowMs = 0;

  constructor(private readonly name: string) {}

  init(options: Options): void {
    this.windowMs = options.windowMs;
  }

  private id(key: string): string {
    return `${this.name}:${createHash('sha256').update(key).digest('hex')}`;
  }

  async increment(key: string): Promise<ClientRateLimitInfo> {
    await connectDB();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + this.windowMs);
    // The TTL monitor runs once a minute, so an expired counter restarts here.
    const active = { $gt: ['$expiresAt', now] };
    const update = [
      {
        $set: {
          hits: { $cond: [active, { $add: ['$hits', 1] }, 1] },
          expiresAt: { $cond: [active, '$expiresAt', expiresAt] },
        },
      },
    ];
    const run = () =>
      RateLimitCounter.findOneAndUpdate({ _id: this.id(key) }, update, {
        upsert: true,
        returnDocument: 'after',
      }).lean();
    // Two first attempts at once can both try to insert; the second then updates.
    const counter = await run().catch((error: { code?: number }) => {
      if (error?.code === 11000) return run();
      throw error;
    });
    return { totalHits: counter!.hits, resetTime: counter!.expiresAt };
  }

  async decrement(key: string): Promise<void> {
    await RateLimitCounter.updateOne({ _id: this.id(key), hits: { $gt: 0 } }, { $inc: { hits: -1 } });
  }

  async resetKey(key: string): Promise<void> {
    await RateLimitCounter.deleteOne({ _id: this.id(key) });
  }
}

const WINDOW_MS = 15 * 60 * 1000;

const ipKey = (req: Request): string => ipKeyGenerator(req.ip || req.socket?.remoteAddress || 'unknown');

const limiter = (name: string, limit: number, keyGenerator: (req: Request) => string) =>
  rateLimit({
    windowMs: WINDOW_MS,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator,
    store: new MongoRateLimitStore(name),
    // A counter failure must not lock everyone out of signing in.
    passOnStoreError: true,
    message: {
      success: false,
      msg: 'Too many requests. Please wait a few minutes and try again.',
      code: 'RATE_LIMITED',
    },
  });

/** Guessing one account's password. Per address too, so nobody can lock out another user. */
export const loginAccountLimiter = limiter('login-account', 10, (req) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.toLowerCase().trim() : '';
  return `${ipKey(req)}|${email}`;
});
/** Trying many accounts from one address. Roomy enough for a shared office. */
export const loginIpLimiter = limiter('login-ip', 100, ipKey);
export const signupLimiter = limiter('signup', 20, ipKey);
export const adminInviteLimiter = limiter('admin-invite', 30, ipKey);

const userKey = (req: Request): string => (req.user?._id ? `user:${String(req.user._id)}` : ipKey(req));
/** Each send costs an email or SMS. */
export const otpSendLimiter = limiter('otp-send', 10, userKey);
/** Guessing a verification code. */
export const otpCheckLimiter = limiter('otp-check', 15, userKey);
