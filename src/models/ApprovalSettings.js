const mongoose = require('mongoose');
const timestamps = require('./timestamps');

/**
 * Whether an admin must approve new restaurants and shops, hosts, taxi drivers,
 * vendor type changes and host events (single row keyed "primary"). Missing
 * row: config.approvals.requiredByDefault.
 */
const approvalSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, default: 'primary' },
    required: { type: Boolean, required: true },
    updated_by: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
  },
  { timestamps }
);

module.exports = mongoose.model('ApprovalSettings', approvalSettingsSchema);
