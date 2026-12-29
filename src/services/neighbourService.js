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
  NeighbourPost,
  NeighbourPostComment,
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
const SERVICES_MAX = 5;
const GROUP_MAX_MEMBERS = 256;
const GROUP_NOTIFY_MAX = 100;
const POST_MAX_LENGTH = 1000;
const POSTS_PER_HOUR = 10;
const COMMENT_MAX_LENGTH = 500;
const COMMENTS_PER_HOUR = 60;
const REPLIES_SHOWN = 100;
const CHAT_CATEGORIES = ['direct', 'group'];

const str = (value) => (value == null ? '' : String(value));
const now = () => new Date();
const newHandle = () => `n${crypto.randomBytes(8).toString('base64url').replace(/[^A-Za-z0-9]/g, '').slice(0, 10).toLowerCase()}`;
const searchName = (name) => str(name).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
const cleanText = (value) => str(value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
const kindOfFile = (mime) => {
  const type = String(mime || '');
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('video/')) return 'video';
  return 'file';
};
const FILE_LABEL = { image: 'Photo', video: 'Video', file: 'File' };

/** "Plumbing, Electrician" or a list: up to 5 services, 2-40 characters each. */
function parseServices(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  const list = Array.isArray(raw) ? raw : String(raw).split(/[,\n]/);
  const out = [];
  for (const item of list) {
    const name = cleanText(item).replace(/\s+/g, ' ').trim();
    if (!name) continue;
    if (name.length < 2 || name.length > 40) {
      throw ApiError.badRequest('Each service must be 2 to 40 characters.', { services: 'expected 2-40 characters each' });
    }
    if (!out.some((s) => s.toLowerCase() === name.toLowerCase())) out.push(name);
  }
  if (out.length > SERVICES_MAX) throw ApiError.badRequest(`Add at most ${SERVICES_MAX} services.`, { services: `expected at most ${SERVICES_MAX}` });
  return out;
}
const servicesSearch = (list) => (list.length ? searchName(list.join(' | ')) : undefined);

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
    services: n.services || [],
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

/**
 * `others`: the chat's other members (their read and delivered times give the
 * ticks of my messages). `authors`: in groups, who wrote each message.
 */
