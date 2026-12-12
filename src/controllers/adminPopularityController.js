/**
 * Admin endpoint to run the dish popularity recalculation on demand
 * (it also runs on a schedule: services/popularityService.js).
 */
const asyncHandler = require('../utils/asyncHandler');
const ApiError = require('../utils/ApiError');
const popularityService = require('../services/popularityService');
const adminActionLogService = require('../services/adminActionLogService');

/**
 * POST /admin/popularity/recalculate (super admin): recalculates every dish's
 * popularity score and badges now, and records it in the admin action log.
 * 409 RECALCULATION_RUNNING when a run is already going.
 */
const recalculate = asyncHandler(async (req, res) => {
  const result = await popularityService.recalculate({ source: `manual (admin ${req.admin._id})` });
  if (result.skipped) {
    throw ApiError.conflict('Dish popularity is being recalculated already. Try again in a few minutes.', 'RECALCULATION_RUNNING');
  }
  await adminActionLogService.record(
    req.admin,
    { action: 'popularity.recalculate', target_type: 'system', target_label: 'Dish popularity', metadata: result },
    req
  );
  res.json({ popularity: result });
});

module.exports = { recalculate };
