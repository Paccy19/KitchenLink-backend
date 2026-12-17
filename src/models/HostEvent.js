const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const hostEventSchema = new mongoose.Schema(
  {
    host_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Host', required: true, index: true },
    vendor_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true, index: true },
    partnership_id: { type: mongoose.Schema.Types.ObjectId, ref: 'HostPartnership', required: true, index: true },
    title: { type: String, required: true, trim: true },
    description: { type: String, default: '', trim: true },
    scheduled_for: { type: Date, required: true },
    expected_attendance: { type: Number, min: 1, required: true },
    actual_attendance: { type: Number, min: 0, default: null },
    compensation_snapshot: {
      type: { type: String, enum: ['fixed', 'attendance', 'percent', 'none'], default: 'none' },
      amount: { type: Number, min: 0, default: 0 },
    },
    status: {
      type: String,
      enum: ['proposed', 'pending_restaurant_approval', 'approved', 'scheduled', 'completed_pending_verification', 'verified', 'cancelled', 'disputed'],
      default: 'proposed',
      index: true,
    },
    restaurant_approved_at: { type: Date, default: null },
    completion_reported_at: { type: Date, default: null },
    verified_at: { type: Date, default: null },
    verified_by: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
  },
  { timestamps }
);

hostEventSchema.index({ host_id: 1, status: 1, scheduled_for: 1 });
hostEventSchema.index({ vendor_id: 1, status: 1, scheduled_for: 1 });

module.exports = mongoose.model('HostEvent', hostEventSchema);
