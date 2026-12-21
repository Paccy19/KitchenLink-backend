// Start-up: a database with the old chat index (as live today) gets the
// customer–kitchen-only index, keeps its chats, and then holds direct chats.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const h = require('../helpers/testServer');

before(h.start);
after(h.stop);

test('the old one-chat-per-pair index is replaced without touching chats', async () => {
  const { ChatConversation } = require('../../src/models');
  const migrateNeighbour = require('../../src/scripts/migrateNeighbour');
  await ChatConversation.init();
  await ChatConversation.collection.dropIndex('one_kitchen_chat_per_pair_or_request').catch(() => {});
  await ChatConversation.collection.dropIndex('one_direct_chat_per_pair').catch(() => {});
  await ChatConversation.collection.createIndex(
    { customer_id: 1, vendor_id: 1, special_delivery_request_id: 1 },
    { unique: true, name: 'one_chat_per_pair_or_request' }
  );
  const customer = new mongoose.Types.ObjectId();
  const vendor = new mongoose.Types.ObjectId();
  await ChatConversation.collection.insertOne({ customer_id: customer, vendor_id: vendor, special_delivery_request_id: null, messages_count: 2 });

  const first = await migrateNeighbour();
  assert.equal(first.replacedChatIndex, true);
  const names = (await ChatConversation.collection.indexes()).map((index) => index.name);
  assert.ok(!names.includes('one_chat_per_pair_or_request'));
  assert.ok(names.includes('one_kitchen_chat_per_pair_or_request') && names.includes('one_direct_chat_per_pair'));
  assert.equal(await ChatConversation.countDocuments({ customer_id: customer }), 1, 'the chat is kept');

  // Still one kitchen chat per pair; several direct chats now fit.
  await assert.rejects(ChatConversation.collection.insertOne({ customer_id: customer, vendor_id: vendor, special_delivery_request_id: null }), { code: 11000 });
  await ChatConversation.create({ category: 'direct', participant_key: 'a:b', members: [{ identity_id: new mongoose.Types.ObjectId() }] });
  await ChatConversation.create({ category: 'direct', participant_key: 'a:c', members: [{ identity_id: new mongoose.Types.ObjectId() }] });
  await assert.rejects(ChatConversation.create({ category: 'direct', participant_key: 'a:b' }), { code: 11000 });

  // Running it again changes nothing.
  assert.equal((await migrateNeighbour()).replacedChatIndex, false);
});
