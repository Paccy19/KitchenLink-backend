const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;

/**
 * TAXI driver mode of a customer account (one account, both modes). Drivers
 * publish the journeys they are already making; only an approved driver
 * (identity, licence and vehicle checked by an admin) can publish.
 */
const taxiDriverSchema = new mongoose.Schema(
  {
    customer_id: { type: ObjectId, ref: 'Customer', required: true, unique: true },
    full_name: { type: String, required: true, trim: true },
    // The account's phone (verified by its sign-in code) at application time.
    phone: { type: String, required: true, trim: true },
    // Older applications only: new drivers send just the licence photo and their car.
    national_id_number: { type: String, default: '', trim: true },
    licence_number: { type: String, default: '', trim: true },
    licence_expiry: { type: Date, default: null },
    profile_photo_url: { type: String, default: '' },
    vehicle: {
      make: { type: String, required: true, trim: true },
      // The car is one field ("Toyota Corolla") in `make`; model only on older applications.
      model: { type: String, default: '', trim: true },
      colour: { type: String, default: '', trim: true },
      plate_number: { type: String, required: true, trim: true, uppercase: true },
      year: { type: Number, min: 1980, default: null },
      // Passenger seats (the driver not counted).
      seats: { type: Number, min: 1, max: 8, required: true },
      // 'car' (rides and TAXI hires), or a MOVE IN/OUT vehicle: 'rifani', 'pickup' (e.g. a Hilux), 'truck'.
      kind: { type: String, enum: ['car', 'rifani', 'pickup', 'truck'], default: 'car' },
    },
    // How they drive: 'ride' (post trips they are making, passengers book seats),
    // 'taxi' (full-time, hired on demand) or 'move' (MOVE IN/OUT with a rifani,
    // pickup or truck). Older drivers have none: a car is 'ride', others 'move'.
    service: { type: String, enum: ['ride', 'taxi', 'move', null], default: null },
    // A taxi's stage (where it waits): where it is listed when its position is old.
    stage: {
      lat: { type: Number, default: null },
      lng: { type: Number, default: null },
      address: { type: String, default: '' },
    },
    // The hire they are doing now ("In use"): set when hired (taxi, move now) or
    // when a booked move starts; cleared when it ends.
    in_use_journey_id: { type: ObjectId, ref: 'TaxiJourney', default: null },
    // On duty (TAXI, MOVE IN/OUT): switched by the driver, with their last
    // position (sent while their Drive page is open). Off duty: shown greyed, not hired.
    availability: {
      on: { type: Boolean, default: false },
      lat: { type: Number, default: null },
      lng: { type: Number, default: null },
      at: { type: Date, default: null },
    },
    // The driving licence (private files: admins only); older applications also
    // have a national ID, vehicle registration or insurance.
    verification_documents: [
      {
        _id: false,
        kind: { type: String, enum: ['licence', 'national_id', 'vehicle_registration', 'insurance', 'other'], default: 'other' },
        label: { type: String, default: '' },
        url: { type: String, required: true },
        uploaded_at: { type: Date, default: Date.now },
      },
    ],
    status: { type: String, enum: ['pending', 'approved', 'rejected', 'suspended'], default: 'pending', index: true },
    rejection_reason: { type: String, default: '' },
    reviewed_at: { type: Date, default: null },
    reviewed_by: { type: ObjectId, ref: 'Admin', default: null },
    rating_avg: { type: Number, min: 0, max: 5, default: 0 },
    rating_count: { type: Number, min: 0, default: 0 },
    completed_trips: { type: Number, min: 0, default: 0 },
    // What KitchenLink owes the driver (seat payments after its fee), minus
    // fees owed for cash rides; negative = the driver owes the platform.
    balance_rwf: { type: Number, default: 0 },
    total_earned_rwf: { type: Number, default: 0 },
    // Passengers' reports and no-shows, for trust (shown to admins).
    no_show_count: { type: Number, default: 0 },
  },
  { timestamps }
);

module.exports = mongoose.model('TaxiDriver', taxiDriverSchema);
