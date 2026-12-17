const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const hostReferralCodeSchema = new mongoose.Schema(
  {
    host_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Host', required: true, index: true },
    vendor_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true, index: true },
    partnership_id: { type: mongoose.Schema.Types.ObjectId, ref: 'HostPartnership', required: true, index: true },
    // The code itself is meant to be shared publicly (messages, social media).
    code: { type: String, default: null },
    code_hash: { type: String, required: true, unique: true },
    code_prefix: { type: String, required: true, trim: true },
    campaign_id: { type: String, default: null },
    expires_at: { type: Date, required: true, index: true },
    status: { type: String, enum: ['active', 'expired', 'revoked'], default: 'active', index: true },
    redemption_count: { type: Number, min: 0, default: 0 },
    usage_limit: { type: Number, min: 1, default: null },
  },
  { timestamps }
);

hostReferralCodeSchema.index({ host_id: 1, vendor_id: 1, status: 1, expires_at: -1 });

module.exports = mongoose.model('HostReferralCode', hostReferralCodeSchema);
