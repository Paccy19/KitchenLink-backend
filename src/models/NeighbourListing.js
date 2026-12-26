const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;

/**
 * MY NEIGHBOUR nearby services: one service a person offers (a haircut, a
 * car wash...), booked and paid in the app. `category` is one of the starting
 * categories (neighbourServiceService.CATEGORIES) or 'other' with the
 * provider's own `category_name`. Opening hours are weekly, in Rwanda time;
 * the server works out the free slots from them and the bookings.
 */
const hoursSchema = new mongoose.Schema(
  {
    day: { type: Number, min: 0, max: 6, required: true }, // 0 = Sunday
    open: { type: String, required: true }, // "08:00"
    close: { type: String, required: true }, // "18:00"
  },
  { _id: false }
);

const neighbourListingSchema = new mongoose.Schema(
  {
    provider_identity_id: { type: ObjectId, ref: 'AccountIdentity', required: true, index: true },
    category: { type: String, required: true, maxlength: 40 },
    category_name: { type: String, trim: true, maxlength: 40, default: '' },
    name: { type: String, trim: true, maxlength: 60, required: true },
    description: { type: String, trim: true, maxlength: 300, default: '' },
    price_rwf: { type: Number, required: true, min: 0 },
    duration_minutes: { type: Number, required: true, min: 5 },
    location: {
      label: { type: String, trim: true, maxlength: 120, default: '' },
      lat: { type: Number, default: null },
      lng: { type: Number, default: null },
    },
    hours: { type: [hoursSchema], default: [] },
    // Service menus (NEARBY_SERVICES_MENU.md): how it is priced and what can be
    // chosen, validated by services/neighbour/serviceConfig. Without `pricing`
    // the service is FIXED at price_rwf; with it, price_rwf is the "from" price.
    pricing: { type: mongoose.Schema.Types.Mixed, default: undefined },
    // The provider's discount: { kind: 'percent' | 'amount', value, starts_on, ends_on, label } (serviceConfig.parseDiscount).
    discount: { type: mongoose.Schema.Types.Mixed, default: undefined },
    option_groups: { type: [mongoose.Schema.Types.Mixed], default: undefined },
    add_ons: { type: [mongoose.Schema.Types.Mixed], default: undefined },
    quantities: { type: [mongoose.Schema.Types.Mixed], default: undefined },
    requirements: { type: [mongoose.Schema.Types.Mixed], default: undefined },
    image_url: { type: String, default: '' },
    // Made from a template (and which version), or the provider's own service.
    template_id: { type: ObjectId, ref: 'ServiceTemplate', default: null },
    template_key: { type: String, default: '' },
    template_version: { type: Number, default: null },
    // Team members who do this service (empty: anyone on the team).
    team_member_ids: { type: [String], default: undefined },
    // A super admin's review of a custom service.
    review: {
      status: { type: String, enum: ['pending', 'kept', 'paused'], default: undefined },
      note: { type: String, default: '' },
      at: { type: Date, default: null },
    },
    status: { type: String, enum: ['draft', 'active', 'paused', 'removed'], default: 'active' },
    search: { type: String, default: '' },
    deleted_at: { type: Date, default: null },
  },
  { timestamps }
);

neighbourListingSchema.index({ status: 1, deleted_at: 1, category: 1, created_at: -1 });

module.exports = mongoose.model('NeighbourListing', neighbourListingSchema);
