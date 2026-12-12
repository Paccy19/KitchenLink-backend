const asyncHandler = require('../utils/asyncHandler');
const popularityService = require('../services/popularityService');
const adminActionLogService = require('../services/adminActionLogService');

/**
 * POST /admin/popularity/recalculate (super admin): recalculate every dish's
 * popularity score and badges now. 409 when a run is already going.
 */
const recalculate = asyncHandler(async (req, res) => {
  const result = await popularityService.recalculate({ source: `manual (admin ${req.admin._id})` });
  if (result.skipped) {
    res.status(409).json({
      error: { code: 'RECALCULATION_RUNNING', message: 'Dish popularity is being recalculated already. Try again in a few minutes.' },
    });
    return;
  }
  await adminActionLogService.record(
    req.admin,
    { action: 'popularity.recalculate', target_type: 'system', target_label: 'Dish popularity', metadata: result },
    req
  );
  res.json({ popularity: result });
});

module.exports = { recalculate };
