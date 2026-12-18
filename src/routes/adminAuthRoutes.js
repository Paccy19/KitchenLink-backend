const { Router } = require('express');
const rateLimit = require('../middleware/rateLimit');
const { sessionHandlers } = require('../utils/sessions');
const { mountSessionRoutes } = require('./sessionRoutes');
const sessionService = require('../services/sessionService');
const { Admin } = require('../models');
const requireAdminAuth = require('../middleware/requireAdminAuth');
const adminAuthController = require('../controllers/adminAuthController');
const asyncHandler = require('../utils/asyncHandler');
const teamService = require('../services/teamService');

const router = Router();

// Public sign-in: at most 20 requests a minute per IP (plus a per-account lockout).
const authLimit = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  code: 'AUTH_RATE_LIMITED',
  message: 'Too many sign-in attempts from this network. Please wait a minute and try again.',
});
router.post('/login', authLimit, adminAuthController.login);

// Team invitations (opened from the emailed link; no sign-in yet).
router.get(
  '/invitations/:token',
  authLimit,
  asyncHandler(async (req, res) => res.json(await teamService.getInvitation(req.params.token)))
);
// Joining: verify a phone with an SMS code first, then create the password.
router.post(
  '/invitations/:token/phone/send-code',
  authLimit,
  asyncHandler(async (req, res) => res.json(await teamService.sendInvitePhoneCode(req.params.token, req.body || {})))
);
router.post(
  '/invitations/:token/phone/verify',
  authLimit,
  asyncHandler(async (req, res) => res.json(await teamService.verifyInvitePhone(req.params.token, req.body || {}, req)))
);
router.post(
  '/invitations/:token/accept',
  authLimit,
  asyncHandler(async (req, res) => res.json(await teamService.acceptInvitation(req.params.token, req.body || {}, req)))
);
// Second sign-in step when SMS codes are on.
router.post('/verify-2fa', authLimit, adminAuthController.verifyTwoFactor);
router.get('/me', requireAdminAuth, adminAuthController.me);
// Sign out: this device, or every device (the token stops working at once).
const adminSessions = sessionHandlers(Admin, 'admin', { onSignedOut: (req, options) => sessionService.clearCookieAfterSignOut('admin', req, options) });
router.post('/logout', requireAdminAuth, adminSessions.logout);
router.post('/logout-all', requireAdminAuth, adminSessions.logoutAll);
// Admin devices keep the 12 h limit and the idle timeout when renewed.
mountSessionRoutes(router, {
  family: 'admin',
  requireAuth: requireAdminAuth,
  accountOf: (req) => ({ accountType: 'admin', accountId: req.admin._id }),
});
router.post('/change-password', requireAdminAuth, adminAuthController.changePassword);

// SMS codes: set up / turn off, and codes that confirm money actions.
router.post('/2fa/start', requireAdminAuth, adminAuthController.startTwoFactor);
router.post('/2fa/enable', requireAdminAuth, adminAuthController.enableTwoFactor);
router.post('/2fa/disable', requireAdminAuth, adminAuthController.disableTwoFactor);
router.post('/action-code', requireAdminAuth, adminAuthController.sendActionCode);

module.exports = router;
