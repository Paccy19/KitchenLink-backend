const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;

/**
 * My Neighbour: one person blocked another. Neither can message the other,
 * and the blocked person no longer finds the blocker by search. Removing the
 * row (unblock) undoes it.
 */
const neighbourBlockSchema = new mongoose.Schema(
  {
    blocker_identity_id: { type: ObjectId, ref: 'AccountIdentity', required: true },
    blocked_identity_id: { type: ObjectId, ref: 'AccountIdentity', required: true },
  },
  { timestamps }
);

neighbourBlockSchema.index({ blocker_identity_id: 1, blocked_identity_id: 1 }, { unique: true });
neighbourBlockSchema.index({ blocked_identity_id: 1 });

module.exports = mongoose.model('NeighbourBlock', neighbourBlockSchema);
