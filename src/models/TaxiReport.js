const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;

/**
 * A TAXI safety or conduct report by a passenger about a driver, or a driver
 * about a passenger. Admins review them (Taxi -> Reports).
 */
const taxiReportSchema = new mongoose.Schema(
  {
    reference: { type: String, required: true, unique: true },
    reporter_customer_id: { type: ObjectId, ref: 'Customer', required: true },
    reporter_role: { type: String, enum: ['passenger', 'driver'], required: true },
    about_customer_id: { type: ObjectId, ref: 'Customer', required: true },
    about_driver_id: { type: ObjectId, ref: 'TaxiDriver', default: null },
    booking_id: { type: ObjectId, ref: 'TaxiBooking', default: null },
    journey_id: { type: ObjectId, ref: 'TaxiJourney', default: null },
    category: {
      type: String,
      enum: ['unsafe_driving', 'harassment', 'wrong_vehicle', 'no_show', 'overcharging', 'payment', 'other'],
      required: true,
    },
    details: { type: String, required: true, trim: true },
    // Something happened that needs attention now (shown first to admins).
    urgent: { type: Boolean, default: false },
    status: { type: String, enum: ['open', 'reviewing', 'resolved'], default: 'open', index: true },
    resolution: { type: String, default: '' },
    resolved_at: { type: Date, default: null },
    resolved_by: { type: ObjectId, ref: 'Admin', default: null },
  },
  { timestamps }
);

module.exports = mongoose.model('TaxiReport', taxiReportSchema);
