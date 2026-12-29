const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;

/**
 * My Neighbour posts: someone needs a service and asks everyone ("I need a
 * plumber in Kimironko"), with an optional photo or short video. Anyone who
 * can help messages the person (a direct chat). Media is private
 * (`private:<file>`), served only to signed-in people. The author deletes a
 * post (deleted_at); an admin can remove one after a report (status).
 */
const neighbourPostSchema = new mongoose.Schema(
  {
    author_identity_id: { type: ObjectId, ref: 'AccountIdentity', required: true },
    body: { type: String, trim: true, maxlength: 1000, required: true },
    // Optional: the service asked for ("Plumbing"), to find posts by service.
    service: { type: String, trim: true, maxlength: 40, default: '' },
    search: { type: String, default: '' },
    media_url: { type: String, default: null },
    media_kind: { type: String, enum: ['image', 'video', null], default: null },
    media_type: { type: String, default: null },
    media_size: { type: Number, default: null },
    // Set when the author changes the text or the service ("Edited").
    edited_at: { type: Date, default: null },
    status: { type: String, enum: ['active', 'removed'], default: 'active' },
    deleted_at: { type: Date, default: null },
  },
  { timestamps }
);

neighbourPostSchema.index({ status: 1, deleted_at: 1, created_at: -1 });
neighbourPostSchema.index({ author_identity_id: 1, created_at: -1 });

module.exports = mongoose.model('NeighbourPost', neighbourPostSchema);
