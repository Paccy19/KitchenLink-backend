const { legacyNationwideEnabled } = require('../config/vendorTypes');

/**
 * Records every kitchen's nationwide consent status where none is recorded
 * yet, from the rule that applied before consent existed (an admin's switch,
 * else on for Caterers):
 * - on  -> legacy_unconfirmed: stays on, flagged until the kitchen confirms or
 *          withdraws (nobody is switched off silently, and no consent is assumed);
 * - off -> not_given.
 * Freezing the status also means a later type change no longer switches
 * nationwide on or off by itself. Safe to run again: recorded kitchens are
 * left alone. Runs at every server start. Returns the counts.
 */
async function recordNationwideConsent(db, { log = console.log } = {}) {
  const vendors = db.collection('vendors');
  const rows = await vendors
    .find(
      { $or: [{ 'nationwide.consent.status': null }, { 'nationwide.consent.status': { $exists: false } }] },
      { projection: { vendor_type: 1, nationwide: 1, name: 1 } }
    )
    .toArray();
  const counts = { legacy_unconfirmed: 0, not_given: 0 };
  for (const row of rows) {
    const status = legacyNationwideEnabled(row) ? 'legacy_unconfirmed' : 'not_given';
    // Only if still unrecorded: a kitchen answering at the same moment wins.
    const { modifiedCount } = await vendors.updateOne(
      { _id: row._id, $or: [{ 'nationwide.consent.status': null }, { 'nationwide.consent.status': { $exists: false } }] },
      { $set: { 'nationwide.consent.status': status, 'nationwide.consent.at': new Date(), 'nationwide.consent.by': { type: 'system', id: null, name: 'Recorded from the setting before consent' } } }
    );
    if (!modifiedCount) continue;
    counts[status] += 1;
    if (status === 'legacy_unconfirmed') log(`  vendor ${row._id}: nationwide on without recorded consent, flagged for review`);
  }
  return counts;
}

module.exports = recordNationwideConsent;
