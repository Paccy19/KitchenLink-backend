const asyncHandler = require('../utils/asyncHandler');
const { parseOptionalCoords, parseRequiredCoords, parseRadius } = require('../utils/geo');
const homeService = require('../services/homeService');
const searchService = require('../services/searchService');
const { parseVendorTypeFilter } = require('../config/vendorTypes');
const { parseGuestsFilter } = require('../config/eventPackages');

const feed = asyncHandler(async (req, res) => {
  const coords = parseOptionalCoords(req.query);
  res.json(await homeService.getFeed(coords, { vendorTypes: parseVendorTypeFilter(req.query) }));
});

const categories = asyncHandler(async (req, res) => {
  res.json(await homeService.getCategories());
});

const nearbyVendors = asyncHandler(async (req, res) => {
  const coords = parseRequiredCoords(req.query);
  const radiusKm = parseRadius(req.query);
  const sort = req.query.sort === 'rating' ? 'rating' : 'distance';

  res.json(
    await homeService.getNearbyVendors({
      coords,
      radiusKm,
      categoryId: req.query.category_id,
      vendorTypes: parseVendorTypeFilter(req.query),
      sort,
      query: req.query,
    })
  );
});

const mapVendors = asyncHandler(async (req, res) => {
  const coords = parseOptionalCoords(req.query);
  res.json(
    await homeService.getMapVendors({
      coords,
      categoryId: req.query.category_id,
      vendorTypes: parseVendorTypeFilter(req.query),
      eventsOnly: ['1', 'true'].includes(String(req.query.events)),
      guests: parseGuestsFilter(req.query),
    })
  );
});

const allVendors = asyncHandler(async (req, res) => {
  const coords = parseOptionalCoords(req.query);
  const sort = req.query.sort === 'rating' ? 'rating' : 'distance';
  res.json(
    await homeService.getAllVendors({
      coords,
      categoryId: req.query.category_id,
      // ?category=bakery: by main type or an active bakery department.
      category: req.query.category,
      vendorTypes: parseVendorTypeFilter(req.query),
      // ?events=1&guests=120 — kitchens whose event offer covers 120 guests (Big Event button).
      eventsOnly: ['1', 'true'].includes(String(req.query.events)),
      guests: parseGuestsFilter(req.query),
      sort,
      query: req.query,
    })
  );
});

/** GET /home/dishes?page&limit&category&sort — every dish, one page at a time. */
const dishes = asyncHandler(async (req, res) => {
  res.json(await homeService.getDishes({ query: req.query }));
});

const search = asyncHandler(async (req, res) => {
  const coords = parseOptionalCoords(req.query);
  res.json(await searchService.search({ q: req.query.q, coords, vendorTypes: parseVendorTypeFilter(req.query) }));
});

/**
 * GET /home/services — the four services on the home page, in order, with
 * whether each is open. Grocery shops count only approved, active ones.
 */
const services = asyncHandler(async (req, res) => {
  const config = require('../config');
  const { SERVICES, listedTypeCodes } = require('../config/vendorTypes');
  const { Vendor } = require('../models');
  const [groceryShops, shops] = await Promise.all([
    Vendor.countDocuments({ vendor_type: { $in: listedTypeCodes('groceries') }, is_active: true, deleted_at: null }),
    Vendor.countDocuments({ vendor_type: { $in: listedTypeCodes('marketplace') }, is_active: true, deleted_at: null }),
  ]);
  res.json({
    services: [...SERVICES.map((service) => ({
      ...service,
      available: service.code === 'taxi' ? config.services.taxiEnabled : true,
      status: service.code === 'taxi' && !config.services.taxiEnabled ? 'coming_soon' : 'open',
      ...(service.code === 'grocery' ? { seller_count: groceryShops } : {}),
    })),
      // The fourth service: products from shops and from kitchens' stores.
      { code: 'marketplace', label: 'Marketplace', seller_label: 'Shop', description: 'Products from shops and kitchen stores.', available: true, status: 'open', seller_count: shops },
    ],
  });
});

module.exports = { feed, categories, nearbyVendors, mapVendors, allVendors, dishes, search, services };
