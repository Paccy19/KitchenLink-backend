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
 * A QUOTATION service starts as a request (nothing paid, no time held):
 *   quote_requested → quoted (the provider's price, length and validity)
 *   quoted → pending_payment (the customer accepts: the time is checked and held)
 *   quote_requested | quoted → cancelled (either side) | expired (not answered
 *   or accepted in time, or the time asked for has passed)
 *
 * After booking, a provider can ask for a different total (`adjustments`):
 * nothing changes until the customer accepts; more is paid, less refunded.
 *
 * `slot_hold` is true while the booking keeps its time (unique per provider,
 * team member and start time), so two people can never pay for the same slot.
 *
 * CAR RENTAL (kind 'rental', CAR_RENTAL.md): the same booking, payment and
 * payout, for a vehicle (`vehicle_id`; `slot_member` is 'vehicle:<id>'):
 *   requested (the provider accepts or declines) → pending_payment → confirmed
 *   → active (handover, with the customer's code) → returned (return recorded;
 *   extra charges wait for the customer) → completed (rental charges to the
 *   provider, the deposit back minus agreed charges) | cancelled | expired.
 * `price_rwf` is what is paid: rental charges plus the refundable deposit
 * (`rental.charges_rwf`, `rental.deposit_rwf`).
 */
const neighbourBookingSchema = new mongoose.Schema(
  {
    reference: { type: String, required: true, unique: true },
    kind: { type: String, enum: ['service', 'rental'], default: 'service' },
    vehicle_id: { type: ObjectId, ref: 'RentalVehicle', default: null },
    // A rental's snapshot and records (vehicle, period, options, price lines,
    // agreement, handover and return).
    rental: { type: mongoose.Schema.Types.Mixed, default: undefined },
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
    // The total to pay. With service menus it is the sum of `items` minus
    // `discount_rwf`; a booking made before menus has no items.
    price_rwf: { type: Number, required: true, min: 0 },
    duration_minutes: { type: Number, required: true },
    // Snapshot of every booked service as priced at booking time
    // (services/neighbour/servicePricing): later menu edits never change it.
    items: { type: [mongoose.Schema.Types.Mixed], default: undefined },
    subtotal_rwf: { type: Number, default: null },
    discount_rwf: { type: Number, default: 0 },
    currency: { type: String, default: 'RWF' },
    // confirmed (the price is final), estimated (STARTING_FROM: the provider
    // may propose a different final price), quote (waiting for a quotation).
    price_status: { type: String, enum: ['confirmed', 'estimated', 'quote', 'quoted'], default: 'confirmed' },
    team_member: {
      id: { type: String, default: '' },
      name: { type: String, default: '' },
    },
    // Who holds the slot: '' (the provider) or a team member id. With
    // slot_hold, unique per provider, slot_member and start time.
    slot_member: { type: String, default: '' },
    // The end of the time kept free: ends_at plus the provider's buffer.
    block_end: { type: Date, default: null },
    starts_at: { type: Date, required: true },
    ends_at: { type: Date, required: true },
    note: { type: String, trim: true, maxlength: 300, default: '' },
    status: {
      type: String,
      enum: ['quote_requested', 'quoted', 'requested', 'pending_payment', 'confirmed', 'active', 'returned', 'completed', 'cancelled', 'expired'],
      default: 'pending_payment',
      index: true,
    },
    slot_hold: { type: Boolean, default: undefined },
    // A quotation: { requested_at, price_rwf, duration_minutes, message,
    // valid_until, sent_at, accepted_at }.
    quote: { type: mongoose.Schema.Types.Mixed, default: undefined },
    // Price changes asked by the provider after booking: { id, from_rwf,
    // to_rwf, reason, status: pending | awaiting_payment | accepted |
    // declined | closed, created_at, answered_at }.
    adjustments: { type: [mongoose.Schema.Types.Mixed], default: undefined },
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
  { provider_identity_id: 1, slot_member: 1, starts_at: 1 },
  { unique: true, name: 'one_booking_per_member_slot', partialFilterExpression: { slot_hold: true } }
);
neighbourBookingSchema.index({ provider_identity_id: 1, slot_hold: 1, starts_at: 1 });
neighbourBookingSchema.index({ customer_identity_id: 1, created_at: -1 });
neighbourBookingSchema.index({ vehicle_id: 1, slot_hold: 1, starts_at: 1 });

module.exports = mongoose.model('NeighbourBooking', neighbourBookingSchema);
