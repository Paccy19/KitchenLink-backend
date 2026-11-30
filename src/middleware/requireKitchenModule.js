const moduleService = require('../services/kitchen/moduleService');

/**
 * Use after `requireVendorAuth`: refuses the request with 403 MODULE_DISABLED
 * when the kitchen has the module off (or the platform doesn't allow it).
 * The routes keep working for history once the module is back on: nothing
 * is deleted when it is turned off.
 */
const requireKitchenModule = (key) => {
  const middleware = async (req, res, next) => {
    try {
      await moduleService.assertActive(req.kitchenAccess?.vendorId, key);
      next();
    } catch (error) {
      next(error);
    }
  };
  // Read by config/routeAccess.js consumers (the website hides what is off).
  middleware.kitchenModule = key;
  return middleware;
};

module.exports = requireKitchenModule;
