const { runInBackground } = require('../utils/background');
const { Router } = require('express');
const { escapeRegex } = require('../utils/regex');
const asyncHandler = require('../utils/asyncHandler');
const ApiError = require('../utils/ApiError');
const requireAdminAuth = require('../middleware/requireAdminAuth');
const requirePasswordChanged = require('../middleware/requirePasswordChanged');
const adminRateLimit = require('../middleware/adminRateLimit');
const requirePermission = require('../middleware/requirePermission');
const adminActionLogService = require('../services/adminActionLogService');
const { Product, Vendor } = require('../models');
const { typeCodesFor } = require('../config/vendorTypes');
const { quantityLabel } = require('../utils/productUnits');

/**
 * GROCERIES for admins: the products of grocery shops (search, see stock,
 * hide one that should not be sold, or show it again). Shops themselves are
 * managed with the other sellers (People -> Kitchens, filtered by service).
 */
const router = Router();
router.use(requireAdminAuth);
router.use(requirePasswordChanged);
router.use(adminRateLimit);
const escapeRe = (s) => escapeRegex(s).slice(0, 60);

router.get('/products', requirePermission('vendors:read'), asyncHandler(async (req, res) => {
  const shops = await Vendor.find({ vendor_type: { $in: typeCodesFor('grocery') }, deleted_at: null }).select('name').lean();
  const filter = { vendor_id: { $in: shops.map((s) => s._id) }, deleted_at: null };
  if (/^[a-f0-9]{24}$/i.test(String(req.query.shop_id || ''))) filter.vendor_id = req.query.shop_id;
  if (['draft', 'published', 'archived'].includes(req.query.status)) filter.status = req.query.status;
  if (req.query.search) filter.name = { $regex: escapeRe(req.query.search), $options: 'i' };
  const products = await Product.find(filter).sort({ updated_at: -1 }).limit(300).lean();
  const names = new Map(shops.map((s) => [String(s._id), s.name]));
  res.json({
    shops: shops.map((s) => ({ id: String(s._id), name: s.name })),
    items: products.map((p) => ({
      id: String(p._id),
      name: p.name,
      brand: p.brand || '',
      shop: { id: String(p.vendor_id), name: names.get(String(p.vendor_id)) || '' },
      status: p.status,
      price_rwf: p.price_rwf,
      step_label: quantityLabel(1, p.unit || 'piece', p.unit_amount || 1),
      stock_label: p.track_stock ? quantityLabel(p.variants?.length ? p.variants.reduce((n, v) => n + (v.stock || 0), 0) : p.stock || 0, p.unit || 'piece', p.unit_amount || 1) : 'not tracked',
      image_url: p.image_url || '',
      updated_at: p.updated_at,
    })),
  });
}));

/** PATCH /admin/grocery/products/:id { status: archived|published, reason } — hide or show again. */
router.patch('/products/:product_id', requirePermission('vendors:write'), asyncHandler(async (req, res) => {
  const status = req.body?.status;
  if (!['archived', 'published'].includes(status)) throw ApiError.badRequest('status must be archived or published.', { status: 'archived or published' });
  const reason = String(req.body?.reason || '').trim().slice(0, 300);
  if (status === 'archived' && !reason) throw ApiError.badRequest('Say why the product is hidden (the shop sees it).', { reason: 'required' });
  const product = /^[a-f0-9]{24}$/i.test(req.params.product_id) ? await Product.findOneAndUpdate({ _id: req.params.product_id, deleted_at: null }, { $set: { status } }, { returnDocument: 'after' }).lean() : null;
  if (!product) throw ApiError.notFound('Product not found.', 'PRODUCT_NOT_FOUND');
  await adminActionLogService.record(req.admin, { action: `product.${status === 'archived' ? 'hidden' : 'shown'}`, target_type: 'vendor', target_id: String(product.vendor_id), target_label: product.name, metadata: { product_id: String(product._id), reason } }, req);
  if (status === 'archived') {
    runInBackground('adminGroceryRoutes: notifyVendor', require('../services/notificationService').notifyVendor(product.vendor_id, { type: 'general', title: `"${product.name}" was hidden by KitchenLink`, body: reason, link: '/vendor-dashboard/store' }));
  }
  res.json({ id: String(product._id), status: product.status });
}));

module.exports = router;
