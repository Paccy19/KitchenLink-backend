const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;
const actor = { type: { type: String, default: null }, id: { type: String, default: null }, name: { type: String, default: '' } };

/**
 * One enrolment: an approved applicant in one cohort. The same person can
 * have several (other cohorts, later years), matched by phone or email.
 */
const participantSchema = new mongoose.Schema(
  {
    vendor_id: { type: ObjectId, ref: 'Vendor', required: true },
    programme_id: { type: ObjectId, ref: 'Programme', required: true },
    cohort_id: { type: ObjectId, ref: 'Cohort', required: true },
    application_id: { type: ObjectId, ref: 'ProgrammeApplication', default: null },
    customer_id: { type: ObjectId, ref: 'Customer', default: null },
    full_name: { type: String, required: true, trim: true },
    email: { type: String, default: '', trim: true, lowercase: true },
    phone: { type: String, default: '', trim: true },
    location: { type: String, default: '', trim: true },
    enrolled_at: { type: Date, default: Date.now },
    // enrolled → in_progress → completed | withdrawn
    status: { type: String, enum: ['enrolled', 'in_progress', 'completed', 'withdrawn'], default: 'enrolled' },
    progress_note: { type: String, default: '', trim: true },
    progress_percent: { type: Number, min: 0, max: 100, default: 0 },
    completed_at: { type: Date, default: null },
    withdrawn_at: { type: Date, default: null },
    certificate: {
      issued: { type: Boolean, default: false },
      number: { type: String, default: '' },
      issued_at: { type: Date, default: null },
      title: { type: String, default: '' },
    },
    fee_rwf: { type: Number, min: 0, default: 0 },
    amount_paid_rwf: { type: Number, min: 0, default: 0 },
    refunded_rwf: { type: Number, min: 0, default: 0 },
    // The fee is a bill at the till (Invoice kind 'programme'); these mirror it.
    invoice_id: { type: ObjectId, ref: 'Invoice', default: null },
    history: [{ _id: false, status: String, at: { type: Date, default: Date.now }, by: actor, note: { type: String, default: '' } }],
  },
  { timestamps }
);

participantSchema.index({ vendor_id: 1, cohort_id: 1, status: 1 });
participantSchema.index({ vendor_id: 1, phone: 1 });
// One enrolment per application.
participantSchema.index({ application_id: 1 }, { unique: true, partialFilterExpression: { application_id: { $type: 'objectId' } } });

module.exports = mongoose.model('Participant', participantSchema);
