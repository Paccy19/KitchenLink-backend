const crypto = require('crypto');
const { TableSession, Order } = require('../../models');
const ApiError = require('../../utils/ApiError');
const { parseOptionalText } = require('../../utils/vendorValidators');

const SESSION_TTL_MS = 6 * 60 * 60 * 1000;
const hashKey = (key) => crypto.createHash('sha256').update(String(key)).digest('hex');
const sameHash = (key, savedHash) => {
  if (typeof key !== 'string' || !key || typeof savedHash !== 'string') return false;
  const actual = Buffer.from(hashKey(key), 'hex');
  const expected = Buffer.from(savedHash, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
};

async function physicalSessionFor(table, vendor) {
  const filter = { vendor_id: vendor._id, table_id: table._id, status: 'active' };
  let existing = await TableSession.findOne(filter).select('+customer_sessions.key_hash').lean();
  if (existing) {
    const now = new Date();
    const hasLiveCustomer = (existing.customer_sessions || []).some(
      (entry) => entry.status === 'active' && entry.expires_at > now
    );
    // A visit the host seated (party, server, booking) stays open for the guests' seats.
    const seatedByStaff = existing.guest_count || existing.server_id || existing.reservation_id || (existing.order_ids || []).length;
    if (!hasLiveCustomer && !seatedByStaff) {
      const hasOutstandingOrder = await Order.exists({
        table_session_id: existing._id,
        payment_status: { $ne: 'paid' },
        status: { $ne: 'cancelled' },
      });
      if (!hasOutstandingOrder) {
        // Close it only if it is still empty: a guest may have claimed a seat
        // (or staff seated a party) since it was read. Otherwise keep using it.
        const closed = await TableSession.updateOne(
          {
            _id: existing._id,
            status: 'active',
            customer_sessions: { $not: { $elemMatch: { status: 'active', expires_at: { $gt: now } } } },
            guest_count: null,
            server_id: null,
            reservation_id: null,
            'order_ids.0': { $exists: false },
          },
          { $set: { status: 'closed', closed_at: now } }
        );
        existing = closed.modifiedCount
          ? null
          : await TableSession.findOne(filter).select('+customer_sessions.key_hash').lean();
      }
    }
    if (existing) return existing;
  }
  try {
    return (await TableSession.create({ vendor_id: vendor._id, table_id: table._id, table_label: table.label || '' })).toObject();
  } catch (error) {
    if (error?.code !== 11000) throw error;
    return TableSession.findOne(filter).select('+customer_sessions.key_hash').lean();
  }
}

async function expireSeatSession(tableSession, customerSession, vendorId, now) {
  const hasOutstandingOrder = await Order.exists({
    vendor_id: vendorId,
    table_session_id: tableSession._id,
    customer_session_id: customerSession._id,
    payment_status: { $ne: 'paid' },
    status: { $ne: 'cancelled' },
  });
  if (hasOutstandingOrder) {
    throw ApiError.conflict(
      'This seat has an expired session with an outstanding order. Ask a staff member to resolve its bill.',
      'DINING_SESSION_HAS_OUTSTANDING_ORDER'
    );
  }
  await TableSession.updateOne(
    {
      _id: tableSession._id,
      customer_sessions: {
        $elemMatch: { _id: customerSession._id, status: 'active', expires_at: { $lte: now } },
      },
    },
    { $set: { 'customer_sessions.$.status': 'expired' } }
  );
  await TableSession.updateOne(
    { _id: tableSession._id },
    {
      $set: {
        'payment_authorizations.$[grant].status': 'expired',
        'payment_authorizations.$[grant].token_hash': null,
      },
    },
    { arrayFilters: [{ 'grant.beneficiary_customer_session_id': customerSession._id, 'grant.status': { $in: ['pending', 'authorized'] } }] }
  );
}

const sameStoredHash = (hash, savedHash) => {
  if (typeof hash !== 'string' || typeof savedHash !== 'string' || hash.length !== savedHash.length) return false;
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(savedHash, 'hex'));
};

function serializedSession(tableSession, customerSession, sessionKey = null) {
  return {
    table_session_id: String(tableSession._id),
    customer_session_id: String(customerSession._id),
    seat_number: customerSession.seat_number,
    guest_name: customerSession.guest_name || '',
    status: customerSession.status,
    expires_at: customerSession.expires_at,
    session_key: sessionKey,
  };
}

