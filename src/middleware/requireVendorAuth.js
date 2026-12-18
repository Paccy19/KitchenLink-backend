const config = require('../config');
const ApiError = require('../utils/ApiError');
const { verifyToken } = require('../utils/jwt');
const { assertSessionActive } = require('../utils/sessions');
const { loadVendor } = require('../services/sessionAccounts');
const kitchenAccess = require('../services/kitchen/accessService');

const requireVendorAuth = async (req, res, next) => {
  // Already checked for this request (a permission gate in front of a router).
  if (req.vendor && req.kitchenAccess) return next();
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

    if (payload.role !== config.vendor.jwtRole) {
      throw ApiError.forbidden('Vendor credentials are required.', 'VENDOR_ONLY');
    }

    // Missing, suspended or rejected kitchens, and removed employees, are
    // refused (sessionAccounts).
    const { vendor, staff } = await loadVendor(payload);

    // A kitchen employee's session carries their staff id: their own account
    // decides whether the session still works and what they may do.
    if (staff) {
      await assertSessionActive(payload, staff);
      req.staff = staff;
      req.kitchenAccess = await kitchenAccess.forStaff(vendor, staff);
    } else {
      // Signed out (this device, or everywhere) or password changed since.
      await assertSessionActive(payload, vendor);
      req.kitchenAccess = kitchenAccess.forOwner(vendor);
    }
    req.tokenPayload = payload;
    req.vendor = vendor;
    next();
  } catch (error) {
    next(error);
  }
};

module.exports = requireVendorAuth;
