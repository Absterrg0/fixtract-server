/**
 * Profile pictures (FT4-4.2: "uploading the profile pic doesn't work").
 *
 * Profile pictures are stored in the PRIVATE upload bucket as the plain object
 * URL (`https://<bucket>.s3.<region>.amazonaws.com/profile-images/<userId>/…`).
 * A browser that loads that URL directly gets 403, which is the broken image
 * the client saw in the chat list and chat header. Nothing ever signed it.
 *
 * Like project media (utils/projectMedia.ts), every API response now signs
 * eligible profile pictures on the way out (middlewares/signProfileImages.ts),
 * while the database keeps the stable object URL. Signatures use a signing
 * date aligned to six-day windows with the seven-day SigV4 maximum expiry, so
 * one picture keeps one URL for six days (browser/next/image caches stay warm)
 * and a served URL stays valid for at least one more day.
 */
import { getPresignedUrl, isAllowedS3Url, parseS3KeyFromUrl } from "./s3Upload";

export const PROFILE_IMAGE_SIGNING_WINDOW_MS = 6 * 24 * 60 * 60 * 1000;
export const PROFILE_IMAGE_URL_TTL_SECONDS = 7 * 24 * 60 * 60;
/** Response fields that carry a user's profile picture URL. */
export const PROFILE_IMAGE_FIELDS = new Set(["profileImage"]);
const PROFILE_IMAGE_ROOT = "profile-images";

/** S3 key when `url` is an uploaded profile picture (stored or already signed), else null. */
export const profileImageKeyFor = (url: unknown): string | null => {
  if (typeof url !== "string" || !url.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  // Already-signed URLs are left alone: they were signed by this server.
  if (parsed.searchParams.has("X-Amz-Signature")) return null;
  const canonical = `${parsed.origin}${parsed.pathname}`;
  if (!isAllowedS3Url(canonical)) return null;
  const key = parseS3KeyFromUrl(canonical);
  if (!key) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(key);
  } catch {
    return null;
  }
  const segments = decoded.split("/");
  // profile-images/<userId>/<file>
  if (segments.length < 3 || segments[0] !== PROFILE_IMAGE_ROOT) return null;
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return null;
  return decoded;
};

const signingDateFor = (now: Date) =>
  new Date(Math.floor(now.getTime() / PROFILE_IMAGE_SIGNING_WINDOW_MS) * PROFILE_IMAGE_SIGNING_WINDOW_MS);

// key|window → signed URL. Bounded; a hit lets a response go out synchronously.
const signedCache = new Map<string, string>();
const SIGNED_CACHE_LIMIT = 5000;
const cacheKey = (key: string, now: Date) => `${signingDateFor(now).getTime()}|${key}`;

export const cachedSignedProfileImage = (url: unknown, now: Date = new Date()): string | null => {
  const key = profileImageKeyFor(url);
  return key ? signedCache.get(cacheKey(key, now)) ?? null : null;
};

/**
 * Display URL for a stored profile picture. Ineligible values (external
 * avatars, data URLs, other S3 prefixes, already-signed URLs) are returned
 * unchanged; a signing failure also falls back to the stored value.
 */
export const signProfileImageUrl = async (url: unknown, now: Date = new Date()): Promise<unknown> => {
  const key = profileImageKeyFor(url);
  if (!key) return url;
  const memo = cacheKey(key, now);
  const hit = signedCache.get(memo);
  if (hit) return hit;
  try {
    const signed = await getPresignedUrl(key, PROFILE_IMAGE_URL_TTL_SECONDS, { signingDate: signingDateFor(now) });
    if (signedCache.size >= SIGNED_CACHE_LIMIT) signedCache.delete(signedCache.keys().next().value as string);
    signedCache.set(memo, signed);
    return signed;
  } catch {
    return url;
  }
};

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/** Mongoose documents serialize through toJSON(); walk what will be sent. */
const serializable = (value: unknown): unknown => {
  if (value && typeof value === "object" && !Array.isArray(value) && !isPlainObject(value)) {
    const doc = value as { toJSON?: () => unknown; $__?: unknown };
    if (doc.$__ !== undefined && typeof doc.toJSON === "function") return doc.toJSON();
  }
  return value;
};

const MAX_DEPTH = 16;

/** Every eligible profile-picture URL in `body` (bounded walk). */
export const collectProfileImageUrls = (body: unknown): string[] => {
  const found: string[] = [];
  const visit = (value: unknown, depth: number) => {
    if (depth > MAX_DEPTH) return;
    const current = serializable(value);
    if (Array.isArray(current)) {
      for (const item of current) visit(item, depth + 1);
      return;
    }
    if (!isPlainObject(current)) return;
    for (const [field, child] of Object.entries(current)) {
      if (PROFILE_IMAGE_FIELDS.has(field) && typeof child === "string") {
        if (profileImageKeyFor(child)) found.push(child);
      } else if (child && typeof child === "object") {
        visit(child, depth + 1);
      }
    }
  };
  visit(body, 0);
  return found;
};

/**
 * Copy of `body` with every eligible `profileImage` replaced through
 * `signed` (url → display URL). Unchanged branches are shared, the input is
 * never mutated.
 */
export const replaceProfileImageUrls = (body: unknown, signed: Map<string, string>): unknown => {
  const visit = (value: unknown, depth: number): unknown => {
    if (depth > MAX_DEPTH) return value;
    const current = serializable(value);
    if (Array.isArray(current)) {
      let changed = current !== value;
      const next = current.map((item) => {
        const replaced = visit(item, depth + 1);
        if (replaced !== item) changed = true;
        return replaced;
      });
      return changed ? next : value;
    }
    if (!isPlainObject(current)) return value;
    let copy: Record<string, unknown> | null = current !== value ? { ...current } : null;
    for (const [field, child] of Object.entries(current)) {
      let replaced: unknown = child;
      if (PROFILE_IMAGE_FIELDS.has(field) && typeof child === "string") {
        replaced = signed.get(child) ?? child;
      } else if (child && typeof child === "object") {
        replaced = visit(child, depth + 1);
      }
      if (replaced !== child) {
        copy = copy ?? { ...current };
        copy[field] = replaced;
      }
    }
    return copy ?? value;
  };
  return visit(body, 0);
};

/** Async form used by the response middleware and by callers outside HTTP. */
export const withSignedProfileImages = async <T>(body: T, now: Date = new Date()): Promise<T> => {
  const urls = [...new Set(collectProfileImageUrls(body))];
  if (urls.length === 0) return body;
  const signed = new Map<string, string>();
  await Promise.all(urls.map(async (url) => {
    const display = await signProfileImageUrl(url, now);
    if (typeof display === "string" && display !== url) signed.set(url, display);
  }));
  return signed.size ? (replaceProfileImageUrls(body, signed) as T) : body;
};

export const __resetProfileImageSignCacheForTests = () => signedCache.clear();
