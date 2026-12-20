const { Router } = require('express');
const requireAuth = require('../middleware/requireAuth');
const requireVendorAuth = require('../middleware/requireVendorAuth');
const requireKitchenPermission = require('../middleware/requireKitchenPermission');
const asyncHandler = require('../utils/asyncHandler');
const hostService = require('../services/hostService');
const rateLimit = require('../middleware/rateLimit');

// New referral codes: at most 30 an hour per network.
const codeLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 30,
  code: 'REFERRAL_RATE_LIMITED',
  message: 'Too many new codes. Use one of your current codes, or try again later.',
});

const router = Router();

router.post('/host/apply', requireAuth, asyncHandler(async (req, res) => {
  res.status(201).json(await hostService.apply(req.customer, req.body));
}));
router.get('/host/me', requireAuth, asyncHandler(async (req, res) => {
  res.json(await hostService.me(req.customer));
}));
// Kitchens, grocery shops and Marketplace shops to partner with (by name).
const businessSearchLimit = rateLimit({ windowMs: 60 * 1000, max: 30, code: 'HOST_SEARCH_LIMITED', message: 'Too many searches. Wait a minute and try again.' });
router.get('/host/businesses', requireAuth, businessSearchLimit, asyncHandler(async (req, res) => {
  res.json(await hostService.searchBusinesses(req.customer, req.query));
}));
router.get('/host/partners', requireAuth, asyncHandler(async (req, res) => {
  res.json(await hostService.listPartnerships({ customer: req.customer }));
}));
router.post('/host/partners/:vendorId/request', requireAuth, asyncHandler(async (req, res) => {
  res.status(201).json(await hostService.requestPartnership(req.customer, req.params.vendorId, req.body));
}));
router.post('/host/partners/:partnershipId/accept', requireAuth, asyncHandler(async (req, res) => {
  res.json(await hostService.acceptPartnership(req.customer, null, req.params.partnershipId));
}));
router.post('/host/partners/:partnershipId/decline', requireAuth, asyncHandler(async (req, res) => {
  res.json(await hostService.declinePartnership(req.customer, null, req.params.partnershipId));
}));
router.post('/host/referrals/generate', requireAuth, codeLimit, asyncHandler(async (req, res) => {
  res.status(201).json(await hostService.generateCode(req.customer, req.body.vendor_id, req.body.partnership_id, req.body));
}));
router.get('/host/referrals', requireAuth, asyncHandler(async (req, res) => {
  const identity = await require('../services/identityService').ensureCustomer(req.customer);
  const host = await require('../models').Host.findOne({ identity_id: identity._id }).lean();
  res.json(await require('../services/referralService').list(host));
}));
router.get('/host/events', requireAuth, asyncHandler(async (req, res) => {
  res.json(await hostService.listEvents({ customer: req.customer }));
}));
router.post('/host/events', requireAuth, asyncHandler(async (req, res) => {
  res.status(201).json(await hostService.proposal(req.customer, req.body));
}));
router.get('/host/earnings', requireAuth, asyncHandler(async (req, res) => {
  res.json(await hostService.earnings(req.customer));
}));
router.post('/host/withdrawals', requireAuth, asyncHandler(async (req, res) => {
  res.status(201).json(await hostService.requestWithdrawal(req.customer, req.body));
}));
router.get('/host/withdrawals', requireAuth, asyncHandler(async (req, res) => {
  res.json(await hostService.withdrawalList(req.customer));
}));

router.get('/vendor/host/partners', requireVendorAuth, asyncHandler(async (req, res) => {
  res.json(await hostService.listPartnerships({ vendor: req.vendor }));
}));
router.get('/vendor/host/candidates', requireVendorAuth, requireKitchenPermission.admin, asyncHandler(async (req, res) => {
  res.json(await hostService.listApprovedHosts(req.query));
}));
router.post('/vendor/host/partners/:hostId/invite', requireVendorAuth, requireKitchenPermission.admin, asyncHandler(async (req, res) => {
  res.status(201).json(await hostService.invitePartnership(req.vendor, req.params.hostId, req.body));
}));
router.post('/vendor/host/partners/:partnershipId/accept', requireVendorAuth, requireKitchenPermission.admin, asyncHandler(async (req, res) => {
  res.json(await hostService.acceptPartnership(null, req.vendor, req.params.partnershipId));
}));
router.post('/vendor/host/partners/:partnershipId/decline', requireVendorAuth, requireKitchenPermission.admin, asyncHandler(async (req, res) => {
  res.json(await hostService.declinePartnership(null, req.vendor, req.params.partnershipId));
}));
router.get('/vendor/host/earnings', requireVendorAuth, requireKitchenPermission.admin, asyncHandler(async (req, res) => {
  res.json(await hostService.vendorEarnings(req.vendor));
}));
router.get('/vendor/host/events', requireVendorAuth, asyncHandler(async (req, res) => {
  res.json(await hostService.listEvents({ vendor: req.vendor }));
}));
router.post('/vendor/host/events/:eventId/:action', requireVendorAuth, requireKitchenPermission.admin, asyncHandler(async (req, res) => {
  res.json(await hostService.vendorEventAction(req.vendor, req.params.eventId, req.params.action, req.body));
}));

module.exports = router;
