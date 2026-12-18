const asyncHandler = require('../utils/asyncHandler');
const vendorConsentService = require('../services/vendorConsentService');

/** Changes that need the kitchen's consent (vendor type, nationwide events). */

// Administrators.
const propose = asyncHandler(async (req, res) => {
  res.status(201).json(await vendorConsentService.propose(req.admin, req.params.vendorId, req.body || {}, req));
});
const withdraw = asyncHandler(async (req, res) => {
  res.json(await vendorConsentService.withdraw(req.admin, req.params.requestId, req.body || {}, req));
});
const listForAdmin = asyncHandler(async (req, res) => {
  res.json(await vendorConsentService.listForAdmin(req.query));
});
const listForVendorAdmin = asyncHandler(async (req, res) => {
  res.json(await vendorConsentService.listForAdmin({ ...req.query, vendor_id: req.params.vendorId }));
});

// The kitchen (its account or a kitchen administrator): the vendor comes from the session only.
const listMine = asyncHandler(async (req, res) => {
  res.json(await vendorConsentService.listForVendor(req.vendor, req.query));
});
const accept = asyncHandler(async (req, res) => {
  res.json(await vendorConsentService.respond(req.vendor, req.staff || null, req.params.requestId, 'accept', req.body || {}));
});
const reject = asyncHandler(async (req, res) => {
  res.json(await vendorConsentService.respond(req.vendor, req.staff || null, req.params.requestId, 'reject', req.body || {}));
});
const withdrawNationwide = asyncHandler(async (req, res) => {
  res.json(await vendorConsentService.withdrawNationwide(req.vendor, req.staff || null, req.body || {}));
});

module.exports = { propose, withdraw, listForAdmin, listForVendorAdmin, listMine, accept, reject, withdrawNationwide };
