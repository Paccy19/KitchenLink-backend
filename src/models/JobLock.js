const mongoose = require('mongoose');

/**
 * A lock that lets only one copy of a background job run at a time, across
 * every server instance (and a start-up run overlapping a timer run). The
 * `_id` is the job's name. A lock past `expires_at` is free again, so a run
 * that crashed can't block the job forever (see utils/jobLock.js).
 */
const jobLockSchema = new mongoose.Schema(
  {
    _id: { type: String },
    holder: { type: String, required: true },
    acquired_at: { type: Date, required: true },
    expires_at: { type: Date, required: true },
  },
  { versionKey: false }
);

module.exports = mongoose.model('JobLock', jobLockSchema);
