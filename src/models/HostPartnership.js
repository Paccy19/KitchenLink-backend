const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const commissionTermsSchema = new mongoose.Schema(
  {
    referral_type: { type: String, enum: ['percent', 'fixed'], default: 'percent' },
    referral_amount: { type: Number, min: 0, default: 0 },
    event_type: { type: String, enum: ['fixed', 'attendance', 'percent', 'none'], default: 'none' },
    event_amount: { type: Number, min: 0, default: 0 },
    attendance_amount: { type: Number, min: 0, default: 0 },
  },
  { _id: false }
);

const hostPartnershipSchema = new mongoose.Schema(
  {
    host_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Host', required: true, index: true },
    vendor_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true, index: true },
    status: {
      type: String,
      enum: ['pending_host', 'pending_vendor', 'active', 'rejected', 'cancelled', 'suspended'],
      default: 'pending_host',
      index: true,
    },
    initiated_by: { type: String, enum: ['host', 'vendor'], required: true },
    terms: { type: commissionTermsSchema, default: () => ({}) },
    start_at: { type: Date, default: null },
    end_at: { type: Date, default: null },
    host_accepted_at: { type: Date, default: null },
    vendor_accepted_at: { type: Date, default: null },
    terms_history: [
      {
        _id: false,
        terms: commissionTermsSchema,
        changed_at: { type: Date, required: true },
        changed_by: { type: String, enum: ['host', 'vendor', 'admin', 'system'], required: true },
        reason: { type: String, default: '' },
      },
    ],
  },
  { timestamps }
);

hostPartnershipSchema.index({ host_id: 1, vendor_id: 1, status: 1 });
hostPartnershipSchema.index({ host_id: 1, vendor_id: 1 }, { unique: true, name: 'one_host_vendor_partnership' });

module.exports = mongoose.model('HostPartnership', hostPartnershipSchema);
