const { Router } = require('express');
const asyncHandler = require('../utils/asyncHandler');
const requireVendorAuth = require('../middleware/requireVendorAuth');
const requireApprovedVendor = require('../middleware/requireApprovedVendor');
const can = require('../middleware/requireKitchenPermission');
const mod = require('../middleware/requireKitchenModule');
const upload = require('../middleware/upload');
const access = require('../config/kitchenAccess');
const moduleService = require('../services/kitchen/moduleService');
const storeService = require('../services/kitchen/storeService');
const programmeService = require('../services/kitchen/programmeService');
const reportPreview = require('../services/kitchen/reportPreviewService');
const reportExport = require('../services/kitchen/reportExport');

/**
 * Kitchen side of the optional modules (mounted at /vendor, next to
 * kitchenRoutes): module settings, the product store, programmes & cohorts,
 * and the preview-first reports. Every module route is refused with
 * 403 MODULE_DISABLED while its module is off; permissions are checked as
 * everywhere else (requireKitchenPermission, then the service).
 */
const router = Router();
const k = (req) => req.kitchenAccess;
const json = (fn, status = 200) => asyncHandler(async (req, res) => res.status(status).json(await fn(req)));
const auth = [requireVendorAuth];
const act = [requireVendorAuth, requireApprovedVendor];

// Modules: anyone signed in may read them (the dashboard builds its menu from them); administrators change them.
router.get('/modules', ...auth, json((req) => moduleService.listForKitchen(k(req))));
router.put('/modules/:key', ...act, can.admin, json((req) => moduleService.updateForKitchen(k(req), req.params.key, req.body)));

/* ------------------------------------------------------------ product store */
const store = mod('store');
router.get('/store/categories', ...auth, store, can('categories.view', 'products.view'), json((req) => storeService.listCategories(k(req))));
router.post('/store/categories', ...act, store, can('categories.create'), json((req) => storeService.createCategory(k(req), req.body), 201));
router.patch('/store/categories/:category_id', ...act, store, can('categories.update'), json((req) => storeService.updateCategory(k(req), req.params.category_id, req.body)));
router.delete('/store/categories/:category_id', ...act, store, can('categories.delete'), json((req) => storeService.removeCategory(k(req), req.params.category_id)));
router.get('/store/products', ...auth, store, can('products.view', 'picking.view_tasks', 'stock.view'), json((req) => storeService.listProducts(k(req), req.query)));
router.post('/store/products', ...act, store, can('products.create'), upload.single('image'), json((req) => storeService.createProduct(k(req), req.body, req.file), 201));
router.get('/store/products/:product_id', ...auth, store, can('products.view', 'stock.view'), json((req) => storeService.getProduct(k(req), req.params.product_id)));
router.patch('/store/products/:product_id', ...act, store, can('products.update', 'products.publish', 'products.manage_selling_price', 'products.manage_availability', 'products.manage_variants', 'stock.thresholds', 'products.manage_cost_price', 'products.manage_barcodes', 'products.manage_tax', 'products.manage_promotions'), upload.single('image'), json((req) => storeService.updateProduct(k(req), req.params.product_id, req.body, req.file)));
router.delete('/store/products/:product_id', ...act, store, can('products.delete'), json((req) => storeService.removeProduct(k(req), req.params.product_id)));
router.post('/store/products/:product_id/images', ...act, store, can('products.manage_images'), upload.single('image'), json((req) => storeService.addImage(k(req), req.params.product_id, req.body, req.file), 201));
router.delete('/store/products/:product_id/images', ...act, store, can('products.manage_images'), json((req) => storeService.removeImage(k(req), req.params.product_id, req.body)));
router.post('/store/products/:product_id/stock', ...act, store, can('stock.add', 'stock.remove', 'stock.adjust', 'stock.write_off'), json((req) => storeService.adjustStock(k(req), req.params.product_id, req.body)));
// The marketplace's global categories, for putting a product in one, and asking for a missing one.
const catalog = () => require('../services/marketCatalogService');
router.get('/store/market-categories', ...auth, store, can('products.view', 'products.create', 'products.update'), json(() => catalog().vendorTree()));
router.get('/store/market-categories/:category_id/template', ...auth, store, can('products.view', 'products.create', 'products.update'), json((req) => catalog().vendorTemplate(req.params.category_id)));
router.get('/store/category-requests', ...auth, store, can('products.create', 'categories.create'), json((req) => catalog().myRequests(k(req).vendorId)));
router.post('/store/category-requests', ...act, store, can('products.create', 'categories.create'), json((req) => catalog().requestCategory(k(req).vendorId, req.body || {}), 201));
// Selling shop products at the till: an ordinary order and a counter bill paid with the till's payments.
const till = () => require('../services/kitchen/tillService');
const TILL = ['invoices.process_payment', 'invoices.cash', 'invoices.digital'];
router.get('/store/till/lookup', ...auth, store, can(...TILL), json((req) => till().lookup(k(req), req.query)));
router.post('/store/till/sales', ...act, store, can(...TILL), json((req) => till().sell(k(req), req.body), 201));

