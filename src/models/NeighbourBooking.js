const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;

/**
 * A booking of a nearby service. The service's name, price and duration are
 * copied in when booking, so later edits never change it.
 *
 *   pending_payment → confirmed (paid) → completed (the provider enters the
 *   customer's code, or the customer says it is done)
 *   pending_payment → expired (not paid in time)
 *   confirmed → cancelled (by either side; refunds and fees by the rules)
 *
 * `slot_hold` is true while the booking keeps its time (unique per provider
 * and start time), so two people can never pay for the same slot.
 */
const neighbourBookingSchema = new mongoose.Schema(
  {
    reference: { type: String, required: true, unique: true },
    listing_id: { type: ObjectId, ref: 'NeighbourListing', required: true, index: true },
    provider_identity_id: { type: ObjectId, ref: 'AccountIdentity', required: true, index: true },
    customer_identity_id: { type: ObjectId, ref: 'AccountIdentity', required: true, index: true },
    customer_id: { type: ObjectId, ref: 'Customer', required: true, index: true },
    service: {
      name: { type: String, default: '' },
      category: { type: String, default: '' },
      category_name: { type: String, default: '' },
      location_label: { type: String, default: '' },
      lat: { type: Number, default: null },
      lng: { type: Number, default: null },
    },
    price_rwf: { type: Number, required: true, min: 0 },
    duration_minutes: { type: Number, required: true },
    starts_at: { type: Date, required: true },
    ends_at: { type: Date, required: true },
    note: { type: String, trim: true, maxlength: 300, default: '' },
    status: {
      type: String,
      enum: ['pending_payment', 'confirmed', 'completed', 'cancelled', 'expired'],
      default: 'pending_payment',
      index: true,
    },
    slot_hold: { type: Boolean, default: undefined },
    expires_at: { type: Date, default: null },
    // The customer shows this to the provider when the job is done.
    confirmation_code: { type: String, required: true },
    payment_status: {
      type: String,
      enum: ['unpaid', 'pending', 'paid', 'failed', 'refunded', 'partly_refunded'],
      default: 'unpaid',
    },
    payment_phone: { type: String, default: '' },
    paid_rwf: { type: Number, default: 0 },
    refunded_rwf: { type: Number, default: 0 },
    fee_rwf: { type: Number, default: 0 },
    provider_earning_rwf: { type: Number, default: 0 },
    platform_fee_rwf: { type: Number, default: 0 },
    settled_at: { type: Date, default: null },
    cancelled_by: { type: String, enum: ['customer', 'provider', 'admin', 'system', null], default: null },
    cancel_reason: { type: String, default: '' },
    history: [
      {
        _id: false,
        status: String,
        at: { type: Date, default: Date.now },
        by: String,
        note: String,
      },
    ],
  },
  { timestamps }
);

neighbourBookingSchema.index(
  { provider_identity_id: 1, starts_at: 1 },
  { unique: true, name: 'one_booking_per_provider_slot', partialFilterExpression: { slot_hold: true } }
);
neighbourBookingSchema.index({ provider_identity_id: 1, slot_hold: 1, starts_at: 1 });
neighbourBookingSchema.index({ customer_identity_id: 1, created_at: -1 });

module.exports = mongoose.model('NeighbourBooking', neighbourBookingSchema);
