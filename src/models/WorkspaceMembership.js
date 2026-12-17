const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const workspaceMembershipSchema = new mongoose.Schema(
  {
    identity_id: { type: mongoose.Schema.Types.ObjectId, ref: 'AccountIdentity', required: true, index: true },
    workspace_type: {
      type: String,
      enum: ['customer', 'vendor', 'driver', 'host', 'admin', 'taxi_driver'],
      required: true,
    },
    workspace_id: { type: mongoose.Schema.Types.ObjectId, required: true },
    staff_id: { type: mongoose.Schema.Types.ObjectId, ref: 'KitchenStaff', default: null },
    role: { type: String, enum: ['owner', 'admin', 'member', 'employee'], default: 'member' },
    permissions: [{ type: String, trim: true }],
    status: { type: String, enum: ['active', 'invited', 'suspended'], default: 'active' },
  },
  { timestamps }
);

workspaceMembershipSchema.index(
  { identity_id: 1, workspace_type: 1, workspace_id: 1 },
  { unique: true, name: 'identity_workspace_unique' }
);
workspaceMembershipSchema.index({ workspace_type: 1, workspace_id: 1, status: 1 });

module.exports = mongoose.model('WorkspaceMembership', workspaceMembershipSchema);
