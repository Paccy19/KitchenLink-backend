const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;

const VEHICLE_CATEGORIES = ['sedan', 'suv', 'hatchback', 'pickup', 'van', 'minibus', 'luxury', 'coupe', 'convertible', 'other'];
const TRANSMISSIONS = ['automatic', 'manual'];
const FUELS = ['petrol', 'diesel', 'hybrid', 'electric'];
// What the provider sets; "reserved" and "rented" are worked out from bookings.
const VEHICLE_STATUSES = ['available', 'maintenance', 'inactive'];

/**
 * MY NEIGHBOUR → NEARBY SERVICES → CAR RENTAL: one vehicle of a provider's
 * fleet, with its own tariff, options, deposit and unavailable periods
 * (CAR_RENTAL.md). Rentals of it are NeighbourBookings (kind 'rental'), so
 * payment, held money, refunds, earnings and payouts are the services' ones.
 *
 * Images, tariff, extras, insurance and blocked periods are embedded (the
 * platform's convention for a listing's configuration): they only exist with
 * the vehicle.
 */
const vehicleSchema = new mongoose.Schema(
  {
    provider_identity_id: { type: ObjectId, ref: 'AccountIdentity', required: true, index: true },
    brand: { type: String, trim: true, maxlength: 40, required: true },
    model: { type: String, trim: true, maxlength: 40, required: true },
    year: { type: Number, min: 1980, max: 2100, required: true },
    category: { type: String, enum: VEHICLE_CATEGORIES, required: true },
    transmission: { type: String, enum: TRANSMISSIONS, required: true },
    fuel: { type: String, enum: FUELS, required: true },
    seats: { type: Number, min: 1, max: 60, required: true },
    // Shown to the provider, admins and the customer of a confirmed rental only.
    registration: { type: String, trim: true, maxlength: 20, required: true },
    description: { type: String, trim: true, maxlength: 1000, default: '' },
    images: [{ _id: false, id: { type: String, required: true }, url: { type: String, required: true } }],
    location: {
      label: { type: String, trim: true, maxlength: 120, default: '' },
      lat: { type: Number, default: null },
      lng: { type: Number, default: null },
    },
    // Every price is the provider's; none is assumed.
    tariff: {
      hourly_rwf: { type: Number, default: null },
      daily_rwf: { type: Number, default: null },
      weekly_rwf: { type: Number, default: null },
      monthly_rwf: { type: Number, default: null },
      // A period of the provider's own: "Weekend (48 h)".
      custom: [{ _id: false, id: String, label: String, hours: Number, price_rwf: Number }],
      min_hours: { type: Number, default: 1 },
      // The biggest percentage whose min_days the rental reaches comes off the rental charge.
      discounts: [{ _id: false, min_days: Number, percent: Number }],
    },
    options: {
      self_drive: { type: Boolean, default: true },
      chauffeur: { type: Boolean, default: false },
      chauffeur_rwf_per_day: { type: Number, default: null },
      // How the car reaches the customer: they collect it, or it is brought.
      pickup: { type: Boolean, default: true },
      delivery: { type: Boolean, default: false },
      delivery_rwf: { type: Number, default: null },
      airport: { type: Boolean, default: false },
      airport_rwf: { type: Number, default: null },
      // Kilometres included per day (null: unlimited) and the price of each one more.
      mileage_km_per_day: { type: Number, default: null },
      extra_km_rwf: { type: Number, default: null },
      insurance: [{ _id: false, id: String, name: String, description: String, rwf_per_day: Number, required: Boolean }],
      extras: [{ _id: false, id: String, name: String, price_rwf: Number, per: { type: String, enum: ['rental', 'day'] } }],
    },
    // Refundable, held with the payment, separate from the rental charges.
    deposit_rwf: { type: Number, default: 0 },
    // Kept free after each rental to clean and check the car.
    buffer_minutes: { type: Number, min: 0, max: 2880, default: 120 },
    // Off: the provider accepts each request before the customer pays.
    instant_booking: { type: Boolean, default: false },
    status: { type: String, enum: VEHICLE_STATUSES, default: 'available' },
    published: { type: Boolean, default: false },
    // Maintenance or other times the car can't be rented.
    blocked: [{ _id: false, id: String, from: Date, to: Date, reason: { type: String, enum: ['maintenance', 'unavailable'] }, note: String }],
    // KitchenLink's review: pending (a new vehicle waits for approval while the review switch is on), active, paused (with a reason).
    review: {
      status: { type: String, enum: ['active', 'pending', 'paused'], default: 'active' },
      note: { type: String, default: '' },
      at: { type: Date, default: null },
    },
    search: { type: String, default: '' },
    deleted_at: { type: Date, default: null },
  },
  { timestamps }
);

vehicleSchema.index({ published: 1, deleted_at: 1, 'review.status': 1, category: 1 });

module.exports = mongoose.model('RentalVehicle', vehicleSchema);
module.exports.VEHICLE_CATEGORIES = VEHICLE_CATEGORIES;
module.exports.TRANSMISSIONS = TRANSMISSIONS;
module.exports.FUELS = FUELS;
module.exports.VEHICLE_STATUSES = VEHICLE_STATUSES;
