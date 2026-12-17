/**
 * One phone, several businesses: the vendors' phone index stops being unique.
 * Nothing is deleted or rewritten; only the index's rule changes. Idempotent
 * (run at every start). Public sign-up still refuses a phone already in use;
 * only its signed-in owner adds more businesses (POST /identity/businesses).
 */
const { Vendor } = require('../models');

module.exports = async function relaxVendorPhoneIndex() {
  const indexes = await Vendor.collection.indexes().catch(() => []);
  const unique = indexes.find((index) => index.key && index.key.phone === 1 && Object.keys(index.key).length === 1 && index.unique);
  if (!unique) return { relaxed: false };
  await Vendor.collection.dropIndex(unique.name);
  await Vendor.collection.createIndex({ phone: 1 }, { sparse: true, name: 'phone_1' });
  return { relaxed: true };
};
