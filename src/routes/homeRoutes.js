const { Router } = require('express');
const homeController = require('../controllers/homeController');

const router = Router();

router.get('/home/services', homeController.services);
// Groceries: products of every grocery shop (search or category).
router.get('/marketplace/products', require('../utils/asyncHandler')(async (req, res) => res.json(await require('../services/kitchen/storeService').marketplaceProducts(req.query))));
router.get('/grocery/products', require('../utils/asyncHandler')(async (req, res) => res.json(await require('../services/groceryService').searchProducts(req.query))));
router.get('/home/feed', homeController.feed);
router.get('/home/categories', homeController.categories);
router.get('/home/vendors/nearby', homeController.nearbyVendors);
router.get('/home/vendors/map', homeController.mapVendors);
router.get('/home/vendors', homeController.allVendors);
router.get('/home/dishes', homeController.dishes);
router.get('/home/search', homeController.search);

module.exports = router;
