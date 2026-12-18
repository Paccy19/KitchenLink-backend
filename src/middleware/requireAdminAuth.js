const config = require('../config');
const ApiError = require('../utils/ApiError');
const { verifyToken } = require('../utils/jwt');
const { assertSessionActive, assertNotIdle } = require('../utils/sessions');
const { loadAdmin } = require('../services/sessionAccounts');

const requireAdminAuth = async (req, res, next) => {
  try {
    const header = req.headers.authorization || '';
    const [scheme, token] = header.split(' ');

    if (scheme !== 'Bearer' || !token) {
      throw ApiError.unauthorized('Missing bearer token. Log in to continue.');
    }

    let payload;
    try {
      payload = verifyToken(token);
    } catch (error) {
      if (error.name === 'TokenExpiredError') {
        throw ApiError.unauthorized(
          'Session expired. Please log in again.',
          'TOKEN_EXPIRED'
        );
      }
      throw ApiError.unauthorized('Invalid or malformed token.', 'INVALID_TOKEN');
    }

    if (payload.role !== config.admin.jwtRole) {
      throw ApiError.forbidden('Admin credentials are required.', 'ADMIN_ONLY');
    }

    // Missing, deactivated or still-invited admins are refused (sessionAccounts).
    const { admin } = await loadAdmin(payload);

    // Signed out (this device, or everywhere) or password changed since.
    await assertSessionActive(payload, admin);
    // Unused for too long (e.g. left open on a shared computer): signed out.
    await assertNotIdle(payload, config.admin.idleTimeoutMinutes);
    req.tokenPayload = payload;
    req.admin = admin;
    next();
  } catch (error) {
    next(error);
  }
};

module.exports = requireAdminAuth;
