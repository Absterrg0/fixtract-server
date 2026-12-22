import { Router } from "express";
import rateLimit from "express-rate-limit";
import { forgotPassword, resetPassword } from "../../handlers/Auth/passwordReset";
import { LogIn, SignUp, LogOut, getMe } from "../../handlers/Auth";
import { acceptAdminInvite, getAdminInviteDetails } from "../../handlers/Auth/adminStaffInvite";
import { protect } from "../../middlewares/auth";
import { adminInviteLimiter, loginAccountLimiter, loginIpLimiter, signupLimiter } from "../../middlewares/authRateLimit";

const authRouter = Router();

// Per client IP (trust proxy is set in index.ts). The forgot handler also
// keeps a per-account cooldown, so one address cannot be mail-bombed.
const forgotPasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    msg: "Too many password reset requests. Please try again later.",
    code: "RATE_LIMITED",
  },
});

const resetPasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    msg: "Too many password reset attempts. Please try again later.",
    code: "RATE_LIMITED",
  },
});

authRouter.route('/signup').post(signupLimiter, SignUp);
authRouter.route('/login').post(loginIpLimiter, loginAccountLimiter, LogIn);
authRouter.route('/logout').post(LogOut);
authRouter.route('/me').get(protect,getMe);
authRouter.route('/forgot-password').post(forgotPasswordLimiter, forgotPassword);
authRouter.route('/reset-password').post(resetPasswordLimiter, resetPassword);
authRouter.route('/admin-invite').get(adminInviteLimiter, getAdminInviteDetails);
authRouter.route('/admin-invite/accept').post(adminInviteLimiter, acceptAdminInvite);

export default authRouter