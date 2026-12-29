const mongoose = require('mongoose');
const timestamps = require('./timestamps');

/**
 * NEARBY SERVICES platform switches (one document, key 'primary'): what
 * providers may use. Super admins change them.
 */
const serviceCatalogSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: 'primary', unique: true },
    custom_services: { type: Boolean, default: true },
    quotations: { type: Boolean, default: true },
    multi_service: { type: Boolean, default: true },
    teams: { type: Boolean, default: true },
    // Providers may put a discount on a service (off: running discounts stop applying).
    discounts: { type: Boolean, default: true },
    // Car rental is offered (off: no browsing, listing or new rentals).
    car_rental: { type: Boolean, default: true },
    // New vehicles wait for KitchenLink's approval before customers see them.
    car_rental_review: { type: Boolean, default: false },
    // Prices also shown in these currencies (display only: money stays RWF).
    currencies: {
      type: [{ _id: false, code: String, rwf_per_unit: Number, active: { type: Boolean, default: true }, updated_at: Date }],
      default: [],
    },
    updated_by: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
  },
  { timestamps }
);

module.exports = mongoose.model('ServiceCatalogSettings', serviceCatalogSettingsSchema);
