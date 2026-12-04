import { Router } from "express";
import { getTutorialVideos } from "../../handlers/Public/tutorialVideos";
import { createPublicRateLimiter } from "../Public";

// Public, unauthenticated: presigned tutorial video URLs for the wizards.
const tutorialVideosRouter = Router();

/** Per-IP budget. The response is cached server side, so this only caps abuse. */
export const TUTORIAL_VIDEOS_RATE_LIMIT = 300;
const tutorialVideosRateLimiter = createPublicRateLimiter(TUTORIAL_VIDEOS_RATE_LIMIT);

tutorialVideosRouter.route("/").get(tutorialVideosRateLimiter, getTutorialVideos);

export default tutorialVideosRouter;
