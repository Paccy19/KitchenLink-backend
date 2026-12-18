const rateLimit = require('../middleware/rateLimit');
const asyncHandler = require('../utils/asyncHandler');
const sessionService = require('../services/sessionService');

// Renewing is called on every page load of the website (one per signed-in
// role), so it gets more room than the sign-in endpoints.
const sessionLimit = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  code: 'AUTH_RATE_LIMITED',
  message: 'Too many sign-in attempts from this network. Please wait a minute and try again.',
});

/**
 * Trusted-device endpoints of one role, under `prefix` on `router`:
 *   POST {prefix}/session/refresh      renew with the HttpOnly cookie (website)
 *   POST {prefix}/session/logout       sign this device out with the cookie alone
 *   POST {prefix}/session/upgrade      move an older stored token to the cookie
 *   GET  {prefix}/sessions             my signed-in devices
 *   DELETE {prefix}/sessions/:id       sign one of my devices out
 *   POST {prefix}/sessions/revoke-others  sign out every device but this one
 *
 * `accountOf(req)` says whose devices these are, from what the auth
 * middleware loaded: `{ accountType, accountId }`. Nobody can see or end
 * another account's devices.
 */
function mountSessionRoutes(router, { prefix = '', family, requireAuth, accountOf }) {
  const currentSid = (req) => req.tokenPayload?.sid || null;

  router.post(`${prefix}/session/refresh`, sessionLimit, asyncHandler(async (req, res) => {
    res.json(await sessionService.refresh(family, req));
  }));
  router.post(`${prefix}/session/logout`, sessionLimit, asyncHandler(async (req, res) => {
    res.json(await sessionService.signOutWithCookie(family, req));
  }));
  router.post(`${prefix}/session/upgrade`, sessionLimit, requireAuth, asyncHandler(async (req, res) => {
    res.json(await sessionService.upgrade(family, req, accountOf(req)));
  }));
  router.get(`${prefix}/sessions`, requireAuth, asyncHandler(async (req, res) => {
    const { accountType, accountId } = accountOf(req);
    res.json(await sessionService.list(accountType, accountId, currentSid(req)));
  }));
  router.delete(`${prefix}/sessions/:id`, requireAuth, asyncHandler(async (req, res) => {
    const { accountType, accountId } = accountOf(req);
    res.json(await sessionService.revokeOne(accountType, accountId, req.params.id, currentSid(req)));
  }));
  router.post(`${prefix}/sessions/revoke-others`, requireAuth, asyncHandler(async (req, res) => {
    const { accountType, accountId } = accountOf(req);
    res.json(await sessionService.revokeOthers(accountType, accountId, currentSid(req)));
  }));
}

module.exports = { mountSessionRoutes };
