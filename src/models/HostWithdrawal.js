const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const hostWithdrawalSchema = new mongoose.Schema(
  {
    host_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Host', required: true, index: true },
    amount_rwf: { type: Number, required: true, min: 1 },
    method: { type: String, enum: ['mobile_money', 'bank_transfer', 'cash', 'other'], required: true },
    account_name: { type: String, default: '', trim: true },
    account_number: { type: String, default: '', trim: true },
    bank_name: { type: String, default: '', trim: true },
    status: { type: String, enum: ['processing', 'completed', 'failed'], default: 'processing', index: true },
    reference: { type: String, default: '' },
    failure_reason: { type: String, default: '' },
    earning_ids: [{ type: mongoose.Schema.Types.ObjectId, ref: 'HostEarning' }],
    // Kept back from this payout: what the host owed for refunded orders they
    // were already paid for (it goes back to those businesses when paid).
    recovery_rwf: { type: Number, min: 0, default: 0 },
    recovery_earning_ids: [{ type: mongoose.Schema.Types.ObjectId, ref: 'HostEarning' }],
    processed_at: { type: Date, default: null },
  },
  { timestamps }
);

hostWithdrawalSchema.index({ host_id: 1, created_at: -1 });

module.exports = mongoose.model('HostWithdrawal', hostWithdrawalSchema);
