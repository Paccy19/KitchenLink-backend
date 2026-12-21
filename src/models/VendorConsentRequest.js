const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId, Mixed } = mongoose.Schema.Types;

/**
 * A change to a kitchen's own business settings that needs the kitchen's
 * consent (services/vendorConsentService.js): an administrator proposes it,
 * the kitchen accepts or rejects it, and only an acceptance changes the
 * kitchen. Also records a kitchen withdrawing its nationwide participation.
 *
 * Records are never deleted or rewritten: a request leaves `pending` once,
 * through a conditional update, and every step is appended to `events`.
 */
const KINDS = ['vendor_type', 'nationwide'];
const STATUSES = ['pending', 'accepted', 'rejected', 'withdrawn', 'expired'];

const actorSchema = new mongoose.Schema(
  {
    // admin | vendor (the kitchen account) | staff (a kitchen administrator) | system
    type: { type: String, enum: ['admin', 'vendor', 'staff', 'system'], required: true },
    id: { type: String, default: '' },
    name: { type: String, default: '' },
  },
  { _id: false }
);

const vendorConsentRequestSchema = new mongoose.Schema(
  {
    vendor_id: { type: ObjectId, ref: 'Vendor', required: true, index: true },
    kind: { type: String, enum: KINDS, required: true },
    // admin: proposed by an administrator; vendor: the kitchen's own act (withdrawing consent).
    origin: { type: String, enum: ['admin', 'vendor'], default: 'admin' },
    current_value: { type: Mixed, default: null },
    proposed_value: { type: Mixed, default: null },
    reason: { type: String, default: '', trim: true },
    requested_by: { type: actorSchema, required: true },
    expires_at: { type: Date, default: null },
    status: { type: String, enum: STATUSES, default: 'pending', index: true },
    // Why a request closed without an answer: cancelled (by the admin), time_limit, outdated (the setting changed meanwhile).
    closed_reason: { type: String, default: '' },
    responded_at: { type: Date, default: null },
    responded_by: { type: actorSchema, default: null },
    response_note: { type: String, default: '', trim: true },
    // The value before and after the decision (both the current value when nothing changed).
    result: {
      from: { type: Mixed, default: null },
      to: { type: Mixed, default: null },
    },
    events: [
      {
        _id: false,
        action: { type: String, required: true },
        at: { type: Date, required: true },
        by: { type: actorSchema, required: true },
        note: { type: String, default: '' },
      },
    ],
  },
  { timestamps }
);

// One open request per kitchen and setting: a second one is refused by the database itself.
vendorConsentRequestSchema.index(
  { vendor_id: 1, kind: 1 },
  { unique: true, partialFilterExpression: { status: 'pending' }, name: 'one_pending_per_vendor_kind' }
);
vendorConsentRequestSchema.index({ vendor_id: 1, created_at: -1 });
vendorConsentRequestSchema.index({ status: 1, created_at: -1 });

module.exports = mongoose.model('VendorConsentRequest', vendorConsentRequestSchema);
module.exports.KINDS = KINDS;
module.exports.STATUSES = STATUSES;
