const { Router } = require('express');
const asyncHandler = require('../utils/asyncHandler');
const requireAuth = require('../middleware/requireAuth');
const rateLimit = require('../middleware/rateLimit');
const moduleService = require('../services/kitchen/moduleService');
const storeService = require('../services/kitchen/storeService');
const programmeService = require('../services/kitchen/programmeService');

/**
 * Customer and visitor side of the optional modules (mounted at the API root):
 * a kitchen's storefront and programmes, and programme applications.
 * Store products are bought through the normal cart and checkout. A kitchen with the module off answers 404 MODULE_DISABLED.
 */
const router = Router();
const json = (fn, status = 200) => asyncHandler(async (req, res) => res.status(status).json(await fn(req)));
const readLimit = rateLimit({ windowMs: 60 * 1000, max: 120 });
const applyLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 8, code: 'APPLY_RATE_LIMITED', message: 'Too many applications from this network. Please try again later.' });

/** A signed-in customer when a token is sent; a visitor otherwise. */
const optionalCustomer = (req, res, next) => (req.headers.authorization ? requireAuth(req, res, next) : next());

// Which optional modules a kitchen shows its customers (the kitchen page builds its tabs from it).
router.get('/vendors/:vendor_id/modules', readLimit, json(async (req) => {
  const states = await moduleService.statesFor(req.params.vendor_id).catch(() => ({}));
  return { store: Boolean(states.store?.active), programmes: Boolean(states.programmes?.active) };
}));

// Storefront
router.get('/vendors/:vendor_id/store', readLimit, json((req) => storeService.storefront(req.params.vendor_id, req.query)));
router.get('/vendors/:vendor_id/store/products/:product_id', readLimit, json((req) => storeService.storefrontProduct(req.params.vendor_id, req.params.product_id)));

// Buying: products go in the normal cart (POST /cart with product_id) and check out with the dishes (POST /orders/checkout).

// Programmes
router.get('/vendors/:vendor_id/programmes', readLimit, json((req) => programmeService.publicList(req.params.vendor_id)));
router.get('/vendors/:vendor_id/programmes/:programme_id', readLimit, json((req) => programmeService.publicGet(req.params.vendor_id, req.params.programme_id)));
router.post('/vendors/:vendor_id/programme-applications', applyLimit, optionalCustomer, json((req) => programmeService.apply(req.params.vendor_id, req.body, req.customer || null), 201));
router.get('/programme-applications', requireAuth, json((req) => programmeService.myApplications(req.customer)));
router.post('/programme-applications/:application_id/withdraw', requireAuth, json((req) => programmeService.withdraw(req.customer, req.params.application_id)));

module.exports = router;
