const { Router } = require('express');
const requireIdentityAuth = require('../middleware/requireIdentityAuth');
const asyncHandler = require('../utils/asyncHandler');
const identityService = require('../services/identityService');
const upload = require('../middleware/upload');
const rateLimit = require('../middleware/rateLimit');
const config = require('../config');

const registrationFiles = upload.registration.fields([
  { name: 'banner_image', maxCount: 1 },
  { name: 'documents', maxCount: config.vendor.uploads.maxDocuments },
]);
const addBusinessLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  code: 'ADD_BUSINESS_RATE_LIMITED',
  message: 'Too many new businesses from this network. Try again later.',
});

const router = Router();

router.get('/identity/me', requireIdentityAuth, asyncHandler(async (req, res) => {
  res.json(await identityService.meForActor(req.identityActor));
}));

router.get('/identity/workspaces', requireIdentityAuth, asyncHandler(async (req, res) => {
  res.json(await identityService.meForActor(req.identityActor));
}));

router.post('/identity/workspaces/:membershipId/switch', requireIdentityAuth, asyncHandler(async (req, res) => {
  res.json(await identityService.switch(req.identityActor, req.params.membershipId));
}));

// Another restaurant or shop on the same verified phone (no new number).
router.post('/identity/businesses', requireIdentityAuth, addBusinessLimit, registrationFiles, asyncHandler(async (req, res) => {
  res.status(201).json(await identityService.addBusiness(req.identityActor, req.body, req.files || {}));
}));

module.exports = router;
