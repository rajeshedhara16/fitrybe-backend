const { Router } = require('express');
const rateLimit = require('express-rate-limit');
const authController = require('../controllers/authController');
const { requireAuth } = require('../middleware/auth');
const { validateBody } = require('../utils/validate');
const {
  registerSchema,
  loginSchema,
  refreshSchema,
  changePasswordSchema,
  socialAuthSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
} = require('../validators/authValidators');

const router = Router();

// The app reads every error as JSON with an `error` sentence; the limiter's
// default reply is plain text, which reached people as a parser error.
const tooMany = (what) => ({
  error: `Too many ${what}. Wait a few minutes and try again.`,
});

// Tighter limit on auth endpoints to slow down credential-stuffing / brute
// force. Only failures count: guessing passwords is what this stops, and a
// household signing in correctly on a few phones behind one IP is not that.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: tooMany('sign-in attempts'),
});

// Refreshing is automatic: the app does it whenever an access token expires
// and the live socket reconnects. Sharing the sign-in allowance let a busy app
// lock its own athlete out of signing in.
const refreshLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: tooMany('requests'),
});

// Tighter still than the rest of auth. Each request sends a real email to a
// real inbox, so this endpoint is both a spam vector aimed at other people and
// a way to probe which addresses have accounts.
const resetLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: tooMany('reset requests'),
});

router.post('/register', authLimiter, validateBody(registerSchema), authController.register);
router.post('/login', authLimiter, validateBody(loginSchema), authController.login);
router.post('/social', authLimiter, validateBody(socialAuthSchema), authController.social);
router.post('/forgot-password', resetLimiter, validateBody(forgotPasswordSchema), authController.forgotPassword);
router.post('/reset-password', resetLimiter, validateBody(resetPasswordSchema), authController.resetPassword);
router.post('/refresh', refreshLimiter, validateBody(refreshSchema), authController.refresh);
router.get('/me', requireAuth, authController.me);
router.post('/change-password', requireAuth, validateBody(changePasswordSchema), authController.changePassword);
router.post('/logout', requireAuth, authController.logout);

module.exports = router;
