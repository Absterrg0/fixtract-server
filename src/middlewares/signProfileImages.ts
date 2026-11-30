import type { NextFunction, Request, Response } from "express";
import {
  cachedSignedProfileImage,
  collectProfileImageUrls,
  replaceProfileImageUrls,
  withSignedProfileImages,
} from "../utils/profileImage";

/**
 * Signs every uploaded profile picture in a JSON response (FT4-4.2): the
 * bucket is private, so the stored object URL is a 403 in the browser. One
 * mechanism for every endpoint — /me, chat, search, reviews, favorites,
 * bookings, admin — including ones added later.
 *
 * Bodies without a profile picture (almost all) are sent synchronously and
 * untouched; when every picture is already in the signing cache the body is
 * also sent synchronously. Only a cache miss defers the send until signing
 * finishes; a failure sends the original body.
 */
export function signProfileImages(_req: Request, res: Response, next: NextFunction) {
  const originalJson = res.json.bind(res);
  res.json = ((body?: unknown) => {
    let urls: string[];
    try {
      urls = collectProfileImageUrls(body);
    } catch {
      return originalJson(body);
    }
    if (urls.length === 0) return originalJson(body);

    const now = new Date();
    const cached = new Map<string, string>();
    for (const url of urls) {
      const hit = cachedSignedProfileImage(url, now);
      if (hit) cached.set(url, hit);
    }
    if (cached.size === new Set(urls).size) {
      return originalJson(replaceProfileImageUrls(body, cached));
    }

    withSignedProfileImages(body, now)
      .then((signed) => {
        if (!res.headersSent) originalJson(signed);
      })
      .catch(() => {
        if (!res.headersSent) originalJson(body);
      });
    return res;
  }) as Response["json"];
  next();
}
