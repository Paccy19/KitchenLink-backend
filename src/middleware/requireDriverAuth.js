const config = require('../config');
const ApiError = require('../utils/ApiError');
const { verifyToken } = require('../utils/jwt');
const { assertSessionActive } = require('../utils/sessions');
const { loadDriver } = require('../services/sessionAccounts');

const requireDriverAuth = async (req, res, next) => {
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

    if (payload.role !== config.delivery.jwtRole) {
      throw ApiError.forbidden('Delivery worker credentials are required.', 'DRIVER_ONLY');
    }

    // Missing, suspended or rejected delivery workers are refused (sessionAccounts).
    const { driver } = await loadDriver(payload);

    // Signed out (this device, or everywhere) or password changed since.
    await assertSessionActive(payload, driver);
    req.tokenPayload = payload;
    req.driver = driver;
    next();
  } catch (error) {
    next(error);
  }
};

module.exports = requireDriverAuth;
