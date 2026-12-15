const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;

const place = {
  lat: { type: Number, required: true },
  lng: { type: Number, required: true },
  address: { type: String, default: '', trim: true },
};
const stop = new mongoose.Schema({ lat: Number, lng: Number, label: { type: String, default: '' } }, { _id: false });

/**
 * A trip a driver is already making, with free seats for passengers going
 * the same way. `route_line` (GeoJSON, 2dsphere) is the road route, so a
 * passenger's pickup is matched by its distance to the route, not to the start.
 */
const taxiJourneySchema = new mongoose.Schema(
  {
    reference: { type: String, required: true, unique: true },
    driver_id: { type: ObjectId, ref: 'TaxiDriver', required: true },
    driver_customer_id: { type: ObjectId, ref: 'Customer', required: true, index: true },
    // 'ride' (a trip the driver posted, seats for anyone going that way), or a
    // hire: 'taxi' (a car) or 'move' (a rifani, pickup or truck), made for one
    // customer who picked this driver. Older journeys have no value: rides.
    service: { type: String, enum: ['ride', 'taxi', 'move'], default: 'ride' },
    vehicle_kind: { type: String, default: 'car' },
    // MOVE IN/OUT only: booked for a date (else "now"), loaders, what is moved, and
    // when the driver accepted the job (a move waits for the driver's yes).
    move: {
      scheduled: { type: Boolean, default: false },
      loaders: { type: Number, min: 0, default: 0 },
      loaders_rwf: { type: Number, min: 0, default: 0 },
      items: { type: String, default: '' },
      items_photo_url: { type: String, default: '' },
      accepted_at: { type: Date, default: null },
    },
    origin: place,
    destination: place,
    route_line: {
      type: { type: String, enum: ['LineString'], default: 'LineString' },
      coordinates: { type: [[Number]], required: true },
    },
    route_distance_m: { type: Number, min: 0, required: true },
    route_duration_s: { type: Number, min: 0, required: true },
    // 'google' | 'osrm' | 'straight' (no routing service answered).
    route_source: { type: String, default: 'osrm' },
    departure_at: { type: Date, required: true },
    // 'immediate' (leaving now) or 'scheduled'.
    mode: { type: String, enum: ['immediate', 'scheduled'], default: 'scheduled' },
    seats_total: { type: Number, min: 1, required: true },
    // Taken atomically when a driver accepts a seat request (never below 0).
    seats_available: { type: Number, min: 0, required: true },
    vehicle: {
      make: String,
      model: String,
      colour: String,
      plate_number: String,
    },
    // Older journeys only (before fares were priced by distance): stops, a detour
    // allowance and the driver's own price per seat. New journeys leave them empty.
    pickup_points: { type: [stop], default: [] },
    dropoff_points: { type: [stop], default: [] },
    max_detour_m: { type: Number, min: 0, default: 0 },
    detour_used_m: { type: Number, min: 0, default: 0 },
    contribution_rwf: { type: Number, min: 0, default: null },
    notes: { type: String, default: '', trim: true },
    status: { type: String, enum: ['draft', 'published', 'in_progress', 'completed', 'cancelled'], default: 'draft' },
    published_at: { type: Date, default: null },
    started_at: { type: Date, default: null },
    completed_at: { type: Date, default: null },
    // The driver's position during the trip (from their phone), for passengers' tracking.
    driver_location: {
      lat: { type: Number, default: null },
      lng: { type: Number, default: null },
      at: { type: Date, default: null },
    },
    cancelled_at: { type: Date, default: null },
    cancel_reason: { type: String, default: '' },
    history: [
      {
        _id: false,
        status: String,
        at: { type: Date, default: Date.now },
        note: { type: String, default: '' },
      },
    ],
  },
  { timestamps }
);

taxiJourneySchema.index({ route_line: '2dsphere' });
taxiJourneySchema.index({ status: 1, departure_at: 1 });
taxiJourneySchema.index({ driver_customer_id: 1, departure_at: -1 });

module.exports = mongoose.model('TaxiJourney', taxiJourneySchema);
