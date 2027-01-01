const { Router } = require('express');
const requireAdminAuth = require('../middleware/requireAdminAuth');
const adminRateLimit = require('../middleware/adminRateLimit');
const requirePermission = require('../middleware/requirePermission');
const requireSuperAdmin = require('../middleware/requireSuperAdmin');
const sessionService = require('../services/sessionService');
const asyncHandler = require('../utils/asyncHandler');
const requirePasswordChanged = require('../middleware/requirePasswordChanged');

const adminUserController = require('../controllers/adminUserController');
const adminVendorController = require('../controllers/adminVendorController');
const vendorConsentController = require('../controllers/vendorConsentController');
const adminDriverController = require('../controllers/adminDriverController');
const adminOrderController = require('../controllers/adminOrderController');
const adminPaymentController = require('../controllers/adminPaymentController');
const adminCommissionController = require('../controllers/adminCommissionController');
const adminPayoutController = require('../controllers/adminPayoutController');
const adminPlatformController = require('../controllers/adminPlatformController');
const adminPopularityController = require('../controllers/adminPopularityController');
const adminCategoryController = require('../controllers/adminCategoryController');
const adminComplaintController = require('../controllers/adminComplaintController');
const adminDashboardController = require('../controllers/adminDashboardController');
const adminAnalyticsController = require('../controllers/adminAnalyticsController');
const adminNotificationController = require('../controllers/adminNotificationController');
const adminOperationsController = require('../controllers/adminOperationsController');
const adminSettingsController = require('../controllers/adminSettingsController');
const adminSupportController = require('../controllers/adminSupportController');
const adminTeamController = require('../controllers/adminTeamController');
const hostAdminRoutes = require('./hostAdminRoutes');

/**
 * Admin API (/api/v1/admin): every route needs a signed-in admin who has
 * changed the seeded password, is rate limited, and then checks one
 * permission (or super admin). The handlers live in controllers/admin*.
 */
const router = Router();

router.use(requireAdminAuth);
// Still on the seeded password: nothing but changing it (under /admin/auth).
router.use(requirePasswordChanged);
router.use(adminRateLimit);
router.use(hostAdminRoutes);

/* ------------------------------- dashboard ------------------------------- */
router.get('/dashboard/overview', requirePermission('dashboard:read'), adminDashboardController.overview);

/* ----------------------------- notifications ----------------------------- */
router.get('/notifications', adminNotificationController.list);
router.post('/notifications/read-all', adminNotificationController.markAllRead);
router.post('/notifications/:notificationId/read', adminNotificationController.markRead);

/* ------------------------------ sessions -------------------------------- */
// Sign an account out of every device (it needs a new code to sign in again).
router.post('/sessions/revoke', requireSuperAdmin, asyncHandler(async (req, res) => {
  res.json(await sessionService.revokeAccountByAdmin(req.admin, req.body || {}, req));
}));

/* --------------------------------- users --------------------------------- */
router.get('/users', requirePermission('users:read'), adminUserController.list);
router.get('/users/:userId', requirePermission('users:read'), adminUserController.getById);
router.patch(
  '/users/:userId/status',
  requirePermission('users:write'),
  adminUserController.setStatus
);
// Erase a customer's personal data on request (cannot be undone; body.confirm = "ERASE").
router.post(
  '/users/:userId/erase',
  requirePermission('users:write'),
  adminUserController.erase
);

