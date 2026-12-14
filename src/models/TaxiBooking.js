const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;
const point = new mongoose.Schema({ lat: Number, lng: Number, label: { type: String, default: '' } }, { _id: false });

/**
 * One passenger's seats on a driver's journey (a journey has many). Statuses
 * and allowed changes: config in services/taxi/taxiRules.js. Seats are taken
 * from the journey when the driver accepts (`seats_held`), and given back when
 * the booking ends before the trip.
 */
const taxiBookingSchema = new mongoose.Schema(
  {
    reference: { type: String, required: true, unique: true },
    journey_id: { type: ObjectId, ref: 'TaxiJourney', required: true },
    driver_id: { type: ObjectId, ref: 'TaxiDriver', required: true },
    driver_customer_id: { type: ObjectId, ref: 'Customer', required: true, index: true },
    passenger_customer_id: { type: ObjectId, ref: 'Customer', required: true },
    // A driver's offer to a passenger's ride request.
    ride_request_id: { type: ObjectId, ref: 'TaxiRideRequest', default: null },
    // 'passenger' asked for a seat, or 'driver' offered one to a ride request.
    initiated_by: { type: String, enum: ['passenger', 'driver'], default: 'passenger' },
    // The journey's service: 'ride', 'taxi' or 'move' (for My rides' filter).
    service: { type: String, enum: ['ride', 'taxi', 'move'], default: 'ride' },
    seats: { type: Number, min: 1, required: true },
    pickup: { type: point, required: true },
    dropoff: { type: point, required: true },
    // The driver's suggestion of a better pickup point (the passenger may accept it).
    suggested_pickup: { type: point, default: null },
    // The fare, priced by the server when booking: the road distance the passenger
    // rides on the driver's route, at the delivery fee prices (per seat, and in all).
    contribution_per_seat_rwf: { type: Number, min: 0, required: true },
    contribution_rwf: { type: Number, min: 0, required: true },
    distance_m: { type: Number, min: 0, default: 0 },
    // Estimated extra distance / time for the driver to serve this passenger.
    detour_m: { type: Number, min: 0, default: 0 },
    detour_s: { type: Number, min: 0, default: 0 },
    // When the driver is expected at the pickup (from the route match).
    eta_pickup: { type: Date, default: null },
    status: {
      type: String,
      // pending_payment -> confirmed (paid) -> driver_arriving -> picked_up -> completed.
      // requested / accepted / declined / expired: older bookings only.
      enum: ['pending_payment', 'requested', 'accepted', 'confirmed', 'declined', 'cancelled', 'expired',
        'driver_arriving', 'picked_up', 'in_progress', 'completed', 'no_show', 'disputed'],
      default: 'pending_payment',
    },
    seats_held: { type: Boolean, default: false },
    // Paid in the app like any order: 'mobile_money' through KitchenLink, held until
    // the ride ends, then split driver / platform fee. ('cash': older bookings only.)
    payment_method: { type: String, enum: ['cash', 'mobile_money', null], default: null },
    payment_phone: { type: String, default: '' },
    payment_status: { type: String, enum: ['unpaid', 'pending', 'failed', 'paid', 'partly_refunded', 'refunded'], default: 'unpaid' },
    paid_rwf: { type: Number, min: 0, default: 0 },
    // Set once the money is shared out (ride done, no-show or late cancel fee).
    settled_at: { type: Date, default: null },
    driver_earning_rwf: { type: Number, default: 0 },
    platform_fee_rwf: { type: Number, default: 0 },
    // A late cancellation or no-show fee kept from the paid amount.
    fee_rwf: { type: Number, min: 0, default: 0 },
    refunded_rwf: { type: Number, min: 0, default: 0 },
    // The passenger shows this to the driver at pickup (proves the right person and car).
    pickup_code: { type: String, default: '' },
    picked_up_at: { type: Date, default: null },
    completed_at: { type: Date, default: null },
    // Ratings, one each way, after the ride.
    rating_by_passenger: { stars: { type: Number, min: 1, max: 5 }, comment: { type: String, default: '' }, at: Date },
    rating_by_driver: { stars: { type: Number, min: 1, max: 5 }, comment: { type: String, default: '' }, at: Date },
    // Messages between passenger and driver (phone numbers are hidden in messages;
    // during the trip the passenger sees the driver's number to call them).
    messages: [
      {
        from: { type: String, enum: ['passenger', 'driver', 'system'], required: true },
        body: { type: String, required: true },
        at: { type: Date, default: Date.now },
      },
    ],
    // A link the passenger shares with someone they trust (follow the ride).
    share_token: { type: String, default: undefined },
    dispute: {
      opened_by: { type: String, enum: ['passenger', 'driver', null], default: null },
      reason: { type: String, default: '' },
      opened_at: { type: Date, default: null },
      // The status before the dispute (returned when it is closed without change).
      previous_status: { type: String, default: null },
      resolution: { type: String, default: '' },
      refund_rwf: { type: Number, default: 0 },
      resolved_at: { type: Date, default: null },
      resolved_by: { type: ObjectId, ref: 'Admin', default: null },
    },
    decline_reason: { type: String, default: '' },
    cancel_reason: { type: String, default: '' },
    cancelled_by: { type: String, enum: ['passenger', 'driver', 'system', 'admin', null], default: null },
    history: [
      {
        _id: false,
        status: String,
        at: { type: Date, default: Date.now },
        by: { type: String, default: 'system' },
        note: { type: String, default: '' },
      },
    ],
  },
  { timestamps }
);

taxiBookingSchema.index({ journey_id: 1, status: 1 });
// Unique only once a link exists (bookings without one have no token).
taxiBookingSchema.index({ share_token: 1 }, { unique: true, partialFilterExpression: { share_token: { $type: 'string' } } });
taxiBookingSchema.index({ passenger_customer_id: 1, created_at: -1 });

module.exports = mongoose.model('TaxiBooking', taxiBookingSchema);
