const config = require('../config');
const ApiError = require('../utils/ApiError');
const { verifyToken } = require('../utils/jwt');
const requireAuth = require('./requireAuth');
const requireVendorAuth = require('./requireVendorAuth');
const requireDriverAuth = require('./requireDriverAuth');

const requireIdentityAuth = (req, res, next) => {
  const [scheme, token] = String(req.headers.authorization || '').split(' ');
  if (scheme !== 'Bearer' || !token) {
    return next(ApiError.unauthorized('Missing bearer token. Log in to continue.'));
  }

  let payload;
  try {
    payload = verifyToken(token);
  } catch (error) {
    const message = error.name === 'TokenExpiredError'
      ? 'Session expired. Please log in again.'
      : 'Invalid or malformed token.';
    return next(ApiError.unauthorized(message, error.name === 'TokenExpiredError' ? 'TOKEN_EXPIRED' : 'INVALID_TOKEN'));
  }

  let type;
  let middleware;
  if (payload.role === config.vendor.jwtRole) {
    type = 'vendor';
    middleware = requireVendorAuth;
  } else if (payload.role === config.delivery.jwtRole) {
    type = 'driver';
    middleware = requireDriverAuth;
  } else if (!payload.role) {
    type = 'customer';
    middleware = requireAuth;
  } else {
    return next(ApiError.forbidden('This account cannot switch workspaces.', 'WORKSPACE_SWITCH_UNAVAILABLE'));
  }

  return middleware(req, res, (error) => {
    if (error) return next(error);
    req.identityActor = {
      type,
      account: type === 'customer' ? req.customer : type === 'vendor' ? req.vendor : req.driver,
      staff: type === 'vendor' ? req.staff || null : null,
    };
    return next();
  });
};

module.exports = requireIdentityAuth;
