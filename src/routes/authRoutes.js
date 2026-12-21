const { Router } = require('express');
const rateLimit = require('../middleware/rateLimit');
const { sessionHandlers, revokeAllSessions } = require('../utils/sessions');
const { mountSessionRoutes } = require('./sessionRoutes');
const sessionService = require('../services/sessionService');
const { Customer } = require('../models');
const authController = require('../controllers/authController');
const requireAuth = require('../middleware/requireAuth');
const upload = require('../middleware/upload');
const asyncHandler = require('../utils/asyncHandler');

const router = Router();

// Public sign-in: at most 20 requests a minute per IP.
const authLimit = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  code: 'AUTH_RATE_LIMITED',
  message: 'Too many sign-in attempts from this network. Please wait a minute and try again.',
});
router.post('/auth/send-otp', authLimit, authController.sendOtp);
router.post('/auth/verify-otp', authLimit, authController.verifyOtp);
router.post('/auth/login/send-otp', authLimit, authController.sendUnifiedLoginOtp);
router.post('/auth/login/verify-otp', authLimit, authController.verifyUnifiedLoginOtp);
router.get('/auth/me', requireAuth, authController.me);
// Username (or phone) + password, My Neighbour sign-up, and the ways back in.
const customerLoginService = require('../services/customerLoginService');
const signupLimit = rateLimit({ windowMs: 60 * 60 * 1000, max: 10, code: 'SIGNUP_RATE_LIMITED', message: 'Too many new accounts from this network. Try again later.' });
router.post('/auth/neighbour/register', authLimit, signupLimit, asyncHandler(async (req, res) => res.status(201).json(await customerLoginService.registerNeighbour(req.body || {}))));
router.post('/auth/password-login', authLimit, asyncHandler(async (req, res) => res.json(await customerLoginService.passwordLogin(req.body || {}))));
router.post('/auth/password-reset/send-code', authLimit, asyncHandler(async (req, res) => res.json(await customerLoginService.sendResetCode(req.body || {}))));
router.post('/auth/password-reset', authLimit, asyncHandler(async (req, res) => res.json(await customerLoginService.resetPassword(req.body || {}))));
router.post('/auth/recover', authLimit, asyncHandler(async (req, res) => res.json(await customerLoginService.recover(req.body || {}))));
router.put('/auth/me/login', authLimit, requireAuth, asyncHandler(async (req, res) => res.json(await customerLoginService.updateLogin(req.customer, req.body || {}, req.tokenPayload))));
router.post('/auth/me/recovery-code', authLimit, requireAuth, asyncHandler(async (req, res) => res.json(await customerLoginService.regenerateRecovery(req.customer, req.body || {}))));
// Sign out: this device, or every device (the token stops working at once).
const customerSessions = sessionHandlers(Customer, 'customer', { onSignedOut: (req, options) => sessionService.clearCookieAfterSignOut('customer', req, options) });
router.post('/auth/logout', requireAuth, customerSessions.logout);
router.post('/auth/logout-all', requireAuth, customerSessions.logoutAll);
// Trusted devices: renew, sign out with the cookie, and "my devices".
mountSessionRoutes(router, {
  prefix: '/auth',
  family: 'customer',
  requireAuth,
  accountOf: (req) => ({ accountType: 'customer', accountId: req.customer._id }),
});
router.patch(
  '/auth/me/profile',
  requireAuth,
  upload.single('profile_image'),
  authController.updateProfile
);
router.put('/auth/me/location', requireAuth, authController.updateLocation);

// A new phone or email only counts once its code is verified (the current
// one stays until then). Same per-IP limit as sign-in.
const authService = require('../services/authService');
const customerErasureService = require('../services/customerErasureService');
router.post('/auth/me/phone/send-code', authLimit, requireAuth, asyncHandler(async (req, res) => res.json(await authService.startPhoneChange(req.customer, req.body || {}))));
// A new verified phone or email signs out the customer's other devices
// (they sign in again with a code); this device stays signed in.
const signOutOtherDevices = (req) =>
  revokeAllSessions(Customer, req.customer._id, { keepPayload: req.tokenPayload, reason: 'account_details_changed' });
router.post('/auth/me/phone/verify', authLimit, requireAuth, asyncHandler(async (req, res) => {
  const result = await authService.confirmPhoneChange(req.customer, req.body || {});
  await signOutOtherDevices(req);
  res.json(result);
}));
router.post('/auth/me/email/send-code', authLimit, requireAuth, asyncHandler(async (req, res) => res.json(await authService.startEmailVerification(req.customer, req.body || {}))));
router.post('/auth/me/email/verify', authLimit, requireAuth, asyncHandler(async (req, res) => {
  const result = await authService.confirmEmailVerification(req.customer, req.body || {});
  await signOutOtherDevices(req);
  res.json(result);
}));
// "Delete my account": the signed-in customer erases their own account (body.confirm = "DELETE").
router.post('/auth/me/delete', authLimit, requireAuth, asyncHandler(async (req, res) => res.json(await customerErasureService.deleteOwn(req.customer, req.body || {}, req))));

module.exports = router;
