const { ChatConversation } = require('../models');

/**
 * Run at start-up, before the other chat index work (idempotent, additive).
 * My Neighbour keeps direct chats in the same collection as customer–kitchen
 * chats. Their unique index { customer_id, vendor_id, special_delivery_request_id }
 * stays, but only for chats that have a customer, so direct chats (no
 * customer) don't collide. No data changes, only the index.
 *
 * To undo: drop `one_kitchen_chat_per_pair_or_request` and `one_direct_chat_per_pair`
 * and create `{ customer_id: 1, vendor_id: 1, special_delivery_request_id: 1 }`
 * unique as `one_chat_per_pair_or_request` (only while no direct chats exist).
 */
async function migrateNeighbour() {
  const result = { replacedChatIndex: false };
  const indexes = await ChatConversation.collection.indexes().catch(() => []);
  if (indexes.some((index) => index.name === 'one_chat_per_pair_or_request')) {
    await ChatConversation.collection.dropIndex('one_chat_per_pair_or_request');
    result.replacedChatIndex = true;
  }
  await ChatConversation.createIndexes();
  // Everyone can be found: give people a My Neighbour profile (name and handle).
  result.profiles = await require('../services/neighbourService').backfillProfiles({ limit: 5000, force: true });
  return result;
}

module.exports = migrateNeighbour;
