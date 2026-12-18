const ApiError = require('../utils/ApiError');
const { verifyToken } = require('../utils/jwt');
const { assertSessionActive } = require('../utils/sessions');
const { loadCustomer } = require('../services/sessionAccounts');

const requireAuth = async (req, res, next) => {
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
        throw ApiError.unauthorized('Session expired. Please log in again.', 'TOKEN_EXPIRED');
      }
      throw ApiError.unauthorized('Invalid or malformed token.', 'INVALID_TOKEN');
    }

    // Deleted, erased or deactivated accounts are refused (sessionAccounts).
    const { customer } = await loadCustomer(payload);

    // Signed out (this device, or everywhere) or password changed since.
    await assertSessionActive(payload, customer);
    req.tokenPayload = payload;
    req.customer = customer;
    next();
  } catch (error) {
    next(error);
  }
};

module.exports = requireAuth;