/* -------------------------------- vendors -------------------------------- */
router.get('/vendors', requirePermission('vendors:read'), adminVendorController.list);
router.get('/vendors/counts', requirePermission('vendors:read'), adminVendorController.counts);
router.get('/vendors/:vendorId', requirePermission('vendors:read'), adminVendorController.getById);
// A verification document (private file): only admins who can see vendors.
router.get(
  '/vendors/:vendorId/documents/:index',
  requirePermission('vendors:read'),
  adminVendorController.document
);
router.post(
  '/vendors/:vendorId/documents/review',
  requirePermission('vendors:write'),
  adminVendorController.reviewDocuments
);
router.patch(
  '/vendors/:vendorId/type',
  requirePermission('vendors:write'),
  adminVendorController.setType
);
router.patch(
  '/vendors/:vendorId/nationwide',
  requirePermission('vendors:write'),
  adminVendorController.setNationwide
);
// Vendor type and nationwide events change only with the kitchen's consent:
// administrators propose / invite, the kitchen answers (vendorConsentService).
router.get('/consent-requests', requirePermission('vendors:read'), vendorConsentController.listForAdmin);
router.post('/consent-requests/:requestId/withdraw', requirePermission('vendors:write'), vendorConsentController.withdraw);
router.get('/vendors/:vendorId/consent-requests', requirePermission('vendors:read'), vendorConsentController.listForVendorAdmin);
router.post('/vendors/:vendorId/consent-requests', requirePermission('vendors:write'), vendorConsentController.propose);
router.patch(
  '/vendors/:vendorId/status',
  requirePermission('vendors:write'),
  adminVendorController.setStatus
);

/* -------------------------------- drivers -------------------------------- */
router.get('/drivers', requirePermission('drivers:read'), adminDriverController.list);
router.get('/drivers/counts', requirePermission('drivers:read'), adminDriverController.counts);
router.get('/drivers/:driverId', requirePermission('drivers:read'), adminDriverController.getById);
router.patch(
  '/drivers/:driverId/status',
  requirePermission('drivers:write'),
  adminDriverController.setStatus
);

/* ------------------------------ deliveries ------------------------------- */
router.get(
  '/deliveries/live',
  requirePermission('deliveries:read'),
  adminDriverController.liveDeliveries
);
// The proof-of-delivery photo (private: taken at the customer's door).
router.get(
  '/deliveries/:deliveryId/proof-photo',
  requirePermission('deliveries:read'),
  adminOperationsController.proofPhoto
);
// One delivery's rider position, route and ETA (order details map).
router.get(
  '/deliveries/:deliveryId/live',
  requirePermission('deliveries:read'),
  adminOperationsController.deliveryLive
);

/* ------------------------------- operations ------------------------------ */
// Live operations map: deliveries in progress, online workers, open kitchens.
router.get(
  '/operations/live-map',
  requirePermission('deliveries:read'),
  adminOperationsController.liveMap
);
// Pickups collected (or still waiting) after the grace period, with charge status.
router.get(
  '/operations/late-pickups',
  requirePermission('deliveries:read'),
  adminOperationsController.latePickups
);
// Standard delivery fee: per meter or by distance ranges (no fee below 500 RWF).
router.get(
  '/settings/delivery-fees',
  requirePermission('deliveries:read'),
  adminSettingsController.getDeliveryFees
);
router.put(
  '/settings/delivery-fees',
  requirePermission('deliveries:write'),
  adminSettingsController.updateDeliveryFees
);
// Big-event delivery pricing (separate from the standard fee): starting fee,
// price per meter, minimum and the automatic ceiling above which the price is
// negotiated between customer and kitchen.
router.get(
  '/settings/big-event-delivery',
  requirePermission('deliveries:read'),
  adminSettingsController.getBigEventDelivery
);
router.put(
  '/settings/big-event-delivery',
  requirePermission('deliveries:write'),
  adminSettingsController.updateBigEventDelivery
);
// Special delivery negotiations (big events): every request, quotation and chat.
router.get(
  '/special-deliveries',
  requirePermission('deliveries:read'),
  adminOperationsController.listSpecialDeliveries
);
router.get(
  '/special-deliveries/:requestId',
  requirePermission('deliveries:read'),
  adminOperationsController.getSpecialDelivery
);
router.post(
  '/special-deliveries/:requestId/resolve-dispute',
  requirePermission('deliveries:write'),
  adminOperationsController.resolveSpecialDeliveryDispute
);
// Orders charged the standard delivery fee: distance, prices used, detours.
router.get(
  '/settings/delivery-fees/records',
  requirePermission('deliveries:read'),
  adminOperationsController.deliveryFeeRecords
);

// Admin approval of new businesses, hosts, taxi drivers, type changes and host
// events: any admin sees it, only a super admin switches it.
router.get('/settings/approvals', adminSettingsController.getApprovals);
router.put('/settings/approvals', requireSuperAdmin, adminSettingsController.updateApprovals);

