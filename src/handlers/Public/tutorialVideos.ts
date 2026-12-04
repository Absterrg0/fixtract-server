import { Request, Response } from "express";
import {
  TUTORIAL_VIDEOS,
  TUTORIAL_VIDEO_IDS,
  type TutorialVideoId,
} from "../../constants/tutorialVideos";
import { getPresignedUrl, isS3Configured, s3ObjectExists } from "../../utils/s3Upload";
import { safeErrorSummary } from "../../utils/safeErrorLog";

export type TutorialVideoUrls = { videoUrl: string; posterUrl: string | null };
export type TutorialVideosResponse = {
  videos: Record<TutorialVideoId, TutorialVideoUrls | null>;
};

/** Presigned GET URLs stay valid long after the cached response expires. */
export const TUTORIAL_VIDEO_URL_TTL_SECONDS = 24 * 60 * 60;
/** Whole-response cache. Must stay well below the presign TTL. */
export const TUTORIAL_VIDEO_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
/** Short cache after an S3 failure so a hiccup is retried soon without hammering S3. */
export const TUTORIAL_VIDEO_ERROR_CACHE_TTL_MS = 5 * 60 * 1000;

let cached: { body: TutorialVideosResponse; expiresAt: number } | null = null;
let inFlight: Promise<{ body: TutorialVideosResponse; ttlMs: number }> | null = null;

const allNull = (): TutorialVideosResponse => ({
  videos: Object.fromEntries(TUTORIAL_VIDEO_IDS.map((id) => [id, null])) as TutorialVideosResponse["videos"],
});

const resolveVideo = async (id: TutorialVideoId): Promise<TutorialVideoUrls | null> => {
  const { videoKey, posterKey } = TUTORIAL_VIDEOS[id];
  const [videoExists, posterExists] = await Promise.all([
    s3ObjectExists(videoKey),
    s3ObjectExists(posterKey),
  ]);
  if (!videoExists) return null;
  const [videoUrl, posterUrl] = await Promise.all([
    getPresignedUrl(videoKey, TUTORIAL_VIDEO_URL_TTL_SECONDS),
    posterExists ? getPresignedUrl(posterKey, TUTORIAL_VIDEO_URL_TTL_SECONDS) : Promise.resolve(null),
  ]);
  return { videoUrl, posterUrl };
};

const buildResponse = async (): Promise<{ body: TutorialVideosResponse; ttlMs: number }> => {
  if (!isS3Configured()) {
    console.error("[TUTORIAL_VIDEOS] S3 is not configured; serving no tutorial videos");
    return { body: allNull(), ttlMs: TUTORIAL_VIDEO_ERROR_CACHE_TTL_MS };
  }
  try {
    const entries = await Promise.all(
      TUTORIAL_VIDEO_IDS.map(async (id) => [id, await resolveVideo(id)] as const),
    );
    return {
      body: { videos: Object.fromEntries(entries) as TutorialVideosResponse["videos"] },
      ttlMs: TUTORIAL_VIDEO_CACHE_TTL_MS,
    };
  } catch (error) {
    console.error("[TUTORIAL_VIDEOS] Could not resolve tutorial videos", safeErrorSummary(error));
    return { body: allNull(), ttlMs: TUTORIAL_VIDEO_ERROR_CACHE_TTL_MS };
  }
};

/**
 * Public tutorial video URLs for the onboarding and project wizards.
 * A video that is not uploaded yet is `null`, so the frontend hides its card.
 * Never fails: S3 problems degrade to all nulls with 200.
 */
export const getTutorialVideos = async (_req: Request, res: Response) => {
  const now = Date.now();
  let body: TutorialVideosResponse;
  if (cached && cached.expiresAt > now) {
    body = cached.body;
  } else {
    if (!inFlight) {
      inFlight = buildResponse().finally(() => {
        inFlight = null;
      });
    }
    const result = await inFlight;
    cached = { body: result.body, expiresAt: Date.now() + result.ttlMs };
    body = result.body;
  }
  res.set("Cache-Control", "private, max-age=300");
  return res.status(200).json(body);
};

export const resetTutorialVideosCacheForTests = () => {
  cached = null;
  inFlight = null;
};
