const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const accountIdentitySchema = new mongoose.Schema(
  {
    phone: { type: String, trim: true, default: null },
    email: { type: String, trim: true, lowercase: true, default: null },
    customer_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', default: null },
    vendor_ids: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', default: undefined }],
    driver_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver', default: null },
    admin_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
    host_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Host', default: null },
    status: { type: String, enum: ['active', 'suspended'], default: 'active' },
  },
  { timestamps }
);

accountIdentitySchema.index(
  { phone: 1 },
  { unique: true, partialFilterExpression: { phone: { $type: 'string' } }, name: 'identity_phone_unique' }
);
accountIdentitySchema.index(
  { email: 1 },
  { unique: true, partialFilterExpression: { email: { $type: 'string' } }, name: 'identity_email_unique' }
);
accountIdentitySchema.index({ customer_id: 1 }, { sparse: true });
accountIdentitySchema.index({ host_id: 1 }, { sparse: true });

module.exports = mongoose.model('AccountIdentity', accountIdentitySchema);
