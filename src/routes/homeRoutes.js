const { Router } = require('express');
const homeController = require('../controllers/homeController');

const router = Router();

router.get('/home/services', homeController.services);
// The adverts in a service's hero (Food, Groceries, Taxi, Marketplace), or KitchenLink's default slides.
router.get('/home/hero-adverts', require('../utils/asyncHandler')(async (req, res) => res.json(await require('../services/heroAdvertService').forService(req.query))));
// Groceries: products of every grocery shop (search or category).
router.get('/marketplace/categories', require('../utils/asyncHandler')(async (req, res) => res.json(await require('../services/marketCatalogService').publicTree())));
router.get('/marketplace/categories/:id_or_slug', require('../utils/asyncHandler')(async (req, res) => res.json(await require('../services/marketCatalogService').publicCategory(req.params.id_or_slug))));
router.get('/marketplace/products', require('../utils/asyncHandler')(async (req, res) => res.json(await require('../services/kitchen/storeService').marketplaceProducts(req.query))));
router.get('/grocery/products', require('../utils/asyncHandler')(async (req, res) => res.json(await require('../services/groceryService').searchProducts(req.query))));
router.get('/home/feed', homeController.feed);
router.get('/home/categories', homeController.categories);
router.get('/home/vendors/nearby', homeController.nearbyVendors);
router.get('/home/vendors/map', homeController.mapVendors);
router.get('/home/vendors', homeController.allVendors);
router.get('/home/dishes', homeController.dishes);
router.get('/home/search', homeController.search);

// The whole site's search (the header) or one service's (?service=food|grocery|marketplace|taxi|services).
// A signed-in customer also finds Nearby services and rental cars; any other token just searches as a guest.
const requireAuth = require('../middleware/requireAuth');
const softCustomer = (req, res, next) => {
  if (!req.headers.authorization) return next();
  return requireAuth(req, res, () => next());
};
const siteSearchLimit = require('../middleware/rateLimit')({ windowMs: 60 * 1000, max: 60, code: 'SEARCH_RATE_LIMITED', message: 'Too many searches. Please wait a moment.' });
router.get('/search', siteSearchLimit, softCustomer, require('../utils/asyncHandler')(async (req, res) => {
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);
  const coords = req.query.lat !== undefined && Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
  res.json(await require('../services/siteSearchService').search({ q: req.query.q, service: req.query.service, coords, customer: req.customer || null }));
}));

// Adverts customers pay for (3,000 RWF a week by default): ask, a super admin approves, then pay.
{
  const adverts = require('../services/heroAdvertService');
  const wrap = require('../utils/asyncHandler');
  const upload = require('../middleware/upload');
  const advertLimit = require('../middleware/rateLimit')({ windowMs: 60 * 1000, max: 20, code: 'ADVERT_RATE_LIMITED', message: 'Too many changes in a minute. Please wait a moment.' });
  router.get('/hero-adverts/terms', wrap(async (req, res) => res.json(adverts.terms())));
  router.get('/hero-adverts/mine', requireAuth, wrap(async (req, res) => res.json(await adverts.mine(req.customer))));
  router.post('/hero-adverts', requireAuth, advertLimit, upload.single('image'), wrap(async (req, res) => res.status(201).json(await adverts.submit(req.customer, req.body || {}, req.file))));
  router.delete('/hero-adverts/:id', requireAuth, advertLimit, wrap(async (req, res) => res.json(await adverts.withdraw(req.customer, req.params.id))));
  router.post('/hero-adverts/:id/pay', requireAuth, advertLimit, wrap(async (req, res) => res.json(await adverts.pay(req.customer, req.params.id, req.body || {}))));
  router.post('/hero-adverts/:id/payment/check', requireAuth, wrap(async (req, res) => res.json(await adverts.checkPayment(req.customer, req.params.id))));
}

module.exports = router;