// Banks people can withdraw to, with each bank's account-number length.
router.get(
  '/settings/banks',
  requirePermission('payouts:read'),
  adminSettingsController.getBanks
);
router.put(
  '/settings/banks',
  requirePermission('payouts:write'),
  adminSettingsController.updateBanks
);

// Delivery timing rules: warning, late charge and automatic reassignment.
router.get(
  '/operations/delivery-timing',
  requirePermission('deliveries:read'),
  adminSettingsController.getDeliveryTiming
);
router.put(
  '/operations/delivery-timing',
  requirePermission('deliveries:write'),
  adminSettingsController.updateDeliveryTiming
);
// The dispatch, pickup, tracking and SMS rules currently in force.
router.get(
  '/operations/rules',
  requirePermission('dashboard:read'),
  adminSettingsController.getDispatchRules
);
// Dispatch and customer-pickup rules: who is notified of new orders, how often
// they are re-offered, deliveries per worker and wrong pickup codes allowed.
router.put(
  '/operations/rules',
  requirePermission('deliveries:write'),
  adminSettingsController.updateDispatchRules
);

/* --------------------------------- orders -------------------------------- */
router.get('/orders', requirePermission('orders:read'), adminOrderController.list);
router.get('/orders/:orderId', requirePermission('orders:read'), adminOrderController.getById);
router.patch(
  '/orders/:orderId/status',
  requirePermission('orders:write'),
  adminOrderController.updateStatus
);
router.post(
  '/orders/:orderId/cancel',
  requirePermission('orders:write'),
  adminOrderController.cancel
);
// This order's commission percentage (instead of the commission rules), until settled.
router.put(
  '/orders/:orderId/commission',
  requirePermission('commissions:write'),
  adminOrderController.setCommission
);
// Delivery workers near the kitchen, for support to call before reassigning.
router.get(
  '/orders/:orderId/nearby-drivers',
  requirePermission('orders:write'),
  adminOperationsController.nearbyDrivers
);
router.post(
  '/orders/:orderId/reassign-driver',
  requirePermission('orders:write'),
  adminOrderController.reassignDriver
);

/* -------------------------------- payments ------------------------------- */
router.get('/payments', requirePermission('payments:read'), adminPaymentController.list);
router.get('/payments/summary', requirePermission('payments:read'), adminPaymentController.summary);

/* ------------------------------ commissions ------------------------------ */
router.get('/commissions', requirePermission('commissions:read'), adminCommissionController.list);
router.post('/commissions', requirePermission('commissions:write'), adminCommissionController.create);
router.put(
  '/commissions/:commissionId',
  requirePermission('commissions:write'),
  adminCommissionController.update
);
router.delete(
  '/commissions/:commissionId',
  requirePermission('commissions:write'),
  adminCommissionController.remove
);

/* -------------------------------- payouts -------------------------------- */
router.get('/payouts', requirePermission('payouts:read'), adminPayoutController.list);
router.get('/payouts/balances', requirePermission('payouts:read'), adminPayoutController.balances);
router.get('/payouts/summary', requirePermission('payouts:read'), adminPayoutController.summary);
router.patch(
  '/payouts/:withdrawalId',
  requirePermission('payouts:write'),
  adminPayoutController.update
);

/* -------------------------------- refunds -------------------------------- */
router.get(
  '/refunds',
  requirePermission('refunds:read'),
  adminSupportController.listRefunds
);
router.patch(
  '/refunds/:refundId',
  requirePermission('refunds:write'),
  adminSupportController.updateRefund
);

/* --------------------------- platform wallet ----------------------------- */
router.get('/platform/wallet', requirePermission('wallet:read'), adminPlatformController.wallet);
router.get(
  '/platform/transactions',
  requirePermission('wallet:read'),
  adminPlatformController.transactions
);

/* ------------- dish popularity (system-calculated, super admin) ------------- */
router.post('/popularity/recalculate', requireSuperAdmin, adminPopularityController.recalculate);

