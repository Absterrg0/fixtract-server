import { NextFunction, Request, Response } from 'express';

const toOrigin = (value: string): string | null => {
  try {
    const { origin } = new URL(value.trim());
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
};

/**
 * Websites that may call this API as a signed-in user: FRONTEND_URL plus the
 * comma-separated ALLOWED_ORIGINS (extra domains, preview deployments).
 */
export const isTrustedOrigin = (origin: string): boolean => {
  const candidate = toOrigin(origin);
  if (!candidate) return false;
  const trusted = [process.env.FRONTEND_URL || '', ...(process.env.ALLOWED_ORIGINS || '').split(',')];
  if (trusted.some((value) => toOrigin(value) === candidate)) return true;
  if (process.env.NODE_ENV === 'production') return false;
  return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(candidate).hostname);
};

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * CORS hides responses from other sites, but a plain form post still reaches
 * the API with the visitor's cookie. Requests without an Origin header (Stripe,
 * cron, server rendering) are not browser cross-site posts and pass.
 */
export const rejectUntrustedCookieWrites = (req: Request, res: Response, next: NextFunction) => {
  const origin = req.headers.origin;
  if (SAFE_METHODS.has(req.method) || !origin || !req.cookies?.['auth-token'] || isTrustedOrigin(origin)) {
    return next();
  }
  return res.status(403).json({
    success: false,
    msg: 'You do not have permission to do that.',
    code: 'FORBIDDEN',
  });
};
