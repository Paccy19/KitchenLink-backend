const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;
const place = {
  lat: { type: Number, required: true },
  lng: { type: Number, required: true },
  address: { type: String, default: '', trim: true },
};

/**
 * A passenger looking for a ride (passenger-first matching): drivers whose
 * journeys fit are told, and may offer a seat. `origin_point` is indexed so a
 * new journey finds the requests near its route.
 */
const taxiRideRequestSchema = new mongoose.Schema(
  {
    passenger_customer_id: { type: ObjectId, ref: 'Customer', required: true, index: true },
    origin: place,
    destination: place,
    origin_point: {
      type: { type: String, enum: ['Point'], default: 'Point' },
      coordinates: { type: [Number], required: true },
    },
    // The passenger's window: they can leave from earliest_at to latest_at.
    earliest_at: { type: Date, required: true },
    latest_at: { type: Date, required: true },
    seats: { type: Number, min: 1, required: true },
    // How far the passenger will go to meet the car / from where it drops them.
    pickup_flex_m: { type: Number, min: 0, default: 1000 },
    dropoff_flex_m: { type: Number, min: 0, default: 1000 },
    note: { type: String, default: '', trim: true },
    status: { type: String, enum: ['open', 'matched', 'cancelled', 'expired'], default: 'open' },
    booking_id: { type: ObjectId, ref: 'TaxiBooking', default: null },
  },
  { timestamps }
);

taxiRideRequestSchema.index({ origin_point: '2dsphere' });
taxiRideRequestSchema.index({ status: 1, latest_at: 1 });

module.exports = mongoose.model('TaxiRideRequest', taxiRideRequestSchema);
