const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;
const actor = { type: { type: String, default: null }, id: { type: String, default: null }, name: { type: String, default: '' } };

/**
 * Someone asking for a place in a cohort. Only an approval turns it into a
 * Participant; the application itself stays as the record of what was asked
 * and decided (history).
 */
const programmeApplicationSchema = new mongoose.Schema(
  {
    vendor_id: { type: ObjectId, ref: 'Vendor', required: true },
    programme_id: { type: ObjectId, ref: 'Programme', required: true },
    cohort_id: { type: ObjectId, ref: 'Cohort', required: true },
    reference: { type: String, required: true },
    customer_id: { type: ObjectId, ref: 'Customer', default: null },
    full_name: { type: String, required: true, trim: true },
    email: { type: String, default: '', trim: true, lowercase: true },
    phone: { type: String, default: '', trim: true },
    location: { type: String, default: '', trim: true },
    notes: { type: String, default: '', trim: true },
    answers: [{ _id: false, question_id: String, label: String, answer: String }],
    status: {
      type: String,
      enum: ['pending', 'under_review', 'approved', 'rejected', 'waitlisted', 'withdrawn'],
      default: 'pending',
    },
    staff_notes: { type: String, default: '', trim: true },
    fee_rwf: { type: Number, min: 0, default: 0 },
    amount_paid_rwf: { type: Number, min: 0, default: 0 },
    // The fee is a bill at the till (Invoice kind 'programme'); these mirror it.
    invoice_id: { type: ObjectId, ref: 'Invoice', default: null },
    participant_id: { type: ObjectId, ref: 'Participant', default: null },
    history: [{ _id: false, status: String, at: { type: Date, default: Date.now }, by: actor, note: { type: String, default: '' } }],
  },
  { timestamps }
);

programmeApplicationSchema.index({ vendor_id: 1, status: 1, created_at: -1 });
programmeApplicationSchema.index({ cohort_id: 1, status: 1 });
programmeApplicationSchema.index({ vendor_id: 1, reference: 1 }, { unique: true });

module.exports = mongoose.model('ProgrammeApplication', programmeApplicationSchema);
