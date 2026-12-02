const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;

/**
 * One scheduled intake of a programme ("January 2027 cohort"). A programme
 * may have several at once. `enrolled_count` only moves through conditional
 * updates (never above `capacity`), so two approvals at the same moment can
 * never over-enrol.
 */
const cohortSchema = new mongoose.Schema(
  {
    vendor_id: { type: ObjectId, ref: 'Vendor', required: true },
    programme_id: { type: ObjectId, ref: 'Programme', required: true },
    title: { type: String, required: true, trim: true },
    description: { type: String, default: '', trim: true },
    start_date: { type: Date, default: null },
    end_date: { type: Date, default: null },
    applications_open_at: { type: Date, default: null },
    applications_close_at: { type: Date, default: null },
    capacity: { type: Number, min: 1, default: null }, // null: no limit on places
    enrolled_count: { type: Number, min: 0, default: 0 },
    fee_rwf: { type: Number, min: 0, default: null },
    instructor: { type: String, default: '', trim: true },
    location: { type: String, default: '', trim: true },
    status: {
      type: String,
      enum: ['draft', 'published', 'applications_open', 'applications_closed', 'in_progress', 'completed', 'cancelled'],
      default: 'draft',
    },
    // Opened by itself when someone applied to a programme that had no cohort yet.
    auto_intake: { type: Boolean, default: false },
    // Reminder before the start already sent (never twice).
    start_reminder_sent_at: { type: Date, default: null },
    deleted_at: { type: Date, default: null },
  },
  { timestamps }
);

cohortSchema.index({ vendor_id: 1, programme_id: 1, start_date: -1 });
cohortSchema.index({ vendor_id: 1, status: 1 });

module.exports = mongoose.model('Cohort', cohortSchema);
