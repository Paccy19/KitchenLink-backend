const crypto = require('crypto');
const mongoose = require('mongoose');
const ApiError = require('../utils/ApiError');
const { escapeRegex } = require('../utils/regex');
const { parseObjectId, parseAdminListQuery } = require('../utils/adminValidators');
const { privateRef, privateFilePath } = require('../utils/uploads');
const { runInBackground } = require('../utils/background');
const {
  AccountIdentity,
  ChatConversation,
  ChatMessage,
  Complaint,
  Customer,
  Driver,
  Host,
  NeighbourBlock,
  NeighbourReport,
  TaxiBooking,
  Vendor,
} = require('../models');
const { REPORT_REASONS } = require('../models/NeighbourReport');
const identityService = require('./identityService');
const notificationService = require('./notificationService');
const adminActionLogService = require('./adminActionLogService');

/**
 * My Neighbour: people-to-people messages for everyone on KitchenLink,
 * whatever their role (customer, kitchen, delivery worker, host).
 *
 * - The person is the one-number identity (AccountIdentity); any signed-in
 *   role token works and resolves to it.
 * - Direct chats live in ChatConversation / ChatMessage (category 'direct'),
 *   next to the customer–kitchen chats, which keep working as before.
 * - The inbox also lists the person's other conversations (kitchen chats,
 *   big-event chats, taxi rides, support) with a link to where they live;
 *   those are read and answered where they always were.
 * - Phone numbers, emails and ids are never shown. People are found by
 *   display name or username and addressed by `handle`, a random code.
 * - No requests to accept: either person can start a chat at once. Blocks,
 *   admin restrictions and suspended accounts are enforced here.
 */

const MESSAGE_MAX_LENGTH = 1000;
const ONLINE_WINDOW_MS = 2 * 60 * 1000;
const TYPING_MS = 6 * 1000;
const SEEN_TOUCH_MS = 30 * 1000;
const SEARCH_LIMIT = 20;
const SEARCH_MAX_PAGES = 5; // Name searches stop after 5 pages.
// With no name typed, My Neighbour lists everyone who can be found (people
// who switched "Others can find me" off never show), most recently active
// first, so anyone can pick someone to talk to.
const DIRECTORY_MAX_PAGES = 50;
const FIRST_CONTACT_MAX = 5; // Messages before the other person replies.
const SEND_PER_MINUTE = 20;
const RESERVED_USERNAMES = new Set(['admin', 'administrator', 'support', 'kitchenlink', 'igikoni', 'system', 'help', 'moderator', 'staff', 'official']);
const USERNAME_RE = /^[a-z0-9_][a-z0-9_.]{2,19}$/;

const str = (value) => (value == null ? '' : String(value));
const now = () => new Date();
const newHandle = () => `n${crypto.randomBytes(8).toString('base64url').replace(/[^A-Za-z0-9]/g, '').slice(0, 10).toLowerCase()}`;
const searchName = (name) => str(name).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
const cleanText = (value) => str(value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
const isOnline = (identity) =>
  identity?.neighbour?.show_online !== false
  && identity?.neighbour?.last_seen_at
  && Date.now() - new Date(identity.neighbour.last_seen_at).getTime() < ONLINE_WINDOW_MS;

// Per-person send counts (one server; like the per-IP limits).
const sendBuckets = new Map();
const takeSendSlot = (identityId) => {
  const key = String(identityId);
  const t = Date.now();
  if (sendBuckets.size > 5000) {
    for (const [k, bucket] of sendBuckets) if (t - bucket.start > 60000) sendBuckets.delete(k);
  }
  let bucket = sendBuckets.get(key);
  if (!bucket || t - bucket.start > 60000) {
    bucket = { start: t, count: 0 };
    sendBuckets.set(key, bucket);
  }
  bucket.count += 1;
  return bucket.count <= SEND_PER_MINUTE;
};

/** The name people see: the personal account's name first, then the others. */
async function accountName(identity) {
  if (identity.customer_id) {
    const customer = await Customer.findById(identity.customer_id).select('name').lean();
    if (customer?.name) return customer.name;
  }
  if (identity.driver_id) {
    const driver = await Driver.findById(identity.driver_id).select('name').lean();
    if (driver?.name) return driver.name;
  }
  if (identity.host_id) {
    const host = await Host.findById(identity.host_id).select('name').lean();
    if (host?.name) return host.name;
  }
  if ((identity.vendor_ids || []).length) {
    const vendor = await Vendor.findOne({ _id: { $in: identity.vendor_ids }, deleted_at: null }).select('owner_name name').lean();
    if (vendor) return vendor.owner_name || vendor.name;
  }
  return '';
}

/** Gives an identity its My Neighbour profile the first time it is needed. */
async function ensureProfile(identity) {
  const n = identity.neighbour || {};
  const $set = {};
  if (!n.handle) $set['neighbour.handle'] = newHandle();
  if (!n.display_name) {
    const name = cleanText(await accountName(identity)).trim().slice(0, 40) || 'KitchenLink member';
    $set['neighbour.display_name'] = name;
    $set['neighbour.name_search'] = searchName(name);
  }
  if (n.discoverable === undefined || n.discoverable === null) $set['neighbour.discoverable'] = true;
  if (n.show_online === undefined || n.show_online === null) $set['neighbour.show_online'] = true;
  if (!Object.keys($set).length) return identity;
  try {
    return await AccountIdentity.findByIdAndUpdate(identity._id, { $set }, { returnDocument: 'after' }).lean();
  } catch (error) {
    if (error?.code === 11000 && $set['neighbour.handle']) {
      $set['neighbour.handle'] = newHandle();
      return AccountIdentity.findByIdAndUpdate(identity._id, { $set }, { returnDocument: 'after' }).lean();
    }
    throw error;
  }
}

let lastBackfill = 0;
/**
 * Everyone can be found, also people who never opened My Neighbour: gives a
 * profile to identities without one (a few at a time, at most every 5 seconds,
 * so someone who just signed up is found almost at once).
 */
async function backfillProfiles({ limit = 200, force = false } = {}) {
  if (!force && Date.now() - lastBackfill < 5 * 1000) return 0;
  lastBackfill = Date.now();
  const missing = await AccountIdentity.find({ status: 'active', 'neighbour.handle': { $exists: false } }).limit(limit).lean();
  for (const identity of missing) {
    await ensureProfile(identity).catch(() => null);
  }
  return missing.length;
}

const publicPerson = (identity, { online = true } = {}) => {
  if (!identity) return { handle: null, display_name: 'Deleted account', username: null, online: false, available: false };
  const n = identity.neighbour || {};
  return {
    handle: n.handle || null,
    display_name: n.display_name || 'KitchenLink member',
    username: n.username || null,
    online: online ? Boolean(isOnline(identity)) : false,
    available: identity.status === 'active',
  };
};

async function blockState(meId, otherId) {
  const rows = await NeighbourBlock.find({
    $or: [
      { blocker_identity_id: meId, blocked_identity_id: otherId },
      { blocker_identity_id: otherId, blocked_identity_id: meId },
    ],
  }).lean();
  return {
    blockedByMe: rows.some((row) => String(row.blocker_identity_id) === String(meId)),
    blockedMe: rows.some((row) => String(row.blocker_identity_id) === String(otherId)),
  };
}

const memberOf = (conversation, identityId) =>
  (conversation.members || []).find((member) => String(member.identity_id) === String(identityId)) || null;
const otherMemberOf = (conversation, identityId) =>
  (conversation.members || []).find((member) => String(member.identity_id) !== String(identityId)) || null;

const parseDate = (raw, field) => {
  if (raw === undefined || raw === null || raw === '') return null;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) throw ApiError.badRequest(`${field} must be a date.`, { [field]: 'expected an ISO date' });
  return date;
};