/* ------------------- owner's money (super admin only) ------------------- */
router.get('/platform/owner', requireSuperAdmin, adminPlatformController.ownerOverview);
router.post('/platform/owner/withdrawals', requireSuperAdmin, adminPlatformController.requestWithdrawal);
router.post(
  '/platform/owner/withdrawals/:withdrawalId/complete',
  requireSuperAdmin,
  adminPlatformController.completeWithdrawal
);
router.post(
  '/platform/owner/withdrawals/:withdrawalId/cancel',
  requireSuperAdmin,
  adminPlatformController.cancelWithdrawal
);
router.post('/platform/owner/destinations', requireSuperAdmin, adminPlatformController.addDestination);
router.post(
  '/platform/owner/destinations/:destinationId/remove',
  requireSuperAdmin,
  adminPlatformController.removeDestination
);
router.post('/platform/owner/adjustments', requireSuperAdmin, adminPlatformController.recordAdjustment);
router.put('/platform/owner/payout-settings', requireSuperAdmin, adminPlatformController.savePayoutSettings);
router.post('/platform/owner/reconciliations', requireSuperAdmin, adminPlatformController.recordReconciliation);

/* ------------------------------ categories ------------------------------- */
router.get('/categories', requirePermission('categories:read'), adminCategoryController.list);
router.post('/categories', requirePermission('categories:write'), adminCategoryController.create);
router.patch(
  '/categories/reorder',
  requirePermission('categories:write'),
  adminCategoryController.reorder
);
router.put(
  '/categories/:categoryId',
  requirePermission('categories:write'),
  adminCategoryController.update
);
router.delete(
  '/categories/:categoryId',
  requirePermission('categories:write'),
  adminCategoryController.remove
);

/* ------------------------- customer–kitchen chats ------------------------ */
// Read only: support can look at a chat but never write in it.
router.get('/chats', requirePermission('chats:read'), adminSupportController.listChats);
router.get(
  '/chats/:conversationId',
  requirePermission('chats:read'),
  adminSupportController.getChat
);

