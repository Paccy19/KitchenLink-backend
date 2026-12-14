const crypto = require('crypto');
const mongoose = require('mongoose');
const ApiError = require('../../utils/ApiError');
const { parseObjectId, parseOptionalText } = require('../../utils/vendorValidators');
const { Vendor, DiningTable, ServiceRequest, TableSession, Customer } = require('../../models');
const tableService = require('./tableService');
const tableOrderService = require('./tableOrderService');
const diningSessionService = require('./diningSessionService');
const serviceRequestService = require('./serviceRequestService');
const tableOwnership = require('./tableOwnership');
const alerts = require('./alertService');
const activity = require('./activityService');

const { orderingState } = tableOrderService;
const { hashKey } = diningSessionService;

/**
 * The two ways into a seat besides scanning its QR code:
 *
 * - Typing the table and seat numbers (`claimManually`). The numbers are
 *   turned into the seat's QR token and claimed through exactly the QR path
 *   (`tableOrderService.openSession`), so validation, the one-session-per-seat
 *   rule, recovery with the session key and the session itself are the same.
 * - Asking a waiter (`requestAssistance` → waiter `assignSeat`). The guest's
 *   device gets a random key; only its hash is stored. When a waiter assigns
 *   a seat, the seat session is created with that hash, so the device that
 *   asked (and nobody else, not even the waiter) holds the session key.
 *
 * None of this can take over a seat somebody already holds: the claim is the
 * same atomic `$not $elemMatch` push the QR code uses.
 */

const MESSAGES = {
  restaurant: 'We could not identify the restaurant. Please scan the restaurant QR code or ask a waiter for assistance.',
  table: 'The table number you entered does not exist. Please check the number and try again.',
  ambiguousTable: 'More than one table matches that number. Please scan your QR code or ask a waiter for assistance.',
  seat: 'This seat does not exist at the selected table. Please check your seat number.',
  seatInactive: 'This seat is currently unavailable. Please choose another seat or ask a waiter for assistance.',
  occupied: 'This seat is already assigned to another customer. Please check your seat or ask a waiter for assistance.',
  tableInactive: 'This table is currently unavailable for dine-in ordering.',
  assistanceMissing: 'We could not find your request. Please ask a waiter for assistance.',
};

const sameHash = (key, savedHash) => {
  if (typeof key !== 'string' || !key || typeof savedHash !== 'string') return false;
  const actual = Buffer.from(hashKey(key), 'hex');
  const expected = Buffer.from(savedHash, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
};

/** The restaurant behind a dine-in request: it exists, is active and approved. */
async function availableVendor(vendorId) {
  if (!mongoose.isValidObjectId(vendorId)) throw ApiError.notFound(MESSAGES.restaurant, 'RESTAURANT_UNAVAILABLE');
  const vendor = await Vendor.findOne({ _id: vendorId, deleted_at: null }).lean();
  if (!vendor || !vendor.is_active || vendor.verification_status !== 'approved') {
    throw ApiError.notFound(MESSAGES.restaurant, 'RESTAURANT_UNAVAILABLE');
  }
  return vendor;
}

function parseTableNumber(raw) {
  const value = typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
  if (!value || value.length > 30) {
    throw ApiError.badRequest('Enter your table number.', { table_number: 'expected the number or name on your table' });
  }
  return value;
}

function parseSeatNumber(raw) {
  const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw.trim()) : raw;
  if (!Number.isInteger(value) || value < 1 || value > 999) {
    throw ApiError.badRequest('Enter your seat number.', { seat_number: 'expected a whole number from 1' });
  }
  return value;
}

/** Table and seat checks shared by manual entry and the waiter's assignment. */
function assertSeatUsable(table, seatNumber, vendor) {
  if (table.is_active === false) throw ApiError.conflict(MESSAGES.tableInactive, 'TABLE_INACTIVE');
  const seat = (table.seats || []).find((entry) => entry.seat_number === seatNumber);
  if (!seat) throw ApiError.notFound(MESSAGES.seat, 'SEAT_NOT_FOUND');
  if (seat.is_active === false) throw ApiError.conflict(MESSAGES.seatInactive, 'SEAT_UNAVAILABLE');
  const state = orderingState(table, vendor);
  if (!state.can_order) throw ApiError.conflict(state.reason, 'TABLE_ORDERING_UNAVAILABLE');
  return seat;
}

/** What the guest who asked for help may see: never other guests, only their own seat. */
async function publicAssistance(request) {
  let assignment = null;
  if (request.assignment) {
    const table = await DiningTable.findOne({ _id: request.assignment.table_id, deleted_at: null }).select('label seats').lean();
    const seat = (table?.seats || []).find((entry) => entry.seat_number === request.assignment.seat_number);
    if (table && seat) {
      assignment = {
        seat_token: seat.token,
        table_label: table.label,
        seat_number: seat.seat_number,
        table_session_id: String(request.assignment.table_session_id),
        customer_session_id: String(request.assignment.customer_session_id),
      };
    }
  }
  let status = request.status;
  if (assignment) status = 'assigned';
  else if (request.cancelled_at) status = 'cancelled';
  else if (request.status === 'done') status = 'closed';
  return {
    id: String(request._id),
    kitchen_id: String(request.vendor_id),
    status,
    guest_name: request.guest_name || '',
    created_at: request.created_at,
    acknowledged_at: request.acknowledged_at,
    assignment,
  };
}

