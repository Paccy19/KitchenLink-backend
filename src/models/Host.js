const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const hostSchema = new mongoose.Schema(
  {
    identity_id: { type: mongoose.Schema.Types.ObjectId, ref: 'AccountIdentity', required: true, unique: true, index: true },
    customer_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', default: null },
    name: { type: String, required: true, trim: true },
    phone: { type: String, required: true, trim: true, index: true },
    email: { type: String, trim: true, lowercase: true, default: null },
    profile_image_url: { type: String, default: '' },
    location: { type: String, default: '', trim: true },
    experience: { type: String, default: '', trim: true },
    social_links: [{ type: String, trim: true }],
    payout_details: {
      method: { type: String, enum: ['mobile_money', 'bank_transfer', 'cash', 'other'], default: 'mobile_money' },
      account_name: { type: String, default: '', trim: true },
      account_number: { type: String, default: '', trim: true },
      bank_name: { type: String, default: '', trim: true },
    },
    status: { type: String, enum: ['pending', 'approved', 'rejected', 'suspended'], default: 'pending', index: true },
    rejection_reason: { type: String, default: '', trim: true },
    approved_at: { type: Date, default: null },
    approved_by: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
  },
  { timestamps }
);

module.exports = mongoose.model('Host', hostSchema);