const attachmentPath = (conversationId, messageId) => `/neighbour/conversations/${conversationId}/messages/${messageId}/attachment`;

function serializeMessage(message, meId, other) {
  const mine = String(message.author_identity_id || '') === String(meId);
  let status = null;
  if (mine) {
    const created = new Date(message.created_at).getTime();
    if (other?.read_at && new Date(other.read_at).getTime() >= created) status = 'read';
    else if (other?.delivered_at && new Date(other.delivered_at).getTime() >= created) status = 'delivered';
    else status = 'sent';
  }
  const hasFile = message.kind === 'image' || message.kind === 'file';
  return {
    id: String(message._id),
    kind: message.kind || 'text',
    mine,
    system: message.author_role === 'system',
    body: message.body || '',
    attachment: hasFile
      ? {
          name: message.attachment_name || (message.kind === 'image' ? 'Photo' : 'File'),
          type: message.attachment_type || null,
          size: message.attachment_size || null,
          url: attachmentPath(message.conversation_id, message._id),
        }
      : null,
    created_at: message.created_at,
    status,
  };
}

function serializeDirect(conversation, meId, otherIdentity, blocks = {}) {
  const me = memberOf(conversation, meId) || {};
  return {
    id: String(conversation._id),
    category: 'direct',
    title: otherIdentity?.neighbour?.display_name || (otherIdentity ? 'KitchenLink member' : 'Deleted account'),
    with: publicPerson(otherIdentity, { online: !blocks.blockedMe && !blocks.blockedByMe }),
    last_message_at: conversation.last_message_at,
    last_message_preview: conversation.last_message_preview || '',
    last_message_mine: String(conversation.last_message_identity_id || '') === String(meId),
    unread_count: me.unread_count || 0,
    archived: Boolean(me.archived_at),
    open_url: `/neighbour?c=${conversation._id}`,
    workspace: null,
    read_only: false,
  };
}

class NeighbourService {
  /* ------------------------------ who am I ------------------------------ */

  /** The signed-in person's identity, with a profile; refreshes "last seen". */
  async context(actor) {
    const linked = await identityService.identityForActor(actor);
    let identity = await AccountIdentity.findById(linked._id).lean();
    if (!identity) throw ApiError.forbidden('Sign in again to use My Neighbour.', 'IDENTITY_NOT_LINKED');
    if (identity.status !== 'active') throw ApiError.forbidden('Your account is suspended.', 'ACCOUNT_SUSPENDED');
    identity = await ensureProfile(identity);
    const seen = identity.neighbour?.last_seen_at;
    if (!seen || Date.now() - new Date(seen).getTime() > SEEN_TOUCH_MS) {
      await AccountIdentity.updateOne({ _id: identity._id }, { $set: { 'neighbour.last_seen_at': now() } });
    }
    return identity;
  }

  serializeProfile(identity) {
    const n = identity.neighbour || {};
    return {
      handle: n.handle,
      display_name: n.display_name,
      username: n.username || null,
      discoverable: n.discoverable !== false,
      show_online: n.show_online !== false,
      restricted_until: n.restricted_until && new Date(n.restricted_until) > now() ? n.restricted_until : null,
    };
  }

  async me(actor) {
    return { profile: this.serializeProfile(await this.context(actor)) };
  }

