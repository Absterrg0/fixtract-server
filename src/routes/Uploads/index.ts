import { Router } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { createDirectUploadUrls } from '../../handlers/Uploads';
import { protect } from '../../middlewares/auth';

const router = Router();

const directUploadLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.user?._id ? `user:${String(req.user._id)}` : ipKeyGenerator(req.ip || 'unknown')),
  message: { success: false, msg: 'Too many uploads. Please wait a minute and try again.', code: 'RATE_LIMITED' },
});

router.post('/direct', protect, directUploadLimiter, createDirectUploadUrls);

export default router;