class DiningSessionService {
  /**
   * Opens or recovers the seat's customer session. The QR code, typing the
   * table and seat numbers, and a waiter's assignment all claim a seat here,
   * so each gets the same independent, atomically claimed session.
   *
   * `options.method` records how the seat was identified ('qr' | 'manual' |
   * 'waiter'). `options.keyHash` (waiter assignment) is the hash of a key the
   * guest's device already holds: the new session uses it instead of a fresh
   * key, so the key itself never passes through the waiter.
   */
  async open(table, vendor, body = {}, customer = null, suppliedKey = null, options = {}) {
    const method = ['qr', 'manual', 'waiter'].includes(options.method) ? options.method : 'qr';
    const presetHash = typeof options.keyHash === 'string' && /^[a-f0-9]{64}$/.test(options.keyHash) ? options.keyHash : null;
    const keyMatchesActive = (entry) => sameHash(suppliedKey, entry.key_hash) || (presetHash !== null && sameStoredHash(presetHash, entry.key_hash));
    const seatNumber = table._qr_seat_number;
    if (!seatNumber) {
      throw ApiError.conflict('This QR code is for the table. Scan an individual seat QR code to start a private ordering session.', 'SEAT_QR_REQUIRED');
    }
    const now = new Date();
    const tableSession = await physicalSessionFor(table, vendor);
    if (!tableSession) throw ApiError.conflict('Could not open this table session. Please try again.', 'TABLE_SESSION_UNAVAILABLE');

    let active = (tableSession.customer_sessions || []).find(
      (entry) => entry.seat_number === seatNumber && entry.status === 'active'
    );
    if (active && active.expires_at <= now) {
      await expireSeatSession(tableSession, active, vendor._id, now);
      active = null;
    }

    if (active) {
      const ownerMatches = customer?._id && active.customer_id && String(customer._id) === String(active.customer_id);
      const keyMatches = sameHash(suppliedKey, active.key_hash);
      if (!ownerMatches && !keyMatchesActive(active)) {
        throw ApiError.conflict('This seat already has an active customer session. Ask a server to help you.', 'SEAT_SESSION_OCCUPIED');
      }
      if (body.guest_name && !active.guest_name) {
        const guestName = parseOptionalText(body.guest_name, { field: 'guest_name', max: 40 }) || '';
        if (guestName) {
          await TableSession.updateOne(
            { _id: tableSession._id, 'customer_sessions._id': active._id },
            { $set: { 'customer_sessions.$.guest_name': guestName } }
          );
          active.guest_name = guestName;
        }
      }
      return serializedSession(tableSession, active, keyMatches ? suppliedKey : null);
    }
    if (table._qr_seat_token_current === false) {
      throw ApiError.conflict('This seat QR code was replaced. Scan the current code or ask a server for help.', 'SEAT_QR_REPLACED');
    }

    const sessionKey = presetHash ? null : crypto.randomBytes(32).toString('base64url');
    const customerSession = {
      seat_number: seatNumber,
      customer_id: customer?._id || null,
      guest_name: parseOptionalText(body.guest_name, { field: 'guest_name', max: 40 }) || customer?.name || '',
      key_hash: presetHash || hashKey(sessionKey),
      assignment_method: method,
      status: 'active',
      expires_at: new Date(now.getTime() + SESSION_TTL_MS),
      started_at: now,
    };
    const saved = await TableSession.findOneAndUpdate(
      {
        _id: tableSession._id,
        status: 'active',
        customer_sessions: { $not: { $elemMatch: { seat_number: seatNumber, status: 'active' } } },
      },
      { $push: { customer_sessions: customerSession } },
      { returnDocument: 'after' }
    ).lean();
    if (!saved) {
      const raced = await TableSession.findById(tableSession._id).select('+customer_sessions.key_hash').lean();
      // The visit closed (it was empty) between reading and claiming: claim on the current one.
      if (raced?.status !== 'active' && !options._retried) {
        return this.open(table, vendor, body, customer, suppliedKey, { ...options, _retried: true });
      }
      const occupied = (raced?.customer_sessions || []).find(
        (entry) => entry.seat_number === seatNumber && entry.status === 'active'
      );
      if (occupied && keyMatchesActive(occupied)) {
        return serializedSession(raced, occupied, sameHash(suppliedKey, occupied.key_hash) ? suppliedKey : null);
      }
      throw ApiError.conflict('This seat already has an active customer session. Ask a server to help you.', 'SEAT_SESSION_OCCUPIED');
    }
    const created = saved.customer_sessions.find((entry) => entry.seat_number === seatNumber && entry.status === 'active');
    return { ...serializedSession(saved, created, sessionKey), ...(options.reportCreated ? { created: true } : {}) };
  }

  async requireOwned(table, customer, sessionKey) {
    const seatNumber = table._qr_seat_number;
    if (!seatNumber) return null;
    const now = new Date();
    const tableSession = await TableSession.findOne({
      vendor_id: table.vendor_id,
      table_id: table._id,
      status: 'active',
    }).select('+customer_sessions.key_hash').lean();
    const customerSession = (tableSession?.customer_sessions || []).find(
      (entry) => entry.seat_number === seatNumber && entry.status === 'active'
    );
    if (!tableSession || !customerSession || customerSession.expires_at <= now) {
      throw ApiError.unauthorized('Your seat session has expired or is no longer active. Scan the seat QR again.', 'DINING_SESSION_EXPIRED');
    }
    const ownerMatches = customer?._id && customerSession.customer_id && String(customer._id) === String(customerSession.customer_id);
    if (!ownerMatches && !sameHash(sessionKey, customerSession.key_hash)) {
      throw ApiError.unauthorized('This seat session belongs to another customer. Scan your own seat QR code.', 'DINING_SESSION_INVALID');
    }
    return { tableSession, customerSession };
  }
}

module.exports = new DiningSessionService();
module.exports.SESSION_TTL_MS = SESSION_TTL_MS;
module.exports.hashKey = hashKey;
