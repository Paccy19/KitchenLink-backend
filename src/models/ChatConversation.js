const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;

/**
 * A chat between a customer and a kitchen (vendor). Two kinds:
 *  - the general chat: one ongoing conversation per customer–kitchen pair,
 *    not tied to an order (special_delivery_request_id null);
 *  - a special delivery negotiation: one per SpecialDeliveryRequest, opened
 *    when the kitchen accepts to negotiate. It is only reachable through
 *    /special-deliveries (its rules follow the request's status).
 * Messages live in ChatMessage. Support (admins) can read chats but never
 * write in them.
 *
 * My Neighbour adds a third kind, `category: 'direct'`: a private chat between
 * two people (AccountIdentity), whatever their roles. It has no customer or
 * kitchen; its people are in `members`, and `participant_key` (the two
 * identity ids, sorted) makes sure there is only one chat per pair. Admins
 * never read direct chats; they only see messages someone reported.
 * Chats without a category are customer–kitchen chats, as before.
 *
 * `category: 'group'` is a My Neighbour group: a name, its people in
 * `members` (no participant_key), and admins who may rename it and add or
 * remove people. Like direct chats, admins never read groups.
 */
const isDirect = function isDirect() {
  return this.category === 'direct' || this.category === 'group';
};
const memberSchema = new mongoose.Schema(
  {
    identity_id: { type: ObjectId, ref: 'AccountIdentity', required: true },
    unread_count: { type: Number, default: 0, min: 0 },
    // Read receipts: messages up to read_at were read, up to delivered_at reached their phone.
    read_at: { type: Date, default: null },
    delivered_at: { type: Date, default: null },
    archived_at: { type: Date, default: null },
    typing_until: { type: Date, default: null },
  },
  { _id: false }
);
const chatConversationSchema = new mongoose.Schema(
  {
    category: { type: String, enum: ['direct', 'group'], default: undefined },
    // Groups only.
    group: {
      type: new mongoose.Schema(
        {
          name: { type: String, trim: true, maxlength: 60, required: true },
          description: { type: String, trim: true, maxlength: 300, default: '' },
          created_by: { type: ObjectId, ref: 'AccountIdentity', required: true },
          admins: { type: [ObjectId], default: [] },
        },
        { _id: false }
      ),
      default: undefined,
    },
    customer_id: { type: ObjectId, ref: 'Customer', required() { return !isDirect.call(this); }, default: undefined },
    vendor_id: { type: ObjectId, ref: 'Vendor', required() { return !isDirect.call(this); }, default: undefined },
    special_delivery_request_id: { type: ObjectId, ref: 'SpecialDeliveryRequest', default: null },
    // Preview for the conversation lists.
    last_message_at: { type: Date, default: null },
    last_message_preview: { type: String, default: '' },
    last_message_role: { type: String, enum: ['customer', 'vendor', 'system', 'member', null], default: null },
    // Direct chats only.
    participant_key: { type: String, default: undefined },
    members: { type: [memberSchema], default: undefined },
    last_message_identity_id: { type: ObjectId, default: undefined },
    // How many messages each side has not read yet.
    unread_by_customer: { type: Number, default: 0, min: 0 },
    unread_by_vendor: { type: Number, default: 0, min: 0 },
    // When each side last read the chat (read receipts on messages).
    customer_read_at: { type: Date, default: null },
    vendor_read_at: { type: Date, default: null },
    messages_count: { type: Number, default: 0, min: 0 },
  },
  { timestamps }
);

// One general chat per customer–kitchen pair (request id null) and one chat
// per request. Only customer–kitchen chats count (direct chats have no
// customer); start-up replaces the older index of the same keys
// (scripts/migrateNeighbour.js).
chatConversationSchema.index(
  { customer_id: 1, vendor_id: 1, special_delivery_request_id: 1 },
  { unique: true, partialFilterExpression: { customer_id: { $type: 'objectId' } }, name: 'one_kitchen_chat_per_pair_or_request' }
);
// One direct chat per pair of people.
chatConversationSchema.index(
  { participant_key: 1 },
  { unique: true, partialFilterExpression: { participant_key: { $type: 'string' } }, name: 'one_direct_chat_per_pair' }
);
chatConversationSchema.index({ 'members.identity_id': 1, last_message_at: -1 }, { sparse: true });
chatConversationSchema.index({ customer_id: 1, last_message_at: -1 });
chatConversationSchema.index({ vendor_id: 1, last_message_at: -1 });
chatConversationSchema.index({ last_message_at: -1 });

module.exports = mongoose.model('ChatConversation', chatConversationSchema);