/* --------------------------- My Neighbour reports -------------------------- */
// Only what someone reported (a copy of one message), never the whole chat.
{
  const neighbourService = require('../services/neighbourService');
  const wrap = require('../utils/asyncHandler');
  router.get('/neighbour/reports', requirePermission('neighbour:read'), wrap(async (req, res) => res.json(await neighbourService.adminListReports(req.query))));
  router.post('/neighbour/reports/:id/resolve', requirePermission('neighbour:write'), wrap(async (req, res) =>
    res.json(await neighbourService.adminResolveReport(req.admin, req.params.id, req.body || {}, req))));
  router.post('/neighbour/reports/:id/lift-restriction', requirePermission('neighbour:write'), wrap(async (req, res) =>
    res.json(await neighbourService.adminLiftRestriction(req.admin, req.params.id, req))));
  // Nearby services: bookings, and provider payouts (never "sent" without the transfer reference).
  const nearby = require('../services/nearbyServicesService');
  const adminActionLogService = require('../services/adminActionLogService');
  router.get('/neighbour/service-bookings', requirePermission('neighbour:read'), wrap(async (req, res) => res.json(await nearby.adminBookings(req.query))));
  // Service menus: the catalogue (categories, templates, switches) and custom services to review.
  const serviceCatalog = require('../services/neighbour/serviceCatalogService');
  router.get('/neighbour/service-catalog', requirePermission('neighbour:read'), wrap(async (req, res) => res.json(await serviceCatalog.adminOverview())));
  router.post('/neighbour/service-categories', requireSuperAdmin, wrap(async (req, res) => res.status(201).json(await serviceCatalog.adminCreateCategory(req.admin, req.body || {}, req))));
  router.put('/neighbour/service-categories/:key', requireSuperAdmin, wrap(async (req, res) => res.json(await serviceCatalog.adminUpdateCategory(req.admin, req.params.key, req.body || {}, req))));
  router.post('/neighbour/service-templates', requireSuperAdmin, wrap(async (req, res) => res.status(201).json(await serviceCatalog.adminCreateTemplate(req.admin, req.body || {}, req))));
  router.put('/neighbour/service-templates/:id', requireSuperAdmin, wrap(async (req, res) => res.json(await serviceCatalog.adminUpdateTemplate(req.admin, req.params.id, req.body || {}, req))));
  router.put('/neighbour/service-settings', requireSuperAdmin, wrap(async (req, res) => res.json(await serviceCatalog.adminUpdateSettings(req.admin, req.body || {}, req))));
  router.get('/neighbour/custom-services', requirePermission('neighbour:read'), wrap(async (req, res) => res.json(await nearby.adminCustomServices(req.query))));
  router.post('/neighbour/custom-services/:id/review', requireSuperAdmin, wrap(async (req, res) => res.json(await nearby.adminReviewService(req.admin, req.params.id, req.body || {}, req))));
  const rentals = require('../services/carRentalService');
  router.get('/neighbour/rentals/vehicles', requirePermission('neighbour:read'), wrap(async (req, res) => res.json(await rentals.adminVehicles(req.query))));
  router.post('/neighbour/rentals/vehicles/:id/review', requireSuperAdmin, wrap(async (req, res) => res.json(await rentals.adminReviewVehicle(req.admin, req.params.id, req.body || {}, req))));
  router.post('/neighbour/rentals/bookings/:id/resolve', requirePermission('neighbour:write'), wrap(async (req, res) => res.json(await rentals.adminResolveCharges(req.admin, req.params.id, req.body || {}, req))));
  router.get('/neighbour/service-payouts', requirePermission('payouts:read'), wrap(async (req, res) => res.json(await nearby.adminPayouts(req.query))));
  router.post('/neighbour/service-payouts/:id/complete', requirePermission('payouts:write'), wrap(async (req, res) => {
    const result = await nearby.completePayout(req.params.id, req.body || {}, req.admin);
    await adminActionLogService.record(req.admin, { action: 'service_payout.complete', target_type: 'withdrawal', target_id: req.params.id, target_label: result.payout.reference }, req);
    res.json(result);
  }));
  router.post('/neighbour/service-payouts/:id/fail', requirePermission('payouts:write'), wrap(async (req, res) => {
    const result = await nearby.failPayout(req.params.id, req.body || {});
    await adminActionLogService.record(req.admin, { action: 'service_payout.fail', target_type: 'withdrawal', target_id: req.params.id, target_label: String(req.body?.reason || '').slice(0, 80) }, req);
    res.json(result);
  }));
}

/* ------------------- marketplace categories and attributes ------------------- */
// The global catalogue every shop's products sit in (food categories above are separate).
{
  const catalog = require('../services/marketCatalogService');
  const log = require('../services/adminActionLogService');
  const upload = require('../middleware/upload');
  const wrap = require('../utils/asyncHandler');
  const read = requirePermission('categories:read');
  const write = requirePermission('categories:write');
  const logged = (action, target_type, fn, status = 200) => wrap(async (req, res) => {
    const result = await fn(req);
    const target = result.category || result.attribute || result.request || {};
    await log.record(req.admin, { action, target_type, target_id: target.id || req.params.id || '', target_label: String(target.name || '').slice(0, 80) }, req);
    res.status(status).json(result);
  });
  router.get('/marketplace/categories', read, wrap(async (req, res) => res.json(await catalog.adminTree())));
  router.post('/marketplace/categories', write, upload.single('image'), logged('market_category.create', 'category', (req) => catalog.createCategory(req.body || {}, req.file), 201));
  router.patch('/marketplace/categories/reorder', write, logged('market_category.reorder', 'category', (req) => catalog.reorder(req.body || {})));
  router.patch('/marketplace/categories/:id', write, upload.single('image'), logged('market_category.update', 'category', (req) => catalog.updateCategory(req.params.id, req.body || {}, req.file)));
  router.get('/marketplace/categories/:id/template', read, wrap(async (req, res) => res.json(await catalog.getTemplate(req.params.id))));
  router.put('/marketplace/categories/:id/template', write, logged('market_category.template', 'category', (req) => catalog.setTemplate(req.params.id, req.body || {})));
  router.get('/marketplace/attributes', read, wrap(async (req, res) => res.json(await catalog.listAttributes(req.query))));
  router.post('/marketplace/attributes', write, logged('market_attribute.create', 'market_attribute', (req) => catalog.createAttribute(req.body || {}), 201));
  router.patch('/marketplace/attributes/:id', write, logged('market_attribute.update', 'market_attribute', (req) => catalog.updateAttribute(req.params.id, req.body || {})));
  router.get('/marketplace/category-requests', read, wrap(async (req, res) => res.json(await catalog.adminRequests(req.query))));
  router.post('/marketplace/category-requests/:id/review', write, logged('category_request.review', 'category_request', (req) => catalog.reviewRequest(req.admin, req.params.id, req.body || {})));
}

