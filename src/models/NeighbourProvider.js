const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;

/**
 * A person's nearby-services record (one per identity): their menu settings,
 * and what they are
 * owed after the platform fee, paid out on request (Withdrawal
 * payee_type 'service_provider') once an admin records the transfer.
 */
const neighbourProviderSchema = new mongoose.Schema(
  {
    identity_id: { type: ObjectId, ref: 'AccountIdentity', required: true, unique: true },
    balance_rwf: { type: Number, default: 0 },
    total_earned_rwf: { type: Number, default: 0 },
    // The person's service menu (NEARBY_SERVICES_MENU.md): unpublished hides
    // every service; the buffer is kept free after each booking; a team lets
    // customers pick who serves them and lets two people work at once.
    menu: {
      published: { type: Boolean, default: true },
      title: { type: String, trim: true, maxlength: 60, default: '' },
      about: { type: String, trim: true, maxlength: 300, default: '' },
      buffer_minutes: { type: Number, min: 0, max: 120, default: 0 },
      team: [
        {
          _id: false,
          id: { type: String, required: true },
          name: { type: String, trim: true, maxlength: 40, required: true },
          active: { type: Boolean, default: true },
          // Days this person works (0 = Sunday); empty: every day the service is open.
          days: { type: [Number], default: [] },
        },
      ],
    },
    // Car rental: the provider's rental agreement (terms and requirements),
    // reviewed and accepted by each customer before booking.
    rental: { type: mongoose.Schema.Types.Mixed, default: undefined },
  },
  { timestamps }
);

module.exports = mongoose.model('NeighbourProvider', neighbourProviderSchema);