// Stocktakes: count, submit, then someone else (or an administrator) approves.
const stocktakes = () => require('../services/kitchen/stocktakeService');
router.get('/store/stocktakes', ...auth, store, can('stock.count', 'stock.approve_counts'), json((req) => stocktakes().list(k(req))));
router.post('/store/stocktakes', ...act, store, can('stock.count'), json((req) => stocktakes().start(k(req), req.body), 201));
router.get('/store/stocktakes/:stocktake_id', ...auth, store, can('stock.count', 'stock.approve_counts'), json((req) => stocktakes().get(k(req), req.params.stocktake_id)));
router.patch('/store/stocktakes/:stocktake_id/counts', ...act, store, can('stock.count'), json((req) => stocktakes().count(k(req), req.params.stocktake_id, req.body)));
router.post('/store/stocktakes/:stocktake_id/submit', ...act, store, can('stock.count'), json((req) => stocktakes().submit(k(req), req.params.stocktake_id)));
router.post('/store/stocktakes/:stocktake_id/send-back', ...act, store, can('stock.approve_counts'), json((req) => stocktakes().sendBack(k(req), req.params.stocktake_id, req.body)));
router.post('/store/stocktakes/:stocktake_id/approve', ...act, store, can('stock.approve_counts'), json((req) => stocktakes().approve(k(req), req.params.stocktake_id)));
router.post('/store/stocktakes/:stocktake_id/cancel', ...act, store, can('stock.count', 'stock.approve_counts'), json((req) => stocktakes().cancel(k(req), req.params.stocktake_id)));

// Returns: products brought back from a finished order; someone else (or an administrator) approves.
const returns = () => require('../services/kitchen/returnService');
router.get('/store/returns', ...auth, store, can('returns.view'), json((req) => returns().list(k(req), req.query)));
router.get('/store/orders/:order_id/returnable', ...auth, store, can('returns.create'), json((req) => returns().returnable(k(req), req.params.order_id)));
router.post('/store/returns', ...act, store, can('returns.create'), json((req) => returns().create(k(req), req.body), 201));
router.post('/store/returns/:return_id/approve', ...act, store, can('returns.approve'), json((req) => returns().approve(k(req), req.params.return_id)));
router.post('/store/returns/:return_id/reject', ...act, store, can('returns.approve'), json((req) => returns().reject(k(req), req.params.return_id, req.body)));

// Batches expiring within ?days= (default 30) or already expired, not all written off.
router.get('/store/expiring', ...auth, store, can('stock.view'), json((req) => storeService.expiring(k(req), req.query)));
router.get('/store/products/:product_id/stock-history', ...auth, store, can('stock.movements'), json((req) => storeService.stockHistory(k(req), req.params.product_id)));
// Groceries: an item ran out after the order: replace it (if the customer allowed it) or take it off.
router.post('/store/orders/:order_id/items/:item_id/unavailable', ...act, store, can('picking.report_unavailable'), json((req) => require('../services/groceryService').itemUnavailable(k(req), req.params.order_id, req.params.item_id, req.body)));
// Sold by weight or volume: the actual amount weighed while picking (the customer pays for that, never more).
router.post('/store/orders/:order_id/items/:item_id/weight', ...act, store, can('picking.confirm_items'), json((req) => require('../services/groceryService').confirmWeight(k(req), req.params.order_id, req.params.item_id, req.body)));
router.get('/store/orders', ...auth, store, can('picking.view_tasks'), json((req) => storeService.listOrders(k(req), req.query)));
// Store orders are the kitchen's normal orders that have products: here their store ticket is confirmed, packed and made ready.
// (Payment, the bill, pickup codes and delivery are the order's, as for any order.)
router.patch('/store/orders/:order_id/status', ...act, store, can('picking.confirm_items', 'picking.complete'), json((req) => storeService.advance(k(req), req.params.order_id, req.body)));