class SeatAssignmentService {
  /**
   * POST /dine-in/kitchens/:vendor_id/seat-sessions — { table_number, seat_number, guest_name }.
   * Repeating the request with the returned key (or as the same signed-in
   * customer) returns the same session; nobody else can claim the seat.
   */
  async claimManually(vendorId, body = {}, customer = null, sessionKey = null) {
    const vendor = await availableVendor(vendorId);
    const tableNumber = parseTableNumber(body.table_number);
    const seatNumber = parseSeatNumber(body.seat_number);
    const found = await tableService.findByNumber(vendor._id, tableNumber);
    if (found.ambiguous) throw ApiError.conflict(MESSAGES.ambiguousTable, 'TABLE_AMBIGUOUS');
    if (!found.table) throw ApiError.notFound(MESSAGES.table, 'TABLE_NOT_FOUND');
    const { table } = found;
    const seat = assertSeatUsable(table, seatNumber, vendor);

    let session;
    try {
      // The seat's own QR token: from here on it is the QR code's path.
      session = await tableOrderService.openSession(seat.token, { guest_name: body.guest_name }, customer, sessionKey, { method: 'manual' });
    } catch (error) {
      if (error instanceof ApiError && error.code === 'SEAT_SESSION_OCCUPIED') {
        throw ApiError.conflict(MESSAGES.occupied, 'SEAT_SESSION_OCCUPIED');
      }
      throw error;
    }
    return {
      ...session,
      seat_token: seat.token,
      table: { label: table.label, area: table.area || '', seat_number: seat.seat_number },
      kitchen: { id: String(vendor._id), name: vendor.name },
    };
  }

  /**
   * POST /dine-in/kitchens/:vendor_id/assistance — { guest_name, note }.
   * Alerts the floor; returns the request and the key that proves it is the
   * guest's (and becomes their seat session key once a waiter assigns a seat).
   */
  async requestAssistance(vendorId, body = {}, customer = null, suppliedKey = null) {
    const vendor = await availableVendor(vendorId);
    if (vendor.operations?.table_ordering_enabled === false) {
      throw ApiError.conflict('Ordering from the table is switched off. A server will take your order.', 'TABLE_ORDERING_UNAVAILABLE');
    }
    // The same device asking again gets its open request back.
    if (typeof suppliedKey === 'string' && suppliedKey) {
      const existing = await ServiceRequest.findOne({
        vendor_id: vendor._id,
        kind: 'seat_assistance',
        status: { $ne: 'done' },
        claim_key_hash: hashKey(suppliedKey),
      }).lean();
      if (existing) return { request: await publicAssistance(existing), assistance_key: suppliedKey, already_open: true };
    }
    const guestName = parseOptionalText(body.guest_name, { field: 'guest_name', max: 40 }) || customer?.name || '';
    const note = parseOptionalText(body.note, { field: 'note', max: 140 }) || '';
    const key = crypto.randomBytes(32).toString('base64url');
    const request = await ServiceRequest.create({
      vendor_id: vendor._id,
      kind: 'seat_assistance',
      table_label: '',
      note,
      guest_name: guestName,
      customer_id: customer?._id || null,
      claim_key_hash: hashKey(key),
    });
    await alerts.emit(vendor._id, 'requests', {
      title: 'A guest needs help finding their seat',
      body: [guestName, note].filter(Boolean).join(' · ') || 'Find the guest and assign their table and seat.',
      link: '/vendor-dashboard/service',
      permission: 'service.customer_requests',
    });
    return { request: await publicAssistance(request.toObject()), assistance_key: key, already_open: false };
  }

