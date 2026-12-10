const { Router } = require('express');
const asyncHandler = require('../utils/asyncHandler');
const requireAdminAuth = require('../middleware/requireAdminAuth');
const requirePasswordChanged = require('../middleware/requirePasswordChanged');
const adminRateLimit = require('../middleware/adminRateLimit');
const requirePermission = require('../middleware/requirePermission');
const adminActionLogService = require('../services/adminActionLogService');
const privateDocumentsService = require('../services/privateDocumentsService');
const taxiService = require('../services/taxi/taxiService');

/** TAXI driver verification for admins (the delivery-worker permissions). */
const router = Router();
router.use(requireAdminAuth);
router.use(requirePasswordChanged);
router.use(adminRateLimit);

router.get('/drivers', requirePermission('drivers:read'), asyncHandler(async (req, res) => res.json(await taxiService.adminDrivers(req.query))));
router.get('/drivers/:driver_id', requirePermission('drivers:read'), asyncHandler(async (req, res) => res.json(await taxiService.adminDriver(req.params.driver_id))));
// A licence, ID or registration (private file).
router.get('/drivers/:driver_id/documents/:index', requirePermission('drivers:read'), asyncHandler(async (req, res) => {
  const driver = await taxiService.adminDriverDocument(req.params.driver_id);
  return privateDocumentsService.send(res, driver, req.params.index);
}));
router.post('/drivers/:driver_id/review', requirePermission('drivers:write'), asyncHandler(async (req, res) => {
  const result = await taxiService.reviewDriver(req.admin, req.params.driver_id, req.body);
  await adminActionLogService.record(req.admin, {
    action: `taxi_driver.${req.body?.decision}`,
    target_type: 'driver',
    target_id: req.params.driver_id,
    target_label: result.driver.full_name,
    metadata: { reason: req.body?.reason || '' },
  }, req);
  res.json(result);
}));

const taxiMoney = require('../services/taxi/taxiMoneyService');
const log = (req, action, targetId, label, metadata = {}) =>
  adminActionLogService.record(req.admin, { action, target_type: 'driver', target_id: targetId, target_label: label, metadata }, req);

// Monitoring.
router.get('/overview', requirePermission('drivers:read'), asyncHandler(async (req, res) => res.json(await taxiService.adminOverview())));
router.get('/journeys', requirePermission('drivers:read'), asyncHandler(async (req, res) => res.json(await taxiService.adminJourneys(req.query))));
router.get('/bookings', requirePermission('drivers:read'), asyncHandler(async (req, res) => res.json(await taxiService.adminBookings(req.query))));
// Disputes move money: refunds permission.
router.post('/bookings/:booking_id/resolve', requirePermission('refunds:write'), asyncHandler(async (req, res) => {
  const result = await taxiService.resolveDispute(req.admin, req.params.booking_id, req.body);
  await log(req, 'taxi_booking.resolve_dispute', req.params.booking_id, result.booking.reference, { outcome: req.body?.outcome, refund_rwf: req.body?.refund_rwf || 0, note: req.body?.note || '' });
  res.json(result);
}));
// Safety reports.
router.get('/reports', requirePermission('complaints:read'), asyncHandler(async (req, res) => res.json(await taxiService.adminReports(req.query))));
router.post('/reports/:report_id', requirePermission('complaints:write'), asyncHandler(async (req, res) => {
  const result = await taxiService.updateReport(req.admin, req.params.report_id, req.body);
  await log(req, `taxi_report.${result.status}`, req.params.report_id, result.id, { resolution: result.resolution });
  res.json(result);
}));
// Driver payouts: never "paid" without the transfer reference.
router.get('/payouts', requirePermission('payouts:read'), asyncHandler(async (req, res) => res.json(await taxiMoney.adminPayouts(req.query))));
router.post('/payouts/:withdrawal_id/complete', requirePermission('payouts:write'), asyncHandler(async (req, res) => {
  const done = await taxiMoney.completePayout(req.params.withdrawal_id, req.body, req.admin);
  await log(req, 'taxi_payout.completed', String(done.taxi_driver_id), done.account_name, { amount_rwf: done.amount_rwf, reference: done.reference });
  res.json({ id: String(done._id), status: done.status, reference: done.reference });
}));
router.post('/payouts/:withdrawal_id/fail', requirePermission('payouts:write'), asyncHandler(async (req, res) => {
  const failed = await taxiMoney.failPayout(req.params.withdrawal_id, req.body);
  await log(req, 'taxi_payout.failed', String(failed.taxi_driver_id), failed.account_name, { amount_rwf: failed.amount_rwf, reason: failed.failure_reason });
  res.json({ id: String(failed._id), status: failed.status });
}));

module.exports = router;
