const mongoose = require('mongoose');
const timestamps = require('./timestamps');

/**
 * NEARBY SERVICES: a category of services (Barbershop, Car Wash...). `key` is
 * stable: listings and templates refer to it. Seeded at start-up with the six
 * starting categories; super admins add, rename, reorder and switch them off.
 * See NEARBY_SERVICES_MENU.md.
 */
const serviceCategorySchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, trim: true, maxlength: 40 },
    name: { type: String, required: true, trim: true, maxlength: 40 },
    icon: { type: String, trim: true, maxlength: 40, default: '' },
    description: { type: String, trim: true, maxlength: 200, default: '' },
    sort: { type: Number, default: 100 },
    active: { type: Boolean, default: true },
    // Which pricing models providers may use here.
    pricing_models: { type: [String], default: undefined },
    // Whether providers may add services of their own (not from a template).
    allow_custom: { type: Boolean, default: true },
    updated_by: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
  },
  { timestamps }
);

module.exports = mongoose.model('ServiceCategory', serviceCategorySchema);
