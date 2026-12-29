const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;

/**
 * Comments on a My Neighbour post. Anyone who can see the post comments;
 * anyone can reply to a comment (one level: a reply to a reply joins the same
 * thread), the way other social apps work. The commenter or the post's author
 * deletes a comment (deleted_at; a comment's replies go with it).
 */
const neighbourPostCommentSchema = new mongoose.Schema(
  {
    post_id: { type: ObjectId, ref: 'NeighbourPost', required: true },
    author_identity_id: { type: ObjectId, ref: 'AccountIdentity', required: true },
    // Null for a comment on the post; the comment it answers for a reply.
    parent_id: { type: ObjectId, ref: 'NeighbourPostComment', default: null },
    body: { type: String, trim: true, maxlength: 500, required: true },
    status: { type: String, enum: ['active', 'removed'], default: 'active' },
    deleted_at: { type: Date, default: null },
  },
  { timestamps }
);

neighbourPostCommentSchema.index({ post_id: 1, parent_id: 1, created_at: 1 });
neighbourPostCommentSchema.index({ author_identity_id: 1, created_at: -1 });

module.exports = mongoose.model('NeighbourPostComment', neighbourPostCommentSchema);