/* ------------------------------------------------------------ programmes & cohorts */
const prog = mod('programmes');
const PROG_VIEW = access.inGroup('programmes');
router.get('/programmes', ...auth, prog, can(...PROG_VIEW), json((req) => programmeService.listProgrammes(k(req), req.query)));
router.post('/programmes', ...act, prog, can('programmes.manage'), upload.single('image'), json((req) => programmeService.createProgramme(k(req), req.body, req.file), 201));
router.get('/programmes/:programme_id', ...auth, prog, can(...PROG_VIEW), json((req) => programmeService.getProgramme(k(req), req.params.programme_id)));
router.patch('/programmes/:programme_id', ...act, prog, can('programmes.manage'), upload.single('image'), json((req) => programmeService.updateProgramme(k(req), req.params.programme_id, req.body, req.file)));
router.delete('/programmes/:programme_id', ...act, prog, can('programmes.manage'), json((req) => programmeService.removeProgramme(k(req), req.params.programme_id)));
router.get('/cohorts', ...auth, prog, can(...PROG_VIEW), json((req) => programmeService.listCohorts(k(req), req.query)));
router.post('/cohorts', ...act, prog, can('programmes.cohorts'), json((req) => programmeService.createCohort(k(req), req.body), 201));
router.get('/cohorts/:cohort_id', ...auth, prog, can(...PROG_VIEW), json((req) => programmeService.getCohort(k(req), req.params.cohort_id)));
router.patch('/cohorts/:cohort_id', ...act, prog, can('programmes.cohorts'), json((req) => programmeService.updateCohort(k(req), req.params.cohort_id, req.body)));
router.delete('/cohorts/:cohort_id', ...act, prog, can('programmes.cohorts'), json((req) => programmeService.removeCohort(k(req), req.params.cohort_id)));
router.get('/cohorts/:cohort_id/attendance', ...auth, prog, can('programmes.attendance', 'programmes.view', 'programmes.participants'), json((req) => programmeService.cohortAttendance(k(req), req.params.cohort_id, req.query)));
router.post('/cohorts/:cohort_id/attendance', ...act, prog, can('programmes.attendance'), json((req) => programmeService.recordAttendance(k(req), req.params.cohort_id, req.body)));
router.get('/programme-applications', ...auth, prog, can('programmes.applications', 'programmes.view'), json((req) => programmeService.listApplications(k(req), req.query)));
router.get('/programme-applications/:application_id', ...auth, prog, can('programmes.applications', 'programmes.view'), json((req) => programmeService.getApplication(k(req), req.params.application_id)));
router.post('/programme-applications/:application_id/decision', ...act, prog, can('programmes.applications'), json((req) => programmeService.decide(k(req), req.params.application_id, req.body)));
router.get('/participants', ...auth, prog, can('programmes.participants', 'programmes.view', 'programmes.attendance'), json((req) => programmeService.listParticipants(k(req), req.query)));
router.get('/participants/:participant_id', ...auth, prog, can('programmes.participants', 'programmes.view'), json((req) => programmeService.getParticipant(k(req), req.params.participant_id)));
router.patch('/participants/:participant_id', ...act, prog, can('programmes.participants'), json((req) => programmeService.updateParticipant(k(req), req.params.participant_id, req.body)));

/* ------------------------------------------------------------ reports: preview first */
const REPORT_VIEW = [...new Set(reportPreview.CATEGORIES.flatMap((c) => c.permissions))];
const EXPORT = ['reports.export', 'finance.export'];
const advanced = mod('advanced_reports');

const sendPdf = (res, report) => {
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', `attachment; filename="${reportExport.fileStem(report)}.pdf"`);
  reportExport.buildPdf(report).pipe(res);
};
const sendExcel = async (res, report) => {
  const buffer = await reportExport.buildExcel(report);
  res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.set('Content-Disposition', `attachment; filename="${reportExport.fileStem(report)}.xlsx"`);
  res.send(Buffer.from(buffer));
};

router.get('/reports/catalogue', ...auth, can(...REPORT_VIEW), json((req) => reportPreview.available(k(req))));
router.get('/reports/preview', ...auth, can(...REPORT_VIEW), json((req) => reportPreview.preview(k(req), req.query)));
router.get('/reports/export/pdf', ...auth, can(...EXPORT), asyncHandler(async (req, res) => sendPdf(res, await reportPreview.build(k(req), req.query))));
router.get('/reports/export/excel', ...auth, advanced, can(...EXPORT), asyncHandler(async (req, res) => sendExcel(res, await reportPreview.build(k(req), req.query))));
router.get('/reports/saved', ...auth, advanced, can('reports.saved', 'reports.historical'), json((req) => reportPreview.listSaved(k(req), req.query)));
router.post('/reports/saved', ...act, advanced, can('reports.saved'), json((req) => reportPreview.save(k(req), req.body), 201));
router.get('/reports/saved/:report_id', ...auth, advanced, can('reports.saved', 'reports.historical'), json((req) => reportPreview.getSaved(k(req), req.params.report_id)));
router.delete('/reports/saved/:report_id', ...act, advanced, can('reports.saved'), json((req) => reportPreview.removeSaved(k(req), req.params.report_id)));
router.get('/reports/saved/:report_id/pdf', ...auth, advanced, can(...EXPORT), asyncHandler(async (req, res) => sendPdf(res, (await reportPreview.getSaved(k(req), req.params.report_id)).report)));
router.get('/reports/saved/:report_id/excel', ...auth, advanced, can(...EXPORT), asyncHandler(async (req, res) => sendExcel(res, (await reportPreview.getSaved(k(req), req.params.report_id)).report)));

module.exports = router;
