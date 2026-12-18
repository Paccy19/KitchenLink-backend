const ApiError = require('../utils/ApiError');
const customerRepository = require('../repositories/customerRepository');
const vendorRepository = require('../repositories/vendorRepository');
const driverRepository = require('../repositories/driverRepository');
const adminRepository = require('../repositories/adminRepository');
const { assertVendorNotBlocked } = require('../utils/vendorAccess');
const kitchenAccess = require('./kitchen/accessService');

/**
 * The account a session belongs to, with the checks every request makes
 * (deleted, deactivated, suspended, still invited ...). Used by the
 * requireXAuth middlewares for each request and by sessionService when a
 * device renews its session, so both refuse exactly the same accounts.
 *
 * Each returns `{ account }` (the record the session is bound to: the
 * employee for a kitchen employee's session) plus role-specific extras.
 */

async function loadCustomer(claims) {
  const customer = await customerRepository.findById(claims.sub);
  // A deleted (erased) account signs out everywhere, like one that no longer exists.
  if (!customer || customer.erased_at) {
    throw ApiError.unauthorized('Account no longer exists.', 'INVALID_TOKEN');
  }
  if (customer.is_active === false) {
    throw ApiError.forbidden('This account has been deactivated. Contact support.', 'ACCOUNT_DISABLED');
  }
  return { account: customer, customer };
}

async function loadVendor(claims) {
  const vendor = await vendorRepository.findById(claims.sub);
  if (!vendor) {
    throw ApiError.unauthorized('Vendor account no longer exists.', 'INVALID_TOKEN');
  }
  // Vendors suspended or rejected while signed in lose access immediately.
  assertVendorNotBlocked(vendor);
  // A kitchen employee's session carries their staff id: their own account
  // decides whether the session still works.
  if (claims.staff_id) {
    const staff = await kitchenAccess.loadStaffForSession(vendor, claims.staff_id);
    return { account: staff, vendor, staff };
  }
  return { account: vendor, vendor, staff: null };
}

async function loadDriver(claims) {
  const driver = await driverRepository.findById(claims.sub);
  if (!driver) {
    throw ApiError.unauthorized('Delivery worker account no longer exists.', 'INVALID_TOKEN');
  }
  // Suspended or rejected while signed in: no more access (like vendors).
  if (['suspended', 'rejected'].includes(driver.verification_status)) {
    throw ApiError.forbidden(
      `This delivery worker account was ${driver.verification_status}. Contact support.`,
      driver.verification_status === 'suspended' ? 'DRIVER_SUSPENDED' : 'DRIVER_REJECTED'
    );
  }
  return { account: driver, driver };
}

async function loadAdmin(claims) {
  const admin = await adminRepository.findById(claims.sub);
  if (!admin) {
    throw ApiError.unauthorized('Admin account no longer exists.', 'INVALID_TOKEN');
  }
  if (admin.is_active === false) {
    throw ApiError.forbidden('This admin account has been deactivated.', 'ADMIN_DISABLED');
  }
  if (admin.status === 'invited') {
    throw ApiError.forbidden('Accept your invitation first.', 'INVITATION_PENDING');
  }
  return { account: admin, admin };
}

/** By session family: the cookie and routes each role uses. */
const LOADERS = { customer: loadCustomer, vendor: loadVendor, driver: loadDriver, admin: loadAdmin };

module.exports = { loadCustomer, loadVendor, loadDriver, loadAdmin, LOADERS };
