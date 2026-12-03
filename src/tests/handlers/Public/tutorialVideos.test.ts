import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

const { s3ObjectExists, getPresignedUrl, isS3Configured } = vi.hoisted(() => ({
  s3ObjectExists: vi.fn(),
  getPresignedUrl: vi.fn(),
  isS3Configured: vi.fn(),
}));

vi.mock('../../../utils/s3Upload', () => ({ s3ObjectExists, getPresignedUrl, isS3Configured }));

import {
  getTutorialVideos,
  resetTutorialVideosCacheForTests,
  TUTORIAL_VIDEO_CACHE_TTL_MS,
  TUTORIAL_VIDEO_URL_TTL_SECONDS,
} from '../../../handlers/Public/tutorialVideos';
import { TUTORIAL_VIDEOS } from '../../../constants/tutorialVideos';

function mockRes() {
  const res = {
    statusCode: 200,
    body: undefined as any,
    headers: {} as Record<string, string>,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    set(name: string, value: string) {
      this.headers[name] = value;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res as Response & { statusCode: number; body: any; headers: Record<string, string> };
}

const call = async () => {
  const res = mockRes();
  await getTutorialVideos({} as Request, res);
  return res;
};

const ALL_NULL = { onboardingIntro: null, projectStep1: null, projectStep2: null, projectStep3: null };

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  resetTutorialVideosCacheForTests();
  isS3Configured.mockReturnValue(true);
  s3ObjectExists.mockResolvedValue(true);
  getPresignedUrl.mockImplementation(async (key: string) => `https://signed.example/${key}`);
});

describe('GET /api/tutorial-videos', () => {
  it('returns presigned video and poster URLs for every uploaded video', async () => {
    const res = await call();

    expect(res.statusCode).toBe(200);
    expect(res.body.videos.onboardingIntro).toEqual({
      videoUrl: 'https://signed.example/tutorial-videos/onboarding-intro.mp4',
      posterUrl: 'https://signed.example/tutorial-videos/onboarding-intro.jpg',
    });
    expect(Object.keys(res.body.videos).sort()).toEqual(Object.keys(TUTORIAL_VIDEOS).sort());
    for (const value of Object.values(res.body.videos)) expect(value).not.toBeNull();
    expect(getPresignedUrl).toHaveBeenCalledWith(
      'tutorial-videos/project-step-2-subprojects.mp4',
      TUTORIAL_VIDEO_URL_TTL_SECONDS,
    );
    expect(TUTORIAL_VIDEO_URL_TTL_SECONDS * 1000).toBeGreaterThan(TUTORIAL_VIDEO_CACHE_TTL_MS);
  });

  it('returns null for a missing video and a null poster for a missing jpg', async () => {
    s3ObjectExists.mockImplementation(async (key: string) =>
      key !== 'tutorial-videos/project-step-3-extra-options.mp4'
      && key !== 'tutorial-videos/project-step-1-basic-info.jpg');

    const res = await call();

    expect(res.body.videos.projectStep3).toBeNull();
    expect(res.body.videos.projectStep1).toEqual({
      videoUrl: 'https://signed.example/tutorial-videos/project-step-1-basic-info.mp4',
      posterUrl: null,
    });
    expect(getPresignedUrl).not.toHaveBeenCalledWith(
      'tutorial-videos/project-step-3-extra-options.mp4',
      expect.anything(),
    );
  });

  it('returns all nulls with 200 when S3 fails', async () => {
    s3ObjectExists.mockRejectedValue(Object.assign(new Error('AccessDenied'), { name: 'AccessDenied' }));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await call();

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ videos: ALL_NULL });
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('returns all nulls with 200 when S3 is not configured', async () => {
    isS3Configured.mockReturnValue(false);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await call();

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ videos: ALL_NULL });
    expect(s3ObjectExists).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('serves the cached response until the cache expires', async () => {
    vi.useFakeTimers();
    const first = await call();
    const headCalls = s3ObjectExists.mock.calls.length;

    const second = await call();
    expect(second.body).toBe(first.body);
    expect(s3ObjectExists.mock.calls.length).toBe(headCalls);

    vi.advanceTimersByTime(TUTORIAL_VIDEO_CACHE_TTL_MS + 1);
    await call();
    expect(s3ObjectExists.mock.calls.length).toBe(headCalls * 2);
    vi.useRealTimers();
  });

  it('shares one S3 lookup between concurrent requests', async () => {
    await Promise.all([call(), call(), call()]);
    expect(s3ObjectExists).toHaveBeenCalledTimes(Object.keys(TUTORIAL_VIDEOS).length * 2);
  });
});
