const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;

/**
 * One kitchen's optional modules (config/kitchenModules.js). Kept apart from
 * the Vendor record so modules never touch it.
 *  - enabled / disabled: the kitchen administrator's explicit choices (a
 *    module in neither follows its default).
 *  - restricted: modules the platform does not allow for this kitchen.
 *  - settings: per-module options, e.g. { programmes: { one_active_cohort } }.
 * Turning a module off never deletes its records.
 */
const kitchenModuleStateSchema = new mongoose.Schema(
  {
    vendor_id: { type: ObjectId, ref: 'Vendor', required: true, unique: true },
    enabled: [{ type: String }],
    disabled: [{ type: String }],
    restricted: [{ type: String }],
    settings: { type: mongoose.Schema.Types.Mixed, default: {} },
    history: [
      {
        _id: false,
        key: { type: String, required: true },
        // on | off (the kitchen), restricted | allowed (the platform)
        action: { type: String, required: true },
        by: {
          type: { type: String, default: 'system' },
          id: { type: String, default: null },
          name: { type: String, default: '' },
        },
        at: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps, minimize: false }
);

module.exports = mongoose.model('KitchenModuleState', kitchenModuleStateSchema);
