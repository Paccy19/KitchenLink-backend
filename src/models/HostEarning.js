const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const hostEarningSchema = new mongoose.Schema(
  {
    host_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Host', required: true, index: true },
    business_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true, index: true },
    partnership_id: { type: mongoose.Schema.Types.ObjectId, ref: 'HostPartnership', default: null },
    source_id: { type: mongoose.Schema.Types.ObjectId, required: true },
    source_type: { type: String, enum: ['customer_referral', 'event_hosting', 'event_attendance'], required: true },
    amount_rwf: { type: Number, required: true, min: 0 },
    recovery_due_rwf: { type: Number, min: 0, default: 0 },
    recovered_at: { type: Date, default: null },
    // The payout that keeps this debt back (one payout at a time).
    recovery_withdrawal_id: { type: mongoose.Schema.Types.ObjectId, ref: 'HostWithdrawal', default: null },
    // How much of this earning was taken from the business's balance so far
    // (hostChargeService). The host can withdraw it once it is all taken.
    business_charge_rwf: { type: Number, min: 0, default: 0 },
    // Given back to the business (earning reversed, or recovered from the host).
    business_charge_returned_rwf: { type: Number, min: 0, default: 0 },
    last_returned_rwf: { type: Number, min: 0, default: 0 },
    currency: { type: String, enum: ['RWF'], default: 'RWF' },
    terms_snapshot: { type: mongoose.Schema.Types.Mixed, required: true },
    status: { type: String, enum: ['pending', 'approved', 'available', 'paid', 'reversed', 'disputed'], default: 'pending', index: true },
    approved_at: { type: Date, default: null },
    withdrawal_id: { type: mongoose.Schema.Types.ObjectId, ref: 'HostWithdrawal', default: null, index: true },
    payment_at: { type: Date, default: null },
    reversal: {
      reversed_at: { type: Date, default: null },
      reason: { type: String, default: '' },
      reversed_by: { type: String, enum: ['admin', 'system'], default: null },
      transaction_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Transaction', default: null },
    },
  },
  { timestamps }
);

hostEarningSchema.index(
  { source_type: 1, source_id: 1 },
  { unique: true, name: 'one_earning_per_source' }
);
hostEarningSchema.index({ host_id: 1, status: 1, created_at: -1 });

module.exports = mongoose.model('HostEarning', hostEarningSchema);
