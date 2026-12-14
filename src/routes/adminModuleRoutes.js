const { runInBackground } = require('../utils/background');
const { Router } = require('express');
const asyncHandler = require('../utils/asyncHandler');
const requireAdminAuth = require('../middleware/requireAdminAuth');
const requirePasswordChanged = require('../middleware/requirePasswordChanged');
const adminRateLimit = require('../middleware/adminRateLimit');
const requirePermission = require('../middleware/requirePermission');
const moduleService = require('../services/kitchen/moduleService');
const adminActionLogService = require('../services/adminActionLogService');

/**
 * Platform administrators and kitchen modules (mounted at /admin/modules):
 * which modules exist and how many kitchens use them, turning a module off
 * for the whole platform, and restricting or allowing one for one kitchen.
 * Kitchens' own data is never shown here: counts only.
 */
const router = Router();
router.use(requireAdminAuth);
router.use(requirePasswordChanged);
router.use(adminRateLimit);
const json = (fn) => asyncHandler(async (req, res) => res.json(await fn(req)));
// Never throws (the service logs its own failures).
// A kitchen's module change is logged against the kitchen; a platform-wide one as a system change.
const log = (req, action, metadata) => adminActionLogService.record(req.admin, { action, target_type: metadata.vendor_id ? 'vendor' : 'system', target_id: metadata.vendor_id || metadata.key, target_label: `module ${metadata.key}`, metadata }, req);

router.get('/', requirePermission('vendors:read'), json(() => moduleService.adminOverview()));
router.put('/:key', requirePermission('vendors:write'), json(async (req) => {
  const result = await moduleService.setPlatformAvailability(req.admin, req.params.key, req.body?.available);
  runInBackground('adminModuleRoutes: log', log(req, req.body?.available ? 'module.allowed_platform' : 'module.disabled_platform', { key: req.params.key }));
  return result;
}));
router.get('/vendors/:vendor_id', requirePermission('vendors:read'), json((req) => moduleService.forVendor(req.params.vendor_id)));
router.put('/vendors/:vendor_id/:key', requirePermission('vendors:write'), json(async (req) => {
  const result = await moduleService.setForVendor(req.admin, req.params.vendor_id, req.params.key, req.body?.allowed);
  runInBackground('adminModuleRoutes: log', log(req, req.body?.allowed ? 'module.allowed_kitchen' : 'module.restricted_kitchen', { key: req.params.key, vendor_id: req.params.vendor_id }));
  return result;
}));

module.exports = router;