  async #ownRequest(requestId, key) {
    if (!mongoose.isValidObjectId(requestId)) throw ApiError.notFound(MESSAGES.assistanceMissing, 'ASSISTANCE_NOT_FOUND');
    const request = await ServiceRequest.findOne({ _id: requestId, kind: 'seat_assistance' }).select('+claim_key_hash').lean();
    if (!request || !sameHash(key, request.claim_key_hash)) throw ApiError.notFound(MESSAGES.assistanceMissing, 'ASSISTANCE_NOT_FOUND');
    return request;
  }

  /** GET /dine-in/assistance/:request_id (X-Assistance-Key): has a waiter assigned my seat yet? */
  async assistanceStatus(requestId, key) {
    return { request: await publicAssistance(await this.#ownRequest(requestId, key)) };
  }

  /** DELETE /dine-in/assistance/:request_id (X-Assistance-Key): the guest no longer needs help. */
  async cancelAssistance(requestId, key) {
    const request = await this.#ownRequest(requestId, key);
    if (request.status === 'done') return { request: await publicAssistance(request) };
    const now = new Date();
    const saved = await ServiceRequest.findOneAndUpdate(
      { _id: request._id, status: { $ne: 'done' }, assignment: null },
      { $set: { status: 'done', done_at: now, cancelled_at: now } },
      { returnDocument: 'after' }
    ).lean();
    return { request: await publicAssistance(saved || (await ServiceRequest.findById(request._id).lean())) };
  }

  /**
   * POST /vendor/service/requests/:request_id/assign-seat — { table_id, seat_number }.
   * A waiter gives the guest who asked for help a free seat. Servers only at
   * their own tables (or tables nobody looks after yet, which become theirs).
   */
  async assignSeat(kitchen, requestId, body = {}) {
    const id = parseObjectId(requestId, 'request_id');
    const request = await ServiceRequest.findOne({ _id: id, vendor_id: kitchen.vendorId, kind: 'seat_assistance' })
      .select('+claim_key_hash')
      .lean();
    if (!request) throw ApiError.notFound('Request not found.', 'REQUEST_NOT_FOUND');
    if (request.assignment) {
      throw ApiError.conflict(
        `This guest already has a seat: ${request.assignment.table_label}, seat ${request.assignment.seat_number}.`,
        'ASSISTANCE_ALREADY_ASSIGNED'
      );
    }
    if (request.status === 'done') throw ApiError.conflict('This guest no longer needs a seat. The request is closed.', 'ASSISTANCE_CLOSED');
    if (!request.claim_key_hash) throw ApiError.conflict('This request cannot be given a seat. Ask the guest to request help again.', 'ASSISTANCE_CLOSED');

    const table = await tableService.loadForKitchen(kitchen.vendorId, body.table_id);
    const seatNumber = parseSeatNumber(body.seat_number);
    await tableOwnership.assertOwn(kitchen, { tableId: table._id }, { claim: true });
    const vendor = await Vendor.findOne({ _id: kitchen.vendorId, deleted_at: null }).lean();
    if (!vendor) throw ApiError.notFound(MESSAGES.restaurant, 'RESTAURANT_UNAVAILABLE');
    assertSeatUsable(table, seatNumber, vendor);

    const customer = request.customer_id
      ? await Customer.findOne({ _id: request.customer_id, is_active: { $ne: false } }).select('_id name').lean()
      : null;
    let session;
    try {
      session = await diningSessionService.open(
        { ...table, _qr_seat_number: seatNumber, _qr_seat_token_current: true },
        vendor,
        { guest_name: request.guest_name },
        customer,
        null,
        { method: 'waiter', keyHash: request.claim_key_hash, reportCreated: true }
      );
    } catch (error) {
      if (error instanceof ApiError && error.code === 'SEAT_SESSION_OCCUPIED') {
        throw ApiError.conflict(`Seat ${seatNumber} at ${table.label} already has an active guest. Choose a free seat.`, 'SEAT_SESSION_OCCUPIED');
      }
      throw error;
    }

    const assignedAt = new Date();
    const assignment = {
      table_id: table._id,
      table_label: table.label,
      seat_number: seatNumber,
      table_session_id: session.table_session_id,
      customer_session_id: session.customer_session_id,
      assigned_at: assignedAt,
    };
    const saved = await ServiceRequest.findOneAndUpdate(
      { _id: id, vendor_id: kitchen.vendorId, status: { $ne: 'done' }, assignment: null },
      { $set: { status: 'done', done_at: assignedAt, handled_by: kitchen.actor, table_id: table._id, table_label: table.label, assignment } },
      { returnDocument: 'after' }
    ).lean();
    if (!saved) {
      // Someone handled the request meanwhile: give back the seat this call took.
      if (session.created) {
        await TableSession.updateOne(
          { _id: session.table_session_id, customer_sessions: { $elemMatch: { _id: session.customer_session_id, status: 'active' } } },
          { $set: { 'customer_sessions.$.status': 'closed', 'customer_sessions.$.closed_at': new Date() } }
        );
      }
      throw ApiError.conflict('Someone else handled this request a moment ago. Refresh to see it.', 'ASSISTANCE_CHANGED');
    }
    // A server who seats a guest at a table nobody looks after takes it on
    // (the visit may only have opened with this seat).
    await tableOwnership.assertOwn(kitchen, { sessionId: session.table_session_id }, { claim: true }).catch(() => null);
    await activity.record(kitchen, {
      action: 'service.seat_assigned',
      target_type: 'table_session',
      target_id: session.table_session_id,
      summary: `Assigned seat ${seatNumber} at ${table.label} to a guest who asked for help`,
      details: { request_id: String(id), seat_number: seatNumber },
    });
    return {
      request: serviceRequestService.serialize(saved),
      assignment: {
        table_id: String(table._id),
        table_label: table.label,
        seat_number: seatNumber,
        table_session_id: session.table_session_id,
        customer_session_id: session.customer_session_id,
      },
    };
  }
}

module.exports = new SeatAssignmentService();
module.exports.MESSAGES = MESSAGES;
