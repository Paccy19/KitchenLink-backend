const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;

/**
 * A person's earnings from nearby services (one per identity): what they are
 * owed after the platform fee, paid out on request (Withdrawal
 * payee_type 'service_provider') once an admin records the transfer.
 */
const neighbourProviderSchema = new mongoose.Schema(
  {
    identity_id: { type: ObjectId, ref: 'AccountIdentity', required: true, unique: true },
    balance_rwf: { type: Number, default: 0 },
    total_earned_rwf: { type: Number, default: 0 },
  },
  { timestamps }
);

module.exports = mongoose.model('NeighbourProvider', neighbourProviderSchema);
