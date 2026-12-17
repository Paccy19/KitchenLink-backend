const { Router } = require('express');
const asyncHandler = require('../utils/asyncHandler');
const hostService = require('../services/hostService');
const requirePermission = require('../middleware/requirePermission');

const router = Router();

router.get('/hosts', requirePermission('hosts:read'), asyncHandler(async (req, res) => {
  res.json(await hostService.listAdmin(req.query));
}));
router.post('/hosts/:hostId/status', requirePermission('hosts:write'), asyncHandler(async (req, res) => {
  res.json(await hostService.approve(req.admin, req.params.hostId, req.body.status, req.body.reason));
}));
router.get('/hosts/events', requirePermission('hosts:read'), asyncHandler(async (req, res) => {
  res.json(await hostService.listEvents({ status: req.query.status }));
}));
router.post('/hosts/events/:eventId/verify', requirePermission('hosts:write'), asyncHandler(async (req, res) => {
  res.json(await hostService.verifyEvent(req.admin, req.params.eventId, req.body));
}));
router.get('/host-withdrawals', requirePermission('hosts:read'), asyncHandler(async (req, res) => {
  res.json(await hostService.adminListWithdrawals(req.query));
}));
router.post('/host-withdrawals/:withdrawalId/status', requirePermission('hosts:write'), asyncHandler(async (req, res) => {
  res.json(await hostService.adminSetWithdrawal(req.params.withdrawalId, req.body, req.admin));
}));

module.exports = router;
