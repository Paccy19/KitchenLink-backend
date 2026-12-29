const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;

const REPORT_REASONS = ['spam', 'harassment', 'scam', 'inappropriate', 'other'];

/**
 * My Neighbour: someone reported a person (and maybe one message). Admins with
 * `neighbour:read` see only what was reported (a copy of that message), never
 * the rest of the chat. Resolving is logged in the admin action log.
 */
const neighbourReportSchema = new mongoose.Schema(
  {
    reporter_identity_id: { type: ObjectId, ref: 'AccountIdentity', required: true },
    reported_identity_id: { type: ObjectId, ref: 'AccountIdentity', required: true },
    conversation_id: { type: ObjectId, ref: 'ChatConversation', default: null },
    message_id: { type: ObjectId, ref: 'ChatMessage', default: null },
    // A reported My Neighbour post (its copy is in message_snapshot, kind 'post').
    post_id: { type: ObjectId, ref: 'NeighbourPost', default: null },
    // A reported rental vehicle (its copy is in message_snapshot, kind 'vehicle').
    vehicle_id: { type: ObjectId, ref: 'RentalVehicle', default: null },
    reason: { type: String, enum: REPORT_REASONS, required: true },
    details: { type: String, trim: true, maxlength: 500, default: '' },
    // Copies made when reporting, so the admin sees what was reported.
    reported_name: { type: String, default: '' },
    reporter_name: { type: String, default: '' },
    message_snapshot: {
      type: new mongoose.Schema(
        { kind: String, body: String, attachment_name: String, created_at: Date },
        { _id: false }
      ),
      default: null,
    },
    status: { type: String, enum: ['open', 'dismissed', 'actioned'], default: 'open' },
    action: { type: String, enum: ['none', 'warned', 'restricted', null], default: null },
    restricted_until: { type: Date, default: null },
    admin_note: { type: String, trim: true, maxlength: 500, default: '' },
    resolved_by: { type: ObjectId, ref: 'Admin', default: null },
    resolved_at: { type: Date, default: null },
  },
  { timestamps }
);

neighbourReportSchema.index({ status: 1, created_at: -1 });
neighbourReportSchema.index({ reported_identity_id: 1, created_at: -1 });

module.exports = mongoose.model('NeighbourReport', neighbourReportSchema);
module.exports.REPORT_REASONS = REPORT_REASONS;
