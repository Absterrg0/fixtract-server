/**
 * Tutorial videos shown in the professional onboarding and project creation
 * wizards. The files live in the private S3 bucket under fixed keys and are
 * uploaded once with `npm run upload:tutorial-videos -- <dir>`; the public
 * `GET /api/tutorial-videos` endpoint presigns them.
 */
export const TUTORIAL_VIDEO_PREFIX = "tutorial-videos/";

export const TUTORIAL_VIDEOS = {
  onboardingIntro: {
    videoKey: "tutorial-videos/onboarding-intro.mp4",
    posterKey: "tutorial-videos/onboarding-intro.jpg",
  },
  projectStep1: {
    videoKey: "tutorial-videos/project-step-1-basic-info.mp4",
    posterKey: "tutorial-videos/project-step-1-basic-info.jpg",
  },
  projectStep2: {
    videoKey: "tutorial-videos/project-step-2-subprojects.mp4",
    posterKey: "tutorial-videos/project-step-2-subprojects.jpg",
  },
  projectStep3: {
    videoKey: "tutorial-videos/project-step-3-extra-options.mp4",
    posterKey: "tutorial-videos/project-step-3-extra-options.jpg",
  },
} as const;

export type TutorialVideoId = keyof typeof TUTORIAL_VIDEOS;

export const TUTORIAL_VIDEO_IDS = Object.keys(TUTORIAL_VIDEOS) as TutorialVideoId[];
