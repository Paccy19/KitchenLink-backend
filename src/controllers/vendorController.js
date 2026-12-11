const asyncHandler = require('../utils/asyncHandler');
const { parseOptionalCoords, parseRequiredCoords } = require('../utils/geo');
const vendorService = require('../services/vendorService');
const homeService = require('../services/homeService');
const { parseVendorTypeFilter, parseSellerService, SERVICES } = require('../config/vendorTypes');
const vendorCategoryService = require('../services/vendorCategoryService');

/**
 * GET /vendors/types — every vendor type with its label and description, and
 * the food categories a kitchen of that type gets automatically.
 */
/**
 * GET /vendors/types?service=food|grocery|all — the business types a seller
 * can register as. Without ?service: food (what older apps expect).
 */
const getTypes = asyncHandler(async (req, res) => {
  const all = String(req.query.service || '').toLowerCase() === 'all';
  const service = all ? null : parseSellerService(req.query.service);
  res.json({ vendor_types: await vendorCategoryService.typesWithDefaults(service), services: SERVICES });
});

/**
 * GET /vendors — every active kitchen (nearby first when coordinates are
 * given). Filters: ?vendor_type=home_cook,cafe and ?category_id=….
 */
const listVendors = asyncHandler(async (req, res) => {
  const coords = parseOptionalCoords(req.query);
  res.json(
    await homeService.getAllVendors({
      coords,
      categoryId: req.query.category_id,
      category: req.query.category,
      vendorTypes: parseVendorTypeFilter(req.query),
      sort: req.query.sort === 'rating' ? 'rating' : 'distance',
      query: req.query,
    })
  );
});

const getVendor = asyncHandler(async (req, res) => {
  const coords = parseOptionalCoords(req.query);
  res.json(
    await vendorService.getStorefront(req.params.vendor_id, coords)
  );
});

const getSpecials = asyncHandler(async (req, res) => {
  const coords = parseOptionalCoords(req.query);
  res.json(await vendorService.listSpecials(coords));
});

const getDeliveryQuote = asyncHandler(async (req, res) => {
  const coords = parseRequiredCoords(req.query);
  res.json(await vendorService.getDeliveryQuote(req.params.vendor_id, coords));
});

// GET /vendors/categories — what customers browse kitchens by, with how many kitchens each has.
const getCategories = asyncHandler(async (req, res) => {
  res.json(await require('../services/browseCategoryService').categoriesWithCounts());
});

module.exports = { getTypes, getCategories, listVendors, getVendor, getSpecials, getDeliveryQuote };