function serializeMessage(message, meId, others, authors = null) {
  const mine = String(message.author_identity_id || '') === String(meId);
  const list = (Array.isArray(others) ? others : [others]).filter(Boolean);
  let status = null;
  if (mine) {
    const created = new Date(message.created_at).getTime();
    const all = (field) => list.length > 0 && list.every((m) => m[field] && new Date(m[field]).getTime() >= created);
    if (all('read_at')) status = 'read';
    else if (all('delivered_at')) status = 'delivered';
    else status = 'sent';
  }
  const hasFile = message.kind === 'image' || message.kind === 'file' || message.kind === 'video';
  const author = authors && !mine && message.author_role !== 'system' ? authors.get(String(message.author_identity_id)) : null;
  return {
    id: String(message._id),
    kind: message.kind || 'text',
    mine,
    system: message.author_role === 'system',
    body: message.body || '',
    attachment: hasFile
      ? {
          name: message.attachment_name || FILE_LABEL[message.kind] || 'File',
          type: message.attachment_type || null,
          size: message.attachment_size || null,
          url: attachmentPath(message.conversation_id, message._id),
        }
      : null,
    ...(authors ? { author: mine || message.author_role === 'system' ? null : { handle: author?.neighbour?.handle || null, display_name: author?.neighbour?.display_name || 'Former member' } } : {}),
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

function serializeGroup(conversation, meId) {
  const me = memberOf(conversation, meId) || {};
  const g = conversation.group || {};
  return {
    id: String(conversation._id),
    category: 'group',
    title: g.name || 'Group',
    with: null,
    group: {
      name: g.name || 'Group',
      description: g.description || '',
      member_count: (conversation.members || []).length,
      i_am_admin: (g.admins || []).some((id) => String(id) === String(meId)),
    },
    last_message_at: conversation.last_message_at || conversation.created_at,
    last_message_preview: conversation.last_message_preview || '',
    last_message_mine: String(conversation.last_message_identity_id || '') === String(meId),
    unread_count: me.unread_count || 0,
    archived: Boolean(me.archived_at),
    open_url: `/neighbour?c=${conversation._id}`,
    workspace: null,
    read_only: false,
  };
}

const serializeChat = (conversation, meId, other, blocks) =>
  (conversation.category === 'group' ? serializeGroup(conversation, meId) : serializeDirect(conversation, meId, other, blocks));

const fileAttachment = (file) => {
  const kind = kindOfFile(file.mimetype);
  const originalName = cleanText(file.originalname).replace(/[/\\]/g, '_').trim().slice(0, 100);
  return {
    kind,
    attachment: {
      attachment_url: privateRef(file.filename),
      attachment_name: originalName || FILE_LABEL[kind],
      attachment_type: file.mimetype,
      attachment_size: file.size,
    },
  };
};
const previewOf = (text, kind, attachment) =>
  (text || (kind === 'file' ? `File: ${attachment.attachment_name}` : FILE_LABEL[kind] || 'Message')).slice(0, 120);

const postMediaPath = (postId) => `/neighbour/posts/${postId}/media`;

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
      services: n.services || [],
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
    if (body.services !== undefined) {
      const services = parseServices(body.services);
      if (services.length) {
        $set['neighbour.services'] = services;
        $set['neighbour.services_search'] = servicesSearch(services);
      } else {
        $unset['neighbour.services'] = 1;
        $unset['neighbour.services_search'] = 1;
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

  /**
   * A new My Neighbour account (customerLoginService.registerNeighbour): its
   * profile gets the name, the same username when nobody has it, and the
   * services offered.
   */
  async setupNeighbourAccount(identity, { name, username, services = [] }) {
    const fresh = await ensureProfile(await AccountIdentity.findById(identity._id).lean());
    const displayName = cleanText(name).replace(/\s+/g, ' ').trim().slice(0, 40) || fresh.neighbour?.display_name;
    const $set = {
      'neighbour.display_name': displayName,
      'neighbour.name_search': searchName(displayName),
      'neighbour.joined_via_neighbour': true,
      'neighbour.last_seen_at': now(),
    };
    if (services.length) {
      $set['neighbour.services'] = services;
      $set['neighbour.services_search'] = servicesSearch(services);
    }
    await AccountIdentity.updateOne({ _id: fresh._id }, { $set });
    if (username && !fresh.neighbour?.username) {
      await AccountIdentity.updateOne({ _id: fresh._id }, { $set: { 'neighbour.username': username } }).catch((error) => {
        if (error?.code !== 11000) throw error;
      });
    }
  }

  /* -------------------------------- search -------------------------------- */

  async searchPeople(actor, query = {}) {
    const me = await this.context(actor);
    const q = searchName(cleanText(query.q)).replace(/^@/, '').slice(0, 40);
    // "Other services": people offering a service (or who joined through My Neighbour).
    const providers = query.provides === '1' || query.provides === 'true' || query.provides === true;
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
      ...(providers ? { $and: [{ $or: [{ 'neighbour.services_search': { $type: 'string' } }, { 'neighbour.joined_via_neighbour': true }] }] } : {}),
      ...(everyone ? {} : {
        $or: [
          { 'neighbour.name_search': { $regex: `(^| )${escaped}` } },
          { 'neighbour.username': { $regex: `^${escaped}` } },
          ...(providers ? [{ 'neighbour.services_search': { $regex: escaped } }] : []),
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
      meta: { page, limit: SEARCH_LIMIT, has_more: rows.length > SEARCH_LIMIT && page < maxPages, everyone, providers },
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
      category: { $in: CHAT_CATEGORIES },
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

    const restricted = me.neighbour?.restricted_until && new Date(me.neighbour.restricted_until) > t;
    if (updated.category === 'group') return this.#groupView(updated, me, rows, { after, limit, restricted, t });

    const otherMember = otherMemberOf(updated, me._id);
    const otherIdentity = otherMember ? await AccountIdentity.findById(otherMember.identity_id).lean() : null;
    const blocks = otherIdentity ? await blockState(me._id, otherIdentity._id) : { blockedByMe: false, blockedMe: false };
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

  async #groupView(conversation, me, rows, { after, limit, restricted, t }) {
    const ids = (conversation.members || []).map((m) => m.identity_id);
    const people = new Map((await AccountIdentity.find({ _id: { $in: [...ids, ...rows.map((r) => r.author_identity_id).filter(Boolean)] } }).lean()).map((p) => [String(p._id), p]));
    const admins = new Set((conversation.group?.admins || []).map(String));
    const others = (conversation.members || []).filter((m) => String(m.identity_id) !== String(me._id));
    const typingNames = others
      .filter((m) => m.typing_until && new Date(m.typing_until) > t)
      .map((m) => people.get(String(m.identity_id))?.neighbour?.display_name)
      .filter(Boolean);
    return {
      conversation: {
        ...serializeGroup(conversation, me._id),
        typing: typingNames.length > 0,
        typing_names: typingNames.slice(0, 3),
        members: (conversation.members || []).map((m) => {
          const person = people.get(String(m.identity_id));
          return { ...publicPerson(person), admin: admins.has(String(m.identity_id)), me: String(m.identity_id) === String(me._id) };
        }),
        blocked_by_me: false,
        can_send: !restricted,
        cannot_send_reason: restricted ? 'You can\'t send messages for now because of a report.' : null,
      },
      messages: rows.map((message) => serializeMessage(message, me._id, others, people)),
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
    if (conversation.category === 'group') return this.#sendToGroup(me, conversation, body, file, t);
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
      ({ kind, attachment } = fileAttachment(file));
    }
    const message = await ChatMessage.create({
      conversation_id: conversation._id,
      kind,
      author_role: 'member',
      author_identity_id: me._id,
      body: text,
      ...attachment,
    });
    const preview = previewOf(text, kind, attachment);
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

  async #sendToGroup(me, conversation, body, file, t) {
    const text = cleanText(body.body ?? body.message).trim().replace(/\n{3,}/g, '\n\n');
    if (!file && !text) throw ApiError.badRequest('Write a message first.', { body: 'expected a non-empty message' });
    if (text.length > MESSAGE_MAX_LENGTH) {
      throw ApiError.badRequest(`Messages can be at most ${MESSAGE_MAX_LENGTH} characters.`, { body: `expected at most ${MESSAGE_MAX_LENGTH} characters` });
    }
    if (!takeSendSlot(me._id)) {
      throw ApiError.tooMany('You are sending messages too fast. Wait a moment and try again.', 'NEIGHBOUR_RATE_LIMITED');
    }
    const lastMine = await ChatMessage.find({ conversation_id: conversation._id, author_identity_id: me._id }).sort({ created_at: -1 }).limit(2).lean();
    if (text && !file && lastMine.length === 2 && lastMine.every((m) => m.body === text && t - new Date(m.created_at) < 60000)) {
      throw ApiError.tooMany('You already sent this message.', 'NEIGHBOUR_DUPLICATE');
    }
    let kind = 'text';
    let attachment = {};
    if (file) ({ kind, attachment } = fileAttachment(file));
    const message = await ChatMessage.create({
      conversation_id: conversation._id,
      kind,
      author_role: 'member',
      author_identity_id: me._id,
      body: text,
      ...attachment,
    });
    const name = me.neighbour?.display_name || 'Someone';
    const preview = `${name}: ${previewOf(text, kind, attachment)}`.slice(0, 120);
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
          'members.$[me].archived_at': null,
        },
        $inc: { 'members.$[other].unread_count': 1, messages_count: 1 },
      },
      { arrayFilters: [{ 'me.identity_id': me._id }, { 'other.identity_id': { $ne: me._id } }], returnDocument: 'before' }
    ).lean();
    const others = (before.members || []).filter((m) => String(m.identity_id) !== String(me._id));
    const quiet = others.filter((m) => (m.unread_count || 0) === 0 && !m.archived_at).slice(0, GROUP_NOTIFY_MAX);
    if (quiet.length) {
      const people = await AccountIdentity.find({ _id: { $in: quiet.map((m) => m.identity_id) }, status: 'active' }).lean();
      for (const person of people) {
        this.#notify(person, {
          title: `New message in ${conversation.group?.name || 'a group'}`,
          body: 'Open My Neighbour to read it.',
          link: `/neighbour?c=${conversation._id}`,
          data: { conversation_id: String(conversation._id) },
        });
      }
    }
    return { message: serializeMessage(message.toObject(), me._id, others, new Map([[String(me._id), me]])) };
  }

  /** A notification to the person on whichever account they have (nearby services use it too). */
  notifyIdentity(identity, payload) {
    this.#notify(identity, payload);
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
      { category: { $in: CHAT_CATEGORIES }, 'members.identity_id': me._id },
      { $set: { 'members.$[me].delivered_at': now() } },
      { arrayFilters: [{ 'me.identity_id': me._id }] }
    );
  }

  async unreadCount(actor) {
    const me = await this.context(actor);
    await this.#markDelivered(me);
    const [row] = await ChatConversation.aggregate([
      { $match: { category: { $in: CHAT_CATEGORIES }, 'members.identity_id': me._id } },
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
    const category = ['direct', 'group', 'order', 'event', 'taxi', 'support'].includes(query.category) ? query.category : null;
    const q = searchName(cleanText(query.q)).slice(0, 60);
    const page = Math.max(Number.parseInt(query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(Number.parseInt(query.limit, 10) || 30, 1), 50);
    const take = Math.min(page * limit, 200);
    const want = (name) => !category || category === name;

    const items = [];
    if (want('direct') || want('group')) {
      const memberMatch = filter === 'archived'
        ? { identity_id: me._id, archived_at: { $ne: null } }
        : { identity_id: me._id, archived_at: null };
      const categories = category ? [category] : CHAT_CATEGORIES;
      // Groups show from the start (even before the first message).
      const rows = await ChatConversation.find({
        category: { $in: categories },
        $or: [{ messages_count: { $gt: 0 } }, { category: 'group' }],
        members: { $elemMatch: memberMatch },
      })
        .sort({ last_message_at: -1 })
        .limit(q ? 200 : take)
        .lean();
      const otherIds = rows.filter((row) => row.category === 'direct').map((row) => otherMemberOf(row, me._id)?.identity_id).filter(Boolean);
      const others = new Map((await AccountIdentity.find({ _id: { $in: otherIds } }).lean()).map((row) => [String(row._id), row]));
      const myBlocks = new Set((await NeighbourBlock.find({ blocker_identity_id: me._id }).lean()).map((b) => String(b.blocked_identity_id)));
      const blockedMe = new Set((await NeighbourBlock.find({ blocked_identity_id: me._id }).lean()).map((b) => String(b.blocker_identity_id)));
      for (const row of rows) {
        const otherId = String(otherMemberOf(row, me._id)?.identity_id || '');
        items.push(serializeChat(row, me._id, others.get(otherId) || null, { blockedByMe: myBlocks.has(otherId), blockedMe: blockedMe.has(otherId) }));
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
      unread_count: items.filter((item) => (item.category === 'direct' || item.category === 'group') && !item.archived).reduce((sum, item) => sum + item.unread_count, 0),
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
      const rows = await ChatConversation.find({ category: { $nin: CHAT_CATEGORIES }, messages_count: { $gt: 0 }, $and: [{ $or: or }, { $or: kinds }] })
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

  /* --------------------------------- groups --------------------------------- */

  /** People I may add to a group: found by handle/username, active, no block either way. */
  async #addablePeople(me, handles) {
    const list = [...new Set((Array.isArray(handles) ? handles : []).map((h) => str(h).trim().toLowerCase().replace(/^@/, '')).filter(Boolean))];
    if (list.length > GROUP_MAX_MEMBERS) throw ApiError.badRequest(`A group can have at most ${GROUP_MAX_MEMBERS} people.`, { handles: 'too many' });
    const people = [];
    for (const handle of list) {
      const person = await this.#personByHandle(handle);
      const notFound = () => ApiError.notFound(`We couldn't find "${handle}".`, 'PERSON_NOT_FOUND');
      if (!person || person.status !== 'active') throw notFound();
      if (String(person._id) === String(me._id)) continue;
      const blocks = await blockState(me._id, person._id);
      if (blocks.blockedMe) throw notFound();
      if (blocks.blockedByMe) throw ApiError.forbidden(`You blocked ${person.neighbour?.display_name || 'this person'}. Unblock them first.`, 'NEIGHBOUR_BLOCKED');
      if (person.neighbour?.discoverable === false) {
        const key = [String(me._id), String(person._id)].sort().join(':');
        if (!(await ChatConversation.exists({ participant_key: key }))) throw notFound();
      }
      people.push(person);
    }
    return people;
  }

  #groupName(raw, field = 'name') {
    const name = cleanText(raw).replace(/\s+/g, ' ').trim();
    if (name.length < 2 || name.length > 60) throw ApiError.badRequest('A group name is 2 to 60 characters.', { [field]: 'expected 2-60 characters' });
    return name;
  }

  async #findGroup(me, groupId, { admin = false } = {}) {
    parseObjectId(groupId, 'group_id');
    const group = await ChatConversation.findOne({ _id: groupId, category: 'group', 'members.identity_id': me._id }).lean();
    if (!group) throw ApiError.notFound('Group not found.', 'GROUP_NOT_FOUND');
    if (admin && !(group.group?.admins || []).some((id) => String(id) === String(me._id))) {
      throw ApiError.forbidden('Only the group\'s admins can do this.', 'GROUP_ADMIN_ONLY');
    }
    return group;
  }

  async #systemMessage(conversationId, body) {
    const message = await ChatMessage.create({ conversation_id: conversationId, kind: 'system', author_role: 'system', body: body.slice(0, 1000) });
    await ChatConversation.updateOne(
      { _id: conversationId },
      { $set: { last_message_at: message.created_at, last_message_preview: body.slice(0, 120), last_message_role: 'system', last_message_identity_id: null }, $inc: { messages_count: 1 } }
    );
  }

  /** POST /neighbour/groups { name, description?, handles[] }: I am its first admin. */
  async createGroup(actor, body = {}) {
    const me = await this.context(actor);
    if (me.neighbour?.restricted_until && new Date(me.neighbour.restricted_until) > now()) {
      throw ApiError.forbidden('You can\'t send messages for now because of a report.', 'NEIGHBOUR_RESTRICTED');
    }
    const name = this.#groupName(body.name);
    const description = cleanText(body.description).trim().slice(0, 300);
    const people = await this.#addablePeople(me, body.handles);
    if (people.length + 1 > GROUP_MAX_MEMBERS) throw ApiError.badRequest(`A group can have at most ${GROUP_MAX_MEMBERS} people.`, { handles: 'too many' });
    const group = await ChatConversation.create({
      category: 'group',
      group: { name, description, created_by: me._id, admins: [me._id] },
      members: [{ identity_id: me._id }, ...people.map((p) => ({ identity_id: p._id }))],
      last_message_at: now(),
    });
    await this.#systemMessage(group._id, `${me.neighbour?.display_name || 'Someone'} created the group "${name}".`);
    for (const person of people) {
      this.#notify(person, { title: `You were added to ${name}`, body: `${me.neighbour?.display_name || 'Someone'} added you to a group.`, link: `/neighbour?c=${group._id}` });
    }
    return this.#conversationFor(me, String(group._id), {});
  }

  /** PUT /neighbour/groups/:id { name?, description? } (admins). */
  async updateGroup(actor, groupId, body = {}) {
    const me = await this.context(actor);
    const group = await this.#findGroup(me, groupId, { admin: true });
    const $set = {};
    if (body.name !== undefined) $set['group.name'] = this.#groupName(body.name);
    if (body.description !== undefined) $set['group.description'] = cleanText(body.description).trim().slice(0, 300);
    if (!Object.keys($set).length) throw ApiError.badRequest('Nothing to change.', { name: 'expected a name or a description' });
    await ChatConversation.updateOne({ _id: group._id }, { $set });
    if ($set['group.name'] && $set['group.name'] !== group.group?.name) {
      await this.#systemMessage(group._id, `${me.neighbour?.display_name || 'Someone'} renamed the group to "${$set['group.name']}".`);
    }
    return this.#conversationFor(me, String(group._id), {});
  }

  /** POST /neighbour/groups/:id/members { handles[] } (admins). */
  async addGroupMembers(actor, groupId, body = {}) {
    const me = await this.context(actor);
    const group = await this.#findGroup(me, groupId, { admin: true });
    const existing = new Set((group.members || []).map((m) => String(m.identity_id)));
    const people = (await this.#addablePeople(me, body.handles)).filter((p) => !existing.has(String(p._id)));
    if (!people.length) throw ApiError.badRequest('Choose someone who is not in the group yet.', { handles: 'nobody new' });
    if (existing.size + people.length > GROUP_MAX_MEMBERS) throw ApiError.badRequest(`A group can have at most ${GROUP_MAX_MEMBERS} people.`, { handles: 'too many' });
    await ChatConversation.updateOne(
      { _id: group._id },
      { $push: { members: { $each: people.map((p) => ({ identity_id: p._id, delivered_at: now(), read_at: now() })) } } }
    );
    const names = people.map((p) => p.neighbour?.display_name || 'someone').join(', ');
    await this.#systemMessage(group._id, `${me.neighbour?.display_name || 'Someone'} added ${names}.`.slice(0, 1000));
    for (const person of people) {
      this.#notify(person, { title: `You were added to ${group.group?.name || 'a group'}`, body: `${me.neighbour?.display_name || 'Someone'} added you to a group.`, link: `/neighbour?c=${group._id}` });
    }
    return this.#conversationFor(me, String(group._id), {});
  }

  /** DELETE /neighbour/groups/:id/members/:handle (admins; anyone for themselves = leave). */
  async removeGroupMember(actor, groupId, handle) {
    const me = await this.context(actor);
    const person = await this.#personByHandle(handle);
    if (person && String(person._id) === String(me._id)) return this.leaveGroup(actor, groupId);
    const group = await this.#findGroup(me, groupId, { admin: true });
    if (!person || !memberOf(group, person._id)) throw ApiError.notFound('This person is not in the group.', 'PERSON_NOT_FOUND');
    await ChatConversation.updateOne({ _id: group._id }, { $pull: { members: { identity_id: person._id }, 'group.admins': person._id } });
    await this.#systemMessage(group._id, `${me.neighbour?.display_name || 'Someone'} removed ${person.neighbour?.display_name || 'someone'}.`);
    return this.#conversationFor(me, String(group._id), {});
  }

  /** POST /neighbour/groups/:id/leave. The last admin leaving makes the oldest member an admin. */
  async leaveGroup(actor, groupId) {
    const me = await this.context(actor);
    const group = await this.#findGroup(me, groupId);
    const updated = await ChatConversation.findOneAndUpdate(
      { _id: group._id },
      { $pull: { members: { identity_id: me._id }, 'group.admins': me._id } },
      { returnDocument: 'after' }
    ).lean();
    if ((updated.members || []).length && !(updated.group?.admins || []).length) {
      await ChatConversation.updateOne({ _id: group._id }, { $set: { 'group.admins': [updated.members[0].identity_id] } });
    }
    if ((updated.members || []).length) await this.#systemMessage(group._id, `${me.neighbour?.display_name || 'Someone'} left.`);
    return { left: true };
  }

  /** PUT /neighbour/groups/:id/admins/:handle { admin: true|false } (admins). */
  async setGroupAdmin(actor, groupId, handle, body = {}) {
    const me = await this.context(actor);
    if (typeof body.admin !== 'boolean') throw ApiError.badRequest('Choose yes or no.', { admin: 'expected true or false' });
    const group = await this.#findGroup(me, groupId, { admin: true });
    const person = await this.#personByHandle(handle);
    if (!person || !memberOf(group, person._id)) throw ApiError.notFound('This person is not in the group.', 'PERSON_NOT_FOUND');
    if (!body.admin && (group.group?.admins || []).length <= 1 && String(person._id) === String(me._id)) {
      throw ApiError.badRequest('Make someone else an admin first.', { admin: 'the group needs an admin' });
    }
    await ChatConversation.updateOne({ _id: group._id }, body.admin ? { $addToSet: { 'group.admins': person._id } } : { $pull: { 'group.admins': person._id } });
    return this.#conversationFor(me, String(group._id), {});
  }

  /* --------------------------------- posts --------------------------------- */

  #serializePost(post, meId, author, commentCount = 0) {
    return {
      id: String(post._id),
      body: post.body,
      service: post.service || '',
      media: post.media_url ? { kind: post.media_kind, type: post.media_type, size: post.media_size, url: postMediaPath(post._id) } : null,
      author: publicPerson(author),
      mine: String(post.author_identity_id) === String(meId),
      comment_count: commentCount,
      edited_at: post.edited_at || null,
      created_at: post.created_at,
    };
  }

  /** People hidden from me: those I blocked and those who blocked me. */
  async #hiddenPeople(meId) {
    const blocks = await NeighbourBlock.find({ $or: [{ blocker_identity_id: meId }, { blocked_identity_id: meId }] }).lean();
    return blocks.map((b) => (String(b.blocker_identity_id) === String(meId) ? b.blocked_identity_id : b.blocker_identity_id));
  }

  /** Active comments (replies included) per post id. */
  async #commentCounts(postIds) {
    if (!postIds.length) return new Map();
    const rows = await NeighbourPostComment.aggregate([
      { $match: { post_id: { $in: postIds }, deleted_at: null, status: 'active' } },
      { $group: { _id: '$post_id', n: { $sum: 1 } } },
    ]);
    return new Map(rows.map((r) => [String(r._id), r.n]));
  }

  /** A post I can see (not deleted or removed, no block either way), or 404. */
  async #visiblePost(me, postId) {
    parseObjectId(postId, 'post_id');
    const post = await NeighbourPost.findOne({ _id: postId, deleted_at: null, status: 'active' }).lean();
    if (!post) throw ApiError.notFound('Post not found.', 'POST_NOT_FOUND');
    const blocks = await blockState(me._id, post.author_identity_id);
    if (blocks.blockedMe || blocks.blockedByMe) throw ApiError.notFound('Post not found.', 'POST_NOT_FOUND');
    return post;
  }

  #serializeComment(comment, me, post, people) {
    const mine = String(comment.author_identity_id) === String(me._id);
    return {
      id: String(comment._id),
      parent_id: comment.parent_id ? String(comment.parent_id) : null,
      body: comment.body,
      author: publicPerson(people.get(String(comment.author_identity_id)) || null),
      mine,
      by_post_author: String(comment.author_identity_id) === String(post.author_identity_id),
      can_delete: mine || String(post.author_identity_id) === String(me._id),
      created_at: comment.created_at,
    };
  }

  /**
   * GET /neighbour/posts/:id/comments?page=: comments oldest first (20 a page),
   * each with its replies, without people blocked either way.
   */
  async listComments(actor, postId, query = {}) {
    const me = await this.context(actor);
    const post = await this.#visiblePost(me, postId);
    const page = Math.min(Math.max(Number.parseInt(query.page, 10) || 1, 1), 100);
    const limit = Math.min(Math.max(Number.parseInt(query.limit, 10) || 20, 1), 50);
    const hidden = await this.#hiddenPeople(me._id);
    const filter = { post_id: post._id, parent_id: null, deleted_at: null, status: 'active', ...(hidden.length ? { author_identity_id: { $nin: hidden } } : {}) };
    const [top, total] = await Promise.all([
      NeighbourPostComment.find(filter).sort({ created_at: 1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
      NeighbourPostComment.countDocuments(filter),
    ]);
    const replies = top.length
      ? await NeighbourPostComment.find({ post_id: post._id, parent_id: { $in: top.map((c) => c._id) }, deleted_at: null, status: 'active', ...(hidden.length ? { author_identity_id: { $nin: hidden } } : {}) })
        .sort({ created_at: 1, _id: 1 }).lean()
      : [];
    const people = new Map((await AccountIdentity.find({ _id: { $in: [...top, ...replies].map((c) => c.author_identity_id) } }).lean()).map((p) => [String(p._id), p]));
    const byParent = new Map();
    for (const reply of replies) {
      const key = String(reply.parent_id);
      if (!byParent.has(key)) byParent.set(key, []);
      byParent.get(key).push(reply);
    }
    return {
      comments: top.map((comment) => {
        const own = byParent.get(String(comment._id)) || [];
        return {
          ...this.#serializeComment(comment, me, post, people),
          reply_count: own.length,
          replies: own.slice(-REPLIES_SHOWN).map((reply) => this.#serializeComment(reply, me, post, people)),
        };
      }),
      comment_count: (await this.#commentCounts([post._id])).get(String(post._id)) || 0,
      meta: { page, limit, total },
    };
  }

  /**
   * POST /neighbour/posts/:id/comments { body, parent_id? }: anyone who can see
   * the post comments; `parent_id` replies to a comment (a reply to a reply
   * joins the same thread). The post's author and the person answered hear of it.
   */
  async addComment(actor, postId, body = {}) {
    const me = await this.context(actor);
    if (me.neighbour?.restricted_until && new Date(me.neighbour.restricted_until) > now()) {
      throw ApiError.forbidden('You can\'t comment for now because of a report.', 'NEIGHBOUR_RESTRICTED');
    }
    const post = await this.#visiblePost(me, postId);
    const text = cleanText(body.body).trim().replace(/\n{3,}/g, '\n\n');
    if (!text) throw ApiError.badRequest('Write a comment first.', { body: 'required' });
    if (text.length > COMMENT_MAX_LENGTH) throw ApiError.badRequest(`Comments can be at most ${COMMENT_MAX_LENGTH} characters.`, { body: `expected at most ${COMMENT_MAX_LENGTH} characters` });
    let parent = null;
    if (body.parent_id) {
      parseObjectId(body.parent_id, 'parent_id');
      parent = await NeighbourPostComment.findOne({ _id: body.parent_id, post_id: post._id, deleted_at: null, status: 'active' }).lean();
      if (!parent) throw ApiError.notFound('This comment is no longer there.', 'COMMENT_NOT_FOUND');
      const blocks = await blockState(me._id, parent.author_identity_id);
      if (blocks.blockedMe || blocks.blockedByMe) throw ApiError.notFound('This comment is no longer there.', 'COMMENT_NOT_FOUND');
      if (parent.parent_id) {
        const top = await NeighbourPostComment.findOne({ _id: parent.parent_id, deleted_at: null, status: 'active' }).lean();
        if (!top) throw ApiError.notFound('This comment is no longer there.', 'COMMENT_NOT_FOUND');
        parent = { ...top, answered_identity_id: parent.author_identity_id };
      }
    }
    const recent = await NeighbourPostComment.countDocuments({ author_identity_id: me._id, created_at: { $gt: new Date(Date.now() - 60 * 60 * 1000) } });
    if (recent >= COMMENTS_PER_HOUR) throw ApiError.tooMany('You commented a lot this hour. Try again later.', 'NEIGHBOUR_COMMENT_LIMITED');
    const comment = await NeighbourPostComment.create({ post_id: post._id, author_identity_id: me._id, parent_id: parent ? parent._id : null, body: text });

    const name = me.neighbour?.display_name || 'Someone';
    const link = `/neighbour?tab=posts&post=${post._id}`;
    const data = { post_id: String(post._id), comment_id: String(comment._id) };
    const told = new Set([String(me._id)]);
    const answered = parent ? String(parent.answered_identity_id || parent.author_identity_id) : null;
    if (answered && !told.has(answered)) {
      told.add(answered);
      const person = await AccountIdentity.findOne({ _id: answered, status: 'active' }).lean();
      if (person) this.#notify(person, { title: `${name} replied to your comment`, body: text.slice(0, 120), link, data });
    }
    if (!told.has(String(post.author_identity_id))) {
      const author = await AccountIdentity.findOne({ _id: post.author_identity_id, status: 'active' }).lean();
      if (author) this.#notify(author, { title: parent ? `${name} replied on your post` : `${name} commented on your post`, body: text.slice(0, 120), link, data });
    }
    const people = new Map([[String(me._id), me]]);
    return { comment: { ...this.#serializeComment(comment.toObject(), me, post, people), ...(parent ? {} : { reply_count: 0, replies: [] }) } };
  }

  /** DELETE /neighbour/posts/:id/comments/:commentId: the commenter or the post's author; replies go with a comment. */
  async deleteComment(actor, postId, commentId) {
    const me = await this.context(actor);
    parseObjectId(postId, 'post_id');
    parseObjectId(commentId, 'comment_id');
    const post = await NeighbourPost.findOne({ _id: postId, deleted_at: null }).lean();
    const comment = post ? await NeighbourPostComment.findOne({ _id: commentId, post_id: post._id, deleted_at: null }).lean() : null;
    const allowed = comment && (String(comment.author_identity_id) === String(me._id) || String(post.author_identity_id) === String(me._id));
    if (!allowed) throw ApiError.notFound('Comment not found.', 'COMMENT_NOT_FOUND');
    const t = now();
    await NeighbourPostComment.updateMany({ $or: [{ _id: comment._id }, { parent_id: comment._id }], deleted_at: null }, { $set: { deleted_at: t } });
    return { deleted: true };
  }

  /** GET /neighbour/posts?q=&mine=1&page=: newest first, without blocked people. */
  async listPosts(actor, query = {}) {
    const me = await this.context(actor);
    const page = Math.min(Math.max(Number.parseInt(query.page, 10) || 1, 1), 50);
    const limit = Math.min(Math.max(Number.parseInt(query.limit, 10) || 20, 1), 50);
    const filter = { status: 'active', deleted_at: null };
    if (query.mine === '1' || query.mine === 'true') {
      filter.author_identity_id = me._id;
    } else {
      const blocks = await NeighbourBlock.find({ $or: [{ blocker_identity_id: me._id }, { blocked_identity_id: me._id }] }).lean();
      const hidden = blocks.map((b) => (String(b.blocker_identity_id) === String(me._id) ? b.blocked_identity_id : b.blocker_identity_id));
      if (hidden.length) filter.author_identity_id = { $nin: hidden };
    }
    const q = searchName(cleanText(query.q)).slice(0, 60);
    if (q) filter.search = { $regex: escapeRegex(q) };
    const [rows, total] = await Promise.all([
      NeighbourPost.find(filter).sort({ created_at: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      NeighbourPost.countDocuments(filter),
    ]);
    const authors = new Map((await AccountIdentity.find({ _id: { $in: rows.map((r) => r.author_identity_id) } }).lean()).map((p) => [String(p._id), p]));
    const counts = await this.#commentCounts(rows.map((r) => r._id));
    return {
      posts: rows.map((row) => this.#serializePost(row, me._id, authors.get(String(row.author_identity_id)) || null, counts.get(String(row._id)) || 0)),
      meta: { page, limit, total },
    };
  }

  /** POST /neighbour/posts { body, service? } + optional `media` (photo or short video). */
  async createPost(actor, body = {}, file = null) {
    const me = await this.context(actor);
    if (me.neighbour?.restricted_until && new Date(me.neighbour.restricted_until) > now()) {
      throw ApiError.forbidden('You can\'t post for now because of a report.', 'NEIGHBOUR_RESTRICTED');
    }
    const text = cleanText(body.body).trim().replace(/\n{3,}/g, '\n\n');
    if (text.length < 3) throw ApiError.badRequest('Say what you need (at least 3 characters).', { body: 'expected at least 3 characters' });
    if (text.length > POST_MAX_LENGTH) throw ApiError.badRequest(`Posts can be at most ${POST_MAX_LENGTH} characters.`, { body: `expected at most ${POST_MAX_LENGTH} characters` });
    const service = cleanText(body.service).replace(/\s+/g, ' ').trim();
    if (service.length > 40) throw ApiError.badRequest('The service can be at most 40 characters.', { service: 'expected at most 40 characters' });
    const recent = await NeighbourPost.countDocuments({ author_identity_id: me._id, created_at: { $gt: new Date(Date.now() - 60 * 60 * 1000) } });
    if (recent >= POSTS_PER_HOUR) throw ApiError.tooMany('You posted a lot this hour. Try again later.', 'NEIGHBOUR_POST_LIMITED');
    const post = await NeighbourPost.create({
      author_identity_id: me._id,
      body: text,
      service,
      search: searchName(`${service} ${text}`),
      ...(file ? { media_url: privateRef(file.filename), media_kind: kindOfFile(file.mimetype), media_type: file.mimetype, media_size: file.size } : {}),
    });
    return { post: this.#serializePost(post.toObject(), me._id, me) };
  }

  /** PUT /neighbour/posts/:id { body?, service? }: the author changes the text or the service (the photo or video stays). */
  async updatePost(actor, postId, body = {}) {
    const me = await this.context(actor);
    if (me.neighbour?.restricted_until && new Date(me.neighbour.restricted_until) > now()) {
      throw ApiError.forbidden('You can\'t post for now because of a report.', 'NEIGHBOUR_RESTRICTED');
    }
    parseObjectId(postId, 'post_id');
    const post = await NeighbourPost.findOne({ _id: postId, author_identity_id: me._id, deleted_at: null, status: 'active' }).lean();
    if (!post) throw ApiError.notFound('Post not found.', 'POST_NOT_FOUND');
    const text = body.body === undefined ? post.body : cleanText(body.body).trim().replace(/\n{3,}/g, '\n\n');
    if (text.length < 3) throw ApiError.badRequest('Say what you need (at least 3 characters).', { body: 'expected at least 3 characters' });
    if (text.length > POST_MAX_LENGTH) throw ApiError.badRequest(`Posts can be at most ${POST_MAX_LENGTH} characters.`, { body: `expected at most ${POST_MAX_LENGTH} characters` });
    const service = body.service === undefined ? post.service || '' : cleanText(body.service).replace(/\s+/g, ' ').trim();
    if (service.length > 40) throw ApiError.badRequest('The service can be at most 40 characters.', { service: 'expected at most 40 characters' });
    const changed = text !== post.body || service !== (post.service || '');
    const updated = changed
      ? await NeighbourPost.findOneAndUpdate(
        { _id: post._id },
        { $set: { body: text, service, search: searchName(`${service} ${text}`), edited_at: now() } },
        { returnDocument: 'after' }
      ).lean()
      : post;
    const counts = await this.#commentCounts([post._id]);
    return { post: this.#serializePost(updated, me._id, me, counts.get(String(post._id)) || 0) };
  }

  /** DELETE /neighbour/posts/:id: the author only. */
  async deletePost(actor, postId) {
    const me = await this.context(actor);
    parseObjectId(postId, 'post_id');
    const result = await NeighbourPost.updateOne({ _id: postId, author_identity_id: me._id, deleted_at: null }, { $set: { deleted_at: now() } });
    if (!result.matchedCount) throw ApiError.notFound('Post not found.', 'POST_NOT_FOUND');
    return { deleted: true };
  }

  /** The photo or video of a post, for signed-in people who can see the post. */
  async postMedia(actor, postId) {
    const me = await this.context(actor);
    parseObjectId(postId, 'post_id');
    const post = await NeighbourPost.findOne({ _id: postId, deleted_at: null, status: 'active' }).lean();
    const filePath = post ? privateFilePath(post.media_url) : null;
    if (!filePath) throw ApiError.notFound('File not found.', 'FILE_NOT_FOUND');
    const blocks = await blockState(me._id, post.author_identity_id);
    if (blocks.blockedMe || blocks.blockedByMe) throw ApiError.notFound('File not found.', 'FILE_NOT_FOUND');
    return { filePath, type: post.media_type || 'application/octet-stream', kind: post.media_kind };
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
    let postId = null;
    let vehicleId = null;
    if (body.vehicle_id) {
      parseObjectId(body.vehicle_id, 'vehicle_id');
      const vehicle = await require('../models').RentalVehicle.findOne({ _id: body.vehicle_id, provider_identity_id: other._id, deleted_at: null }).lean();
      if (!vehicle) throw ApiError.badRequest('Report one of their vehicles.', { vehicle_id: 'not their vehicle' });
      vehicleId = vehicle._id;
      snapshot = { kind: 'vehicle', body: `${vehicle.brand} ${vehicle.model} ${vehicle.year} (${vehicle.registration})`, attachment_name: vehicle.images?.[0]?.url || '', created_at: vehicle.created_at };
    } else if (body.post_id) {
      parseObjectId(body.post_id, 'post_id');
      const post = await NeighbourPost.findOne({ _id: body.post_id, author_identity_id: other._id, deleted_at: null }).lean();
      if (!post) throw ApiError.badRequest('Report one of their posts.', { post_id: 'not their post' });
      postId = post._id;
      snapshot = { kind: 'post', body: post.body || '', attachment_name: post.media_kind || '', created_at: post.created_at };
    } else if (body.conversation_id) {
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
      post_id: postId,
      vehicle_id: vehicleId,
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
          post_id: row.post_id ? String(row.post_id) : null,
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
    // A reported post can be taken down with any action but dismiss.
    if (action !== 'dismiss' && report.post_id && body.remove_post === true) {
      await NeighbourPost.updateOne({ _id: report.post_id }, { $set: { status: 'removed' } });
    }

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
module.exports.parseServices = parseServices;
