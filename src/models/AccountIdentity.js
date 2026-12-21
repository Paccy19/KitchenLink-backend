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
    // My Neighbour (people-to-people messages). Phone, email and ids are never
    // shown: people find each other by display name or username and are
    // addressed by `handle`, a random public code.
    neighbour: {
      display_name: { type: String, trim: true, default: undefined },
      // Lower-case copy of the display name, for search.
      name_search: { type: String, default: undefined },
      username: { type: String, trim: true, lowercase: true, default: undefined },
      handle: { type: String, default: undefined },
      // Off: nobody finds this person by search (existing chats keep working).
      discoverable: { type: Boolean, default: undefined },
      show_online: { type: Boolean, default: undefined },
      last_seen_at: { type: Date, default: undefined },
      // Set by an admin after a report: no new messages until then.
      restricted_until: { type: Date, default: undefined },
      // Services this person offers (plumbing, electrician, ...): up to 5,
      // and a lower-case copy for search. Shown under "Other services".
      services: { type: [String], default: undefined },
      services_search: { type: String, default: undefined },
      // Signed up through My Neighbour (a My Neighbour account).
      joined_via_neighbour: { type: Boolean, default: undefined },
    },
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
accountIdentitySchema.index(
  { 'neighbour.username': 1 },
  { unique: true, partialFilterExpression: { 'neighbour.username': { $type: 'string' } }, name: 'neighbour_username_unique' }
);
accountIdentitySchema.index(
  { 'neighbour.handle': 1 },
  { unique: true, partialFilterExpression: { 'neighbour.handle': { $type: 'string' } }, name: 'neighbour_handle_unique' }
);
accountIdentitySchema.index({ 'neighbour.name_search': 1 }, { sparse: true });
// My Neighbour's list of everyone, most recently active first.
accountIdentitySchema.index({ 'neighbour.last_seen_at': -1 }, { sparse: true });
// "Other services": people offering a service.
accountIdentitySchema.index({ 'neighbour.services_search': 1 }, { sparse: true });
accountIdentitySchema.index({ host_id: 1 }, { sparse: true });

module.exports = mongoose.model('AccountIdentity', accountIdentitySchema);
