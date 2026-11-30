const mongoose = require('mongoose');
const timestamps = require('./timestamps');

/**
 * Platform-wide module availability (one document, key 'platform'): a module
 * in `unavailable` is off for every kitchen until the platform allows it again.
 */
const platformModuleSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: 'platform', unique: true },
    unavailable: [{ type: String }],
    updated_by: { type: String, default: '' },
  },
  { timestamps }
);

module.exports = mongoose.model('PlatformModuleSettings', platformModuleSettingsSchema);
