import crypto from 'crypto';
import type { Request } from 'express';
import mongoose from 'mongoose';
import User from '../models/user';

export interface PageVisitor {
  viewerId?: mongoose.Types.ObjectId;
  visitorKey: string;
  dayKey: string;
}

/** Key of a signed-in visitor in the view collections. */
export const memberVisitorKey = (userId: unknown): string => `u:${String(userId)}`;

const hashVisitor = (ip: string, userAgent: string): string =>
  crypto.createHash('sha256').update(`${ip}|${userAgent}`).digest('hex').slice(0, 32);

/** Who is looking at a public page: the member, or an anonymous hash of address and browser. */
export const pageVisitorOf = (req: Request): PageVisitor => {
  const userId = (req as any).user?._id;
  const viewerId = userId ? new mongoose.Types.ObjectId(userId) : undefined;
  const userAgent = (req.headers['user-agent'] as string) || 'unknown';
  return {
    viewerId,
    visitorKey: viewerId ? memberVisitorKey(viewerId) : `ip:${hashVisitor(req.ip || 'unknown', userAgent)}`,
    dayKey: new Date().toISOString().slice(0, 10),
  };
};

const pickTrimmed = (...values: unknown[]): string | null => {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
};

/** City and country of a signed-in visitor, for the per-city and per-country figures. */
export const visitorPlace = async (
  viewerId?: mongoose.Types.ObjectId
): Promise<{ city: string | null; country: string | null }> => {
  if (!viewerId) return { city: null, country: null };
  const user: any = await User.findById(viewerId)
    .select('location.city location.country companyAddress.city companyAddress.country businessInfo.city businessInfo.country')
    .lean();
  return {
    city: pickTrimmed(user?.location?.city, user?.companyAddress?.city, user?.businessInfo?.city),
    country: pickTrimmed(user?.location?.country, user?.companyAddress?.country, user?.businessInfo?.country),
  };
};