/* ------------------------------ hero adverts ------------------------------ */
// The pictures and descriptions turning in each service's hero (super admins).
{
  const adverts = require('../services/heroAdvertService');
  const log = require('../services/adminActionLogService');
  const upload = require('../middleware/upload');
  const wrap = require('../utils/asyncHandler');
  const logged = (action, fn, status = 200) => wrap(async (req, res) => {
    const result = await fn(req);
    const a = result.advert || {};
    await log.record(req.admin, { action, target_type: 'hero_advert', target_id: a.id || req.params.id || '', target_label: String(a.title || '').slice(0, 80) }, req);
    res.status(status).json(result);
  });
  router.get('/hero-adverts', requireSuperAdmin, wrap(async (req, res) => res.json(await adverts.adminList(req.query))));
  router.post('/hero-adverts', requireSuperAdmin, upload.single('image'), logged('hero_advert.create', (req) => adverts.create(req.admin, req.body || {}, req.file), 201));
  router.patch('/hero-adverts/:id', requireSuperAdmin, upload.single('image'), logged('hero_advert.update', (req) => adverts.update(req.params.id, req.body || {}, req.file)));
  router.delete('/hero-adverts/:id', requireSuperAdmin, logged('hero_advert.delete', (req) => adverts.remove(req.params.id)));
  // Adverts customers asked for: approve (they may pay) or reject with a reason.
  router.post('/hero-adverts/:id/approve', requireSuperAdmin, logged('hero_advert.approve', (req) => adverts.approve(req.admin, req.params.id)));
  router.post('/hero-adverts/:id/reject', requireSuperAdmin, logged('hero_advert.reject', (req) => adverts.reject(req.admin, req.params.id, req.body || {})));
}

/* ------------------------------ complaints ------------------------------- */
router.get('/complaints', requirePermission('complaints:read'), adminComplaintController.list);
router.get(
  '/complaints/:complaintId',
  requirePermission('complaints:read'),
  adminComplaintController.getById
);
router.post('/complaints', requirePermission('complaints:write'), adminComplaintController.create);
router.patch(
  '/complaints/:complaintId',
  requirePermission('complaints:write'),
  adminComplaintController.update
);

/* ------------------------------- analytics ------------------------------- */
router.get('/analytics/overview', requirePermission('analytics:read'), adminAnalyticsController.overview);
router.get('/analytics/sales', requirePermission('analytics:read'), adminAnalyticsController.sales);
router.get('/analytics/payouts', requirePermission('analytics:read'), adminAnalyticsController.payouts);

/* --------------------------- team (owner only) --------------------------- */
const team = requirePermission('team:manage');
router.get('/team', team, adminTeamController.list);
router.post(
  '/team/invitations',
  team,
  adminTeamController.invite
);
router.post(
  '/team/:memberId/resend-invitation',
  team,
  adminTeamController.resendInvitation
);
router.patch(
  '/team/:memberId/role',
  team,
  adminTeamController.changeRole
);
router.post(
  '/team/:memberId/deactivate',
  team,
  adminTeamController.deactivate
);
router.post(
  '/team/:memberId/reactivate',
  team,
  adminTeamController.reactivate
);
router.delete(
  '/team/:memberId',
  team,
  adminTeamController.remove
);

/* ------------------------------ audit trail ------------------------------ */
router.get(
  '/actions',
  requirePermission('actions:read'),
  adminSupportController.listActions
);

module.exports = router;
