const crypto = require('crypto');
const { JobLock } = require('../models');

/**
 * Takes the named lock for `minutes`, or returns null when another run holds
 * it (and it hasn't expired). Atomic: a free or expired lock is claimed with
 * one update; a held lock makes the upsert hit the unique _id and fail.
 */
async function acquireLock(name, minutes) {
  const holder = crypto.randomUUID();
  const now = new Date();
  try {
    await JobLock.findOneAndUpdate(
      { _id: name, expires_at: { $lte: now } },
      { $set: { holder, acquired_at: now, expires_at: new Date(now.getTime() + minutes * 60 * 1000) } },
      { upsert: true, returnDocument: 'after' }
    );
    return holder;
  } catch (error) {
    if (error?.code === 11000) return null; // held by another run
    throw error;
  }
}

/** Frees the lock, only if this run still holds it. */
async function releaseLock(name, holder) {
  if (!holder) return;
  await JobLock.deleteOne({ _id: name, holder });
}

module.exports = { acquireLock, releaseLock };