  async updateProfile(actor, body = {}) {
    const identity = await this.context(actor);
    const $set = {};
    const $unset = {};
    if (body.display_name !== undefined) {
      const name = cleanText(body.display_name).replace(/\s+/g, ' ').trim();
      if (name.length < 2 || name.length > 40) {
        throw ApiError.badRequest('Your name must be 2 to 40 characters.', { display_name: 'expected 2-40 characters' });
      }
      if ((name.match(/\d/g) || []).length >= 7) {
        throw ApiError.badRequest('Don\'t put a phone number in your name.', { display_name: 'looks like a phone number' });
      }
      $set['neighbour.display_name'] = name;
      $set['neighbour.name_search'] = searchName(name);
    }
    if (body.username !== undefined) {
      const raw = str(body.username).trim().toLowerCase().replace(/^@/, '');
      if (!raw) {
        $unset['neighbour.username'] = 1;
      } else {
        if (!USERNAME_RE.test(raw) || raw.includes('..')) {
          throw ApiError.badRequest('Usernames are 3 to 20 letters, numbers, _ or dots.', { username: 'expected 3-20 of a-z 0-9 _ .' });
        }
        if (RESERVED_USERNAMES.has(raw) || /^\d+$/.test(raw.replace(/[_.]/g, ''))) {
          throw ApiError.badRequest('Choose another username.', { username: 'not allowed' });
        }
        $set['neighbour.username'] = raw;
      }
    }
    for (const key of ['discoverable', 'show_online']) {
      if (body[key] === undefined) continue;
      if (typeof body[key] !== 'boolean') throw ApiError.badRequest('Choose yes or no.', { [key]: 'expected true or false' });
      $set[`neighbour.${key}`] = body[key];
    }
    if (!Object.keys($set).length && !Object.keys($unset).length) return { profile: this.serializeProfile(identity) };
    try {
      const updated = await AccountIdentity.findByIdAndUpdate(
        identity._id,
        { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) },
        { returnDocument: 'after' }
      ).lean();
      return { profile: this.serializeProfile(updated) };
    } catch (error) {
      if (error?.code === 11000) throw ApiError.conflict('Someone already has this username.', 'USERNAME_TAKEN');
      throw error;
    }
  }

  /* -------------------------------- search -------------------------------- */

  async searchPeople(actor, query = {}) {
    const me = await this.context(actor);
    const q = searchName(cleanText(query.q)).replace(/^@/, '').slice(0, 40);
    const everyone = q.length === 0;
    if (!everyone && q.length < 2) throw ApiError.badRequest('Type at least 2 letters of a name.', { q: 'expected at least 2 characters' });
    const maxPages = everyone ? DIRECTORY_MAX_PAGES : SEARCH_MAX_PAGES;
    const page = Math.min(Math.max(Number.parseInt(query.page, 10) || 1, 1), maxPages);
    await backfillProfiles();

    const blocks = await NeighbourBlock.find({ $or: [{ blocker_identity_id: me._id }, { blocked_identity_id: me._id }] }).lean();
    const hidden = [me._id];
    for (const block of blocks) {
      hidden.push(String(block.blocker_identity_id) === String(me._id) ? block.blocked_identity_id : block.blocker_identity_id);
    }
    const escaped = escapeRegex(q);
    const rows = await AccountIdentity.find({
      _id: { $nin: hidden },
      status: 'active',
      'neighbour.handle': { $type: 'string' },
      'neighbour.discoverable': { $ne: false },
      ...(everyone ? {} : {
        $or: [
          { 'neighbour.name_search': { $regex: `(^| )${escaped}` } },
          { 'neighbour.username': { $regex: `^${escaped}` } },
        ],
      }),
    })
      .select('neighbour status customer_id')
      .sort(everyone ? { 'neighbour.last_seen_at': -1, 'neighbour.name_search': 1, _id: 1 } : { 'neighbour.name_search': 1, _id: 1 })
      .skip((page - 1) * SEARCH_LIMIT)
      .limit(SEARCH_LIMIT + 1)
      .lean();
    // Accounts switched off by support don't show.
    const customerIds = rows.map((row) => row.customer_id).filter(Boolean);
    const inactive = customerIds.length
      ? new Set((await Customer.find({ _id: { $in: customerIds }, is_active: false }).select('_id').lean()).map((c) => String(c._id)))
      : new Set();
    const people = rows
      .slice(0, SEARCH_LIMIT)
      .filter((row) => !row.customer_id || !inactive.has(String(row.customer_id)))
      .map((row) => publicPerson(row));
    return {
      people,
      meta: { page, limit: SEARCH_LIMIT, has_more: rows.length > SEARCH_LIMIT && page < maxPages, everyone },
    };
  }

  /* ----------------------------- conversations ----------------------------- */

  async #personByHandle(handle) {
    const value = str(handle).trim().toLowerCase().replace(/^@/, '');
    if (!value || value.length > 40) return null;
    return AccountIdentity.findOne({ $or: [{ 'neighbour.handle': value }, { 'neighbour.username': value }] }).lean();
  }

  /** Opens (or creates) the one direct chat with someone. */
  async openDirect(actor, body = {}) {
    const me = await this.context(actor);
    const other = await this.#personByHandle(body.handle);
    const notFound = () => ApiError.notFound('We couldn\'t find this person.', 'PERSON_NOT_FOUND');
    if (!other || other.status !== 'active') throw notFound();
    if (String(other._id) === String(me._id)) throw ApiError.badRequest('This is you.', { handle: 'choose someone else' });
    const blocks = await blockState(me._id, other._id);
    if (blocks.blockedMe) throw notFound();
    if (blocks.blockedByMe) throw ApiError.forbidden('You blocked this person. Unblock them to send a message.', 'NEIGHBOUR_BLOCKED');

    const key = [String(me._id), String(other._id)].sort().join(':');
    let conversation = await ChatConversation.findOne({ participant_key: key }).lean();
    if (!conversation) {
      if (other.neighbour?.discoverable === false) throw notFound();
      try {
        // Atomic: two people opening the same chat at once still get one chat.
        conversation = await ChatConversation.findOneAndUpdate(
          { participant_key: key },
          {
            $setOnInsert: {
              category: 'direct',
              participant_key: key,
              members: [{ identity_id: me._id }, { identity_id: other._id }],
            },
          },
          { upsert: true, returnDocument: 'after' }
        ).lean();
      } catch (error) {
        if (error?.code !== 11000) throw error;
        conversation = await ChatConversation.findOne({ participant_key: key }).lean();
      }
    }
    return this.#conversationFor(me, String(conversation._id), {});
  }

  async #findDirect(me, conversationId) {
    parseObjectId(conversationId, 'conversation_id');
    const conversation = await ChatConversation.findOne({
      _id: conversationId,
      category: 'direct',
      'members.identity_id': me._id,
    }).lean();
    if (!conversation) throw ApiError.notFound('Conversation not found.', 'CONVERSATION_NOT_FOUND');
    return conversation;
  }

  async getConversation(actor, conversationId, query = {}) {
    const me = await this.context(actor);
    return this.#conversationFor(me, conversationId, query);
  }

  async #conversationFor(me, conversationId, query) {
    const conversation = await this.#findDirect(me, conversationId);
    const after = parseDate(query.after, 'after');
    const before = parseDate(query.before, 'before');
    const limit = Math.min(Math.max(Number.parseInt(query.limit, 10) || 50, 1), 100);

    const filter = { conversation_id: conversation._id };
    if (after) filter.created_at = { $gt: after };
    else if (before) filter.created_at = { $lt: before };
    const rows = (await ChatMessage.find(filter).sort({ created_at: -1, _id: -1 }).limit(limit).lean()).reverse();

    // Opening the chat: everything in it reached me and I read it.
    const t = now();
    const updated = await ChatConversation.findOneAndUpdate(
      { _id: conversation._id },
      { $set: { 'members.$[me].unread_count': 0, 'members.$[me].read_at': t, 'members.$[me].delivered_at': t } },
      { arrayFilters: [{ 'me.identity_id': me._id }], returnDocument: 'after' }
    ).lean();

    const otherMember = otherMemberOf(updated, me._id);
    const otherIdentity = otherMember ? await AccountIdentity.findById(otherMember.identity_id).lean() : null;
    const blocks = otherIdentity ? await blockState(me._id, otherIdentity._id) : { blockedByMe: false, blockedMe: false };
    const restricted = me.neighbour?.restricted_until && new Date(me.neighbour.restricted_until) > t;
    let cannotSendReason = null;
    if (!otherIdentity || otherIdentity.status !== 'active') cannotSendReason = 'This person can no longer receive messages.';
    else if (blocks.blockedByMe) cannotSendReason = 'You blocked this person.';
    else if (blocks.blockedMe) cannotSendReason = 'You can\'t message this person.';
    else if (restricted) cannotSendReason = 'You can\'t send messages for now because of a report.';

    return {
      conversation: {
        ...serializeDirect(updated, me._id, otherIdentity, blocks),
        typing: Boolean(otherMember?.typing_until && new Date(otherMember.typing_until) > t) && !blocks.blockedByMe && !blocks.blockedMe,
        blocked_by_me: blocks.blockedByMe,
        can_send: !cannotSendReason,
        cannot_send_reason: cannotSendReason,
      },
      messages: rows.map((message) => serializeMessage(message, me._id, otherMember)),
      has_more_before: !after && rows.length === limit,
    };
  }

  async send(actor, conversationId, body = {}, file = null) {
    const me = await this.context(actor);
    const conversation = await this.#findDirect(me, conversationId);
    const t = now();
    if (me.neighbour?.restricted_until && new Date(me.neighbour.restricted_until) > t) {
      throw ApiError.forbidden('You can\'t send messages for now because of a report.', 'NEIGHBOUR_RESTRICTED');
    }
    const otherMember = otherMemberOf(conversation, me._id);
    const other = otherMember ? await AccountIdentity.findById(otherMember.identity_id).lean() : null;
    if (!other || other.status !== 'active') throw ApiError.forbidden('This person can no longer receive messages.', 'PERSON_UNAVAILABLE');
    const blocks = await blockState(me._id, other._id);
    if (blocks.blockedByMe) throw ApiError.forbidden('You blocked this person. Unblock them to send a message.', 'NEIGHBOUR_BLOCKED');
    if (blocks.blockedMe) throw ApiError.forbidden('You can\'t message this person.', 'NEIGHBOUR_BLOCKED');

    const text = cleanText(body.body ?? body.message).trim().replace(/\n{3,}/g, '\n\n');
    if (!file && !text) throw ApiError.badRequest('Write a message first.', { body: 'expected a non-empty message' });
    if (text.length > MESSAGE_MAX_LENGTH) {
      throw ApiError.badRequest(`Messages can be at most ${MESSAGE_MAX_LENGTH} characters.`, { body: `expected at most ${MESSAGE_MAX_LENGTH} characters` });
    }

    // Anti-spam: a per-person pace, no repeating the same text, and a few
    // messages only until a new contact replies.
    if (!takeSendSlot(me._id)) {
      throw ApiError.tooMany('You are sending messages too fast. Wait a moment and try again.', 'NEIGHBOUR_RATE_LIMITED');
    }
    const [lastMine, replied, mineCount] = await Promise.all([
      ChatMessage.find({ conversation_id: conversation._id, author_identity_id: me._id }).sort({ created_at: -1 }).limit(2).lean(),
      ChatMessage.exists({ conversation_id: conversation._id, author_identity_id: other._id }),
      ChatMessage.countDocuments({ conversation_id: conversation._id, author_identity_id: me._id }),
    ]);
    if (text && !file && lastMine.length === 2 && lastMine.every((m) => m.body === text && t - new Date(m.created_at) < 60000)) {
      throw ApiError.tooMany('You already sent this message.', 'NEIGHBOUR_DUPLICATE');
    }
    if (!replied && mineCount >= FIRST_CONTACT_MAX) {
      throw ApiError.forbidden('Wait for a reply before sending more messages.', 'NEIGHBOUR_WAIT_FOR_REPLY');
    }

    let kind = 'text';
    let attachment = {};
    if (file) {
      kind = String(file.mimetype).startsWith('image/') ? 'image' : 'file';
      const originalName = cleanText(file.originalname).replace(/[/\\]/g, '_').trim().slice(0, 100);
      attachment = {
        attachment_url: privateRef(file.filename),
        attachment_name: originalName || (kind === 'image' ? 'Photo' : 'File'),
        attachment_type: file.mimetype,
        attachment_size: file.size,
      };
    }
    const message = await ChatMessage.create({
      conversation_id: conversation._id,
      kind,
      author_role: 'member',
      author_identity_id: me._id,
      body: text,
      ...attachment,
    });
    const preview = (text || (kind === 'image' ? 'Photo' : `File: ${attachment.attachment_name}`)).slice(0, 120);
    const before = await ChatConversation.findOneAndUpdate(
      { _id: conversation._id },
      {
        $set: {
          last_message_at: message.created_at,
          last_message_preview: preview,
          last_message_role: 'member',
          last_message_identity_id: me._id,
          'members.$[me].unread_count': 0,
          'members.$[me].read_at': message.created_at,
          'members.$[me].typing_until': null,
          // A new message brings an archived chat back.
          'members.$[other].archived_at': null,
          'members.$[me].archived_at': null,
        },
        $inc: { 'members.$[other].unread_count': 1, messages_count: 1 },
      },
      { arrayFilters: [{ 'me.identity_id': me._id }, { 'other.identity_id': other._id }], returnDocument: 'before' }
    ).lean();

    // One notification per batch: only when the chat had nothing unread for them.
    if ((otherMemberOf(before, me._id)?.unread_count || 0) === 0) {
      this.#notify(other, {
        title: `New message from ${me.neighbour?.display_name || 'a neighbour'}`,
        body: 'Open My Neighbour to read it.',
        link: `/neighbour?c=${conversation._id}`,
        data: { conversation_id: String(conversation._id) },
      });
    }
    return { message: serializeMessage(message.toObject(), me._id, otherMember) };
  }

  #notify(identity, payload) {
    const note = { type: 'chat_message', ...payload };
    if (identity.customer_id) {
      runInBackground('neighbour: notify', notificationService.notifyCustomers([identity.customer_id], note));
    } else if (identity.driver_id) {
      runInBackground('neighbour: notify', notificationService.notifyDriver(identity.driver_id, note));
    } else if ((identity.vendor_ids || []).length) {
      runInBackground('neighbour: notify', notificationService.notifyVendor(identity.vendor_ids[0], note));
    }
  }

  async markRead(actor, conversationId) {
    const me = await this.context(actor);
    const conversation = await this.#findDirect(me, conversationId);
    const t = now();
    await ChatConversation.updateOne(
      { _id: conversation._id },
      { $set: { 'members.$[me].unread_count': 0, 'members.$[me].read_at': t, 'members.$[me].delivered_at': t } },
      { arrayFilters: [{ 'me.identity_id': me._id }] }
    );
    return { ok: true };
  }

  async typing(actor, conversationId) {
    const me = await this.context(actor);
    const conversation = await this.#findDirect(me, conversationId);
    await ChatConversation.updateOne(
      { _id: conversation._id },
      { $set: { 'members.$[me].typing_until': new Date(Date.now() + TYPING_MS) } },
      { arrayFilters: [{ 'me.identity_id': me._id }] }
    );
    return { ok: true };
  }

  async archive(actor, conversationId, body = {}) {
    const me = await this.context(actor);
    if (typeof body.archived !== 'boolean') throw ApiError.badRequest('Choose yes or no.', { archived: 'expected true or false' });
    const conversation = await this.#findDirect(me, conversationId);
    await ChatConversation.updateOne(
      { _id: conversation._id },
      { $set: { 'members.$[me].archived_at': body.archived ? now() : null } },
      { arrayFilters: [{ 'me.identity_id': me._id }] }
    );
    return { archived: body.archived };
  }

  /** The file of a photo or document message, for the chat's two people only. */
  async attachment(actor, conversationId, messageId) {
    const me = await this.context(actor);
    const conversation = await this.#findDirect(me, conversationId);
    parseObjectId(messageId, 'message_id');
    const message = await ChatMessage.findOne({ _id: messageId, conversation_id: conversation._id }).lean();
    const filePath = message ? privateFilePath(message.attachment_url) : null;
    if (!filePath) throw ApiError.notFound('File not found.', 'FILE_NOT_FOUND');
    return { filePath, type: message.attachment_type || 'application/octet-stream', name: message.attachment_name || 'file', kind: message.kind };
  }

  /* --------------------------------- inbox --------------------------------- */

  /** Marks every direct message sent to me as delivered (the "delivered" tick). */
  async #markDelivered(me) {
    await ChatConversation.updateMany(
      { category: 'direct', 'members.identity_id': me._id },
      { $set: { 'members.$[me].delivered_at': now() } },
      { arrayFilters: [{ 'me.identity_id': me._id }] }
    );
  }

  async unreadCount(actor) {
    const me = await this.context(actor);
    await this.#markDelivered(me);
    const [row] = await ChatConversation.aggregate([
      { $match: { category: 'direct', 'members.identity_id': me._id } },
      { $unwind: '$members' },
      { $match: { 'members.identity_id': me._id, 'members.archived_at': null } },
      { $group: { _id: null, total: { $sum: '$members.unread_count' } } },
    ]);
    return { unread_count: row?.total || 0 };
  }

  /**
   * Every conversation of this person, newest first: direct chats plus their
   * kitchen chats, big-event chats, taxi rides and support tickets.
   * `filter`: all | unread | archived; `category`: direct | order | event | taxi | support.
   */
  async inbox(actor, query = {}) {
    const me = await this.context(actor);
    await this.#markDelivered(me);
    const filter = ['all', 'unread', 'archived'].includes(query.filter) ? query.filter : 'all';
    const category = ['direct', 'order', 'event', 'taxi', 'support'].includes(query.category) ? query.category : null;
    const q = searchName(cleanText(query.q)).slice(0, 60);
    const page = Math.max(Number.parseInt(query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(Number.parseInt(query.limit, 10) || 30, 1), 50);
    const take = Math.min(page * limit, 200);
    const want = (name) => !category || category === name;

    const items = [];
    if (want('direct')) {
      const memberMatch = filter === 'archived'
        ? { identity_id: me._id, archived_at: { $ne: null } }
        : { identity_id: me._id, archived_at: null };
      const rows = await ChatConversation.find({ category: 'direct', messages_count: { $gt: 0 }, members: { $elemMatch: memberMatch } })
        .sort({ last_message_at: -1 })
        .limit(q ? 200 : take)
        .lean();
      const otherIds = rows.map((row) => otherMemberOf(row, me._id)?.identity_id).filter(Boolean);
      const others = new Map((await AccountIdentity.find({ _id: { $in: otherIds } }).lean()).map((row) => [String(row._id), row]));
      const myBlocks = new Set((await NeighbourBlock.find({ blocker_identity_id: me._id }).lean()).map((b) => String(b.blocked_identity_id)));
      const blockedMe = new Set((await NeighbourBlock.find({ blocked_identity_id: me._id }).lean()).map((b) => String(b.blocker_identity_id)));
      for (const row of rows) {
        const otherId = String(otherMemberOf(row, me._id)?.identity_id || '');
        items.push(serializeDirect(row, me._id, others.get(otherId) || null, { blockedByMe: myBlocks.has(otherId), blockedMe: blockedMe.has(otherId) }));
      }
    }
    if (filter !== 'archived') items.push(...(await this.#linkedConversations(me, { want, take })));

    let list = items;
    if (filter === 'unread') list = list.filter((item) => item.unread_count > 0);
    if (q) list = list.filter((item) => searchName(`${item.title} ${item.last_message_preview}`).includes(q));
    list.sort((a, b) => new Date(b.last_message_at || 0) - new Date(a.last_message_at || 0));
    const start = (page - 1) * limit;
    return {
      conversations: list.slice(start, start + limit),
      unread_count: items.filter((item) => item.category === 'direct' && !item.archived).reduce((sum, item) => sum + item.unread_count, 0),
      meta: { page, limit, total: list.length, has_more: start + limit < list.length },
    };
  }

  /** The person's other conversations, read-only here, with a link to where they live. */
  async #linkedConversations(me, { want, take }) {
    const out = [];
    const customerId = me.customer_id;
    const vendorIds = me.vendor_ids || [];
    const linked = (fields) => ({ unread_count: 0, archived: false, read_only: true, last_message_mine: false, with: null, ...fields });

    if ((want('order') || want('event')) && (customerId || vendorIds.length)) {
      const or = [];
      if (customerId) or.push({ customer_id: customerId });
      if (vendorIds.length) or.push({ vendor_id: { $in: vendorIds } });
      const kinds = [];
      if (want('order')) kinds.push({ special_delivery_request_id: null });
      if (want('event')) kinds.push({ special_delivery_request_id: { $ne: null } });
      const rows = await ChatConversation.find({ category: { $ne: 'direct' }, messages_count: { $gt: 0 }, $and: [{ $or: or }, { $or: kinds }] })
        .sort({ last_message_at: -1 })
        .limit(take)
        .populate('customer_id', 'name')
        .populate('vendor_id', 'name')
        .lean();
      for (const row of rows) {
        const asCustomer = customerId && String(row.customer_id?._id || row.customer_id) === String(customerId);
        const isEvent = Boolean(row.special_delivery_request_id);
        const requestId = String(row.special_delivery_request_id || '');
        out.push(linked({
          id: `kitchen-${row._id}`,
          category: isEvent ? 'event' : 'order',
          title: asCustomer ? row.vendor_id?.name || 'Kitchen' : row.customer_id?.name || 'Customer',
          last_message_at: row.last_message_at,
          last_message_preview: row.last_message_preview || '',
          last_message_mine: row.last_message_role === (asCustomer ? 'customer' : 'vendor'),
          unread_count: asCustomer ? row.unread_by_customer || 0 : row.unread_by_vendor || 0,
          workspace: asCustomer ? 'customer' : 'vendor',
          open_url: isEvent
            ? asCustomer ? `/special-deliveries/${requestId}` : `/vendor-dashboard/special-deliveries?request=${requestId}`
            : asCustomer ? `/support?tab=kitchens&chat=${row._id}` : `/vendor-dashboard/messages?chat=${row._id}`,
        }));
      }
    }

    if (want('taxi') && customerId) {
      const rides = await TaxiBooking.find({
        $or: [{ passenger_customer_id: customerId }, { driver_customer_id: customerId }],
        'messages.0': { $exists: true },
      })
        .sort({ updated_at: -1 })
        .limit(take)
        .select('reference journey_id passenger_customer_id driver_customer_id messages')
        .lean();
      for (const ride of rides) {
        const asPassenger = String(ride.passenger_customer_id) === String(customerId);
        const last = ride.messages[ride.messages.length - 1];
        out.push(linked({
          id: `taxi-${ride._id}`,
          category: 'taxi',
          title: `Ride ${ride.reference}`,
          last_message_at: last?.at || null,
          last_message_preview: str(last?.body).slice(0, 120),
          last_message_mine: last?.from === (asPassenger ? 'passenger' : 'driver'),
          workspace: 'customer',
          open_url: asPassenger ? `/taxi/bookings/${ride._id}` : `/taxi/drive/journeys/${ride.journey_id}`,
        }));
      }
    }

    if (want('support') && customerId) {
      const tickets = await Complaint.find({ 'raised_by.user_id': customerId, 'raised_by.role': 'customer' })
        .sort({ updated_at: -1 })
        .limit(Math.min(take, 50))
        .select('reference subject messages updated_at last_message_at unread_by_user')
        .lean();
      for (const ticket of tickets) {
        const last = (ticket.messages || [])[(ticket.messages || []).length - 1];
        out.push(linked({
          id: `support-${ticket._id}`,
          category: 'support',
          title: `Support: ${ticket.subject}`,
          last_message_at: ticket.last_message_at || last?.at || ticket.updated_at,
          last_message_preview: str(last?.body).slice(0, 120),
          last_message_mine: last ? last.author_role !== 'admin' : false,
          unread_count: ticket.unread_by_user ? 1 : 0,
          workspace: 'customer',
          open_url: '/support',
        }));
      }
    }
    return out;
  }

  /* ---------------------------- blocks and reports ---------------------------- */

  async listBlocked(actor) {
    const me = await this.context(actor);
    const rows = await NeighbourBlock.find({ blocker_identity_id: me._id }).sort({ created_at: -1 }).lean();
    const people = await AccountIdentity.find({ _id: { $in: rows.map((r) => r.blocked_identity_id) } }).lean();
    const byId = new Map(people.map((p) => [String(p._id), p]));
    return {
      blocked: rows
        .map((row) => byId.get(String(row.blocked_identity_id)))
        .filter(Boolean)
        .map((person) => ({ ...publicPerson(person, { online: false }), blocked_at: rows.find((r) => String(r.blocked_identity_id) === String(person._id)).created_at })),
    };
  }

  async block(actor, body = {}) {
    const me = await this.context(actor);
    const other = await this.#personByHandle(body.handle);
    if (!other) throw ApiError.notFound('We couldn\'t find this person.', 'PERSON_NOT_FOUND');
    if (String(other._id) === String(me._id)) throw ApiError.badRequest('This is you.', { handle: 'choose someone else' });
    await NeighbourBlock.updateOne(
      { blocker_identity_id: me._id, blocked_identity_id: other._id },
      { $setOnInsert: { blocker_identity_id: me._id, blocked_identity_id: other._id } },
      { upsert: true }
    ).catch((error) => {
      if (error?.code !== 11000) throw error;
    });
    return { blocked: true };
  }

  async unblock(actor, handle) {
    const me = await this.context(actor);
    const other = await this.#personByHandle(handle);
    if (other) await NeighbourBlock.deleteOne({ blocker_identity_id: me._id, blocked_identity_id: other._id });
    return { blocked: false };
  }

  async report(actor, body = {}) {
    const me = await this.context(actor);
    const other = await this.#personByHandle(body.handle);
    if (!other || String(other._id) === String(me._id)) throw ApiError.notFound('We couldn\'t find this person.', 'PERSON_NOT_FOUND');
    if (!REPORT_REASONS.includes(body.reason)) {
      throw ApiError.badRequest('Choose why you are reporting.', { reason: `one of: ${REPORT_REASONS.join(', ')}` });
    }
    const details = cleanText(body.details).trim().slice(0, 500);
    let conversationId = null;
    let messageId = null;
    let snapshot = null;
    if (body.conversation_id) {
      const conversation = await this.#findDirect(me, body.conversation_id);
      if (!memberOf(conversation, other._id)) throw ApiError.badRequest('This person is not in that conversation.', { conversation_id: 'not theirs' });
      conversationId = conversation._id;
      if (body.message_id) {
        parseObjectId(body.message_id, 'message_id');
        const message = await ChatMessage.findOne({ _id: body.message_id, conversation_id: conversation._id, author_identity_id: other._id }).lean();
        if (!message) throw ApiError.badRequest('Report one of their messages.', { message_id: 'not their message' });
        messageId = message._id;
        snapshot = { kind: message.kind, body: message.body || '', attachment_name: message.attachment_name || '', created_at: message.created_at };
      }
    }
    const report = await NeighbourReport.create({
      reporter_identity_id: me._id,
      reported_identity_id: other._id,
      conversation_id: conversationId,
      message_id: messageId,
      reason: body.reason,
      details,
      reporter_name: me.neighbour?.display_name || '',
      reported_name: other.neighbour?.display_name || '',
      message_snapshot: snapshot,
    });
    if (body.block === true) await this.block(actor, { handle: body.handle });
    runInBackground('neighbour: notifyAdmin', notificationService.notifyAdmin({
      type: 'general',
      title: 'My Neighbour report',
      body: `${report.reporter_name || 'Someone'} reported ${report.reported_name || 'a person'} (${report.reason}).`,
      link: '/admin-dashboard/support/neighbour',
    }));
    return { report: { id: String(report._id), status: report.status } };
  }

  /* --------------------------------- admin --------------------------------- */

  async adminListReports(query = {}) {
    const { limit, page, offset } = parseAdminListQuery(query, { defaultLimit: 20, maxLimit: 100 });
    const filter = {};
    if (['open', 'dismissed', 'actioned'].includes(query.status)) filter.status = query.status;
    const [rows, total] = await Promise.all([
      NeighbourReport.find(filter).sort({ created_at: -1 }).skip(offset).limit(limit).lean(),
      NeighbourReport.countDocuments(filter),
    ]);
    const reportedIds = [...new Set(rows.map((r) => String(r.reported_identity_id)))].map((id) => new mongoose.Types.ObjectId(id));
    const counts = reportedIds.length
      ? await NeighbourReport.aggregate([{ $match: { reported_identity_id: { $in: reportedIds } } }, { $group: { _id: '$reported_identity_id', n: { $sum: 1 } } }])
      : [];
    const countBy = new Map(counts.map((c) => [String(c._id), c.n]));
    const people = new Map((await AccountIdentity.find({ _id: { $in: reportedIds } }).select('neighbour status').lean()).map((p) => [String(p._id), p]));
    return {
      items: rows.map((row) => {
        const person = people.get(String(row.reported_identity_id));
        return {
          id: String(row._id),
          reason: row.reason,
          details: row.details,
          reporter_name: row.reporter_name,
          reported_name: row.reported_name,
          reported_username: person?.neighbour?.username || null,
          reported_restricted_until: person?.neighbour?.restricted_until && new Date(person.neighbour.restricted_until) > now() ? person.neighbour.restricted_until : null,
          reports_against_person: countBy.get(String(row.reported_identity_id)) || 1,
          message: row.message_snapshot,
          status: row.status,
          action: row.action,
          restricted_until: row.restricted_until,
          admin_note: row.admin_note,
          resolved_at: row.resolved_at,
          created_at: row.created_at,
        };
      }),
      meta: { page, limit, total },
    };
  }

  /** dismiss | warn (a notification to the person) | restrict (no new messages for N days). */
  async adminResolveReport(admin, reportId, body = {}, req = null) {
    parseObjectId(reportId, 'report_id');
    const action = body.action;
    if (!['dismiss', 'warn', 'restrict'].includes(action)) {
      throw ApiError.badRequest('Choose what to do.', { action: 'one of: dismiss, warn, restrict' });
    }
    const note = cleanText(body.note).trim().slice(0, 500);
    const report = await NeighbourReport.findById(reportId).lean();
    if (!report) throw ApiError.notFound('Report not found.', 'REPORT_NOT_FOUND');
    if (report.status !== 'open') throw ApiError.conflict('This report was already handled.', 'REPORT_CLOSED');
    const person = await AccountIdentity.findById(report.reported_identity_id).lean();

    let restrictedUntil = null;
    if (action === 'restrict') {
      const days = Number(body.days);
      if (!Number.isInteger(days) || days < 1 || days > 90) throw ApiError.badRequest('Choose 1 to 90 days.', { days: 'expected 1-90' });
      restrictedUntil = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
      if (person) await AccountIdentity.updateOne({ _id: person._id }, { $set: { 'neighbour.restricted_until': restrictedUntil } });
    }
    if ((action === 'warn' || action === 'restrict') && person) {
      this.#notify(person, {
        title: action === 'warn' ? 'A warning about your messages' : 'You can\'t send messages for now',
        body: action === 'warn'
          ? 'Someone reported your messages in My Neighbour. Please be respectful, or you may lose access.'
          : `After a report, you can't send messages in My Neighbour until ${restrictedUntil.toISOString().slice(0, 10)}.`,
        link: '/neighbour',
      });
    }
    const updated = await NeighbourReport.findOneAndUpdate(
      { _id: report._id, status: 'open' },
      {
        $set: {
          status: action === 'dismiss' ? 'dismissed' : 'actioned',
          action: action === 'dismiss' ? 'none' : action === 'warn' ? 'warned' : 'restricted',
          restricted_until: restrictedUntil,
          admin_note: note,
          resolved_by: admin?._id || null,
          resolved_at: now(),
        },
      },
      { returnDocument: 'after' }
    ).lean();
    await adminActionLogService.record(admin, {
      action: `neighbour.report_${action}`,
      target_type: 'neighbour_report',
      target_id: report._id,
      target_label: report.reported_name,
      metadata: { reason: report.reason, restricted_until: restrictedUntil, note },
    }, req);
    return { report: { id: String(updated._id), status: updated.status, action: updated.action, restricted_until: updated.restricted_until } };
  }

  async adminLiftRestriction(admin, reportId, req = null) {
    parseObjectId(reportId, 'report_id');
    const report = await NeighbourReport.findById(reportId).lean();
    if (!report) throw ApiError.notFound('Report not found.', 'REPORT_NOT_FOUND');
    await AccountIdentity.updateOne({ _id: report.reported_identity_id }, { $unset: { 'neighbour.restricted_until': 1 } });
    await adminActionLogService.record(admin, {
      action: 'neighbour.restriction_lifted',
      target_type: 'neighbour_report',
      target_id: report._id,
      target_label: report.reported_name,
    }, req);
    return { lifted: true };
  }
}

module.exports = new NeighbourService();
module.exports.backfillProfiles = backfillProfiles;
