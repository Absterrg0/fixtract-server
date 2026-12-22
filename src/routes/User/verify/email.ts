import { Router } from "express";

import { sendEmailOTP,verifyEmailOTP,resendEmailOTP } from "../../../handlers/User/verify/email/index";
import { otpCheckLimiter, otpSendLimiter } from "../../../middlewares/authRateLimit";
const router = Router();

// Send OTP to user's email
router.post("/send-otp", otpSendLimiter, sendEmailOTP);

// Verify email OTP
router.post("/verify-otp", otpCheckLimiter, verifyEmailOTP);

// Resend OTP
router.post("/resend-otp", otpSendLimiter, resendEmailOTP);

export default router;
