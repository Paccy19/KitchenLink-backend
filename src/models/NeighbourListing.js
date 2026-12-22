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
    status: { type: String, enum: ['active', 'paused', 'removed'], default: 'active' },
    search: { type: String, default: '' },
    deleted_at: { type: Date, default: null },
  },
  { timestamps }
);

neighbourListingSchema.index({ status: 1, deleted_at: 1, category: 1, created_at: -1 });

module.exports = mongoose.model('NeighbourListing', neighbourListingSchema);
