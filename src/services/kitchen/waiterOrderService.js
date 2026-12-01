const crypto = require('crypto');
const ApiError = require('../../utils/ApiError');
const { parseOptionalText } = require('../../utils/vendorValidators');
const { DiningTable, Order, TableSession, Vendor, KitchenStaff } = require('../../models');
const config = require('../../config');
const access = require('../../config/kitchenAccess');
const tableService = require('./tableService');
const tableOrderService = require('./tableOrderService');
const diningSessionService = require('./diningSessionService');
const tablePaymentService = require('./tablePaymentService');
const tableOwnership = require('./tableOwnership');

const { hashKey } = diningSessionService;

/**
 * "Take customer order": a server enters an order for one guest at one seat,
 * from the restaurant's device, for a guest with no phone (or who prefers
 * it). It is an ordinary dine-in order:
 *
 * - The seat's own customer session: the guest's QR / typed / assigned one
 *   when they have it, otherwise a new one opened through the same atomic
 *   claim the QR code uses (`diningSessionService.open`, method 'waiter').
 * - Priced, split into department tickets and billed to that seat by
 *   `tableOrderService.createDineInOrder`, like a guest's own order.
 * - Marked `source: 'waiter'` with `placed_by`, and protected against double
 *   submission by a one-time key from the device (unique per kitchen).
 */

const SEAT_STATUS_LABELS = {
  available: 'Available',
  occupied: 'Occupied',
  order_placed: 'Order placed',
  preparing: 'Preparing',
  ready: 'Ready',
  served: 'Served',
  payment_pending: 'Payment pending',
  paid: 'Paid',
  unavailable: 'Unavailable',
};

const DONE_ITEM = ['served', 'handed_over', 'cancelled'];

function parseSeatNumber(raw) {
  const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw.trim()) : raw;
  if (!Number.isInteger(value) || value < 1 || value > 999) {
    throw ApiError.badRequest('Choose a valid seat number.', { seat_number: 'expected a whole number from 1' });
  }
  return value;
}

function parseEntryKey(raw) {
  if (typeof raw !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(raw)) {
    throw ApiError.badRequest('This order is missing its submission key. Refresh the page and try again.', {
      idempotency_key: 'expected 16-128 letters, digits, - or _',
    });
  }
  return hashKey(`waiter-entry:${raw}`);
}

const live = (entry, now = new Date()) => entry.status === 'active' && entry.expires_at > now;

/** Where the seat's guest is up to, from their own orders and balance only. */
function seatStatus({ seat, customerSession, orders, balance }) {
  if (seat.is_active === false) return 'unavailable';
  const active = orders.filter((order) => order.status !== 'cancelled');
  if (!customerSession && !active.length) return 'available';
  if (!active.length) return 'occupied';
  if (balance?.payment_status === 'payment_pending') return 'payment_pending';
  const items = active.flatMap((order) => order.items || []).filter((item) => item.service_status !== 'cancelled');
  if (items.some((item) => ['waiting_collection', 'collected'].includes(item.service_status))) return 'ready';
  if (items.some((item) => !DONE_ITEM.includes(item.service_status || 'pending'))) {
    const cooking = active.some((order) =>
      order.status === 'preparing' || (order.tickets || []).some((ticket) => ['accepted', 'preparing'].includes(ticket.status))
    );
    return cooking ? 'preparing' : 'order_placed';
  }
  if (balance && balance.payment_status === 'paid') return 'paid';
  return 'served';
}

function orderSummary(order) {
  const labels = config.orders.dineInStatusLabels;
  return {
    id: String(order._id),
    order_number: order.order_number,
    status: order.status,
    status_label: labels[order.status] || config.orders.statusLabels[order.status] || order.status,
    source: order.source,
    placed_by: order.placed_by?.name || null,
    total_rwf: order.total_rwf,
    payment_status: order.payment_status,
    created_at: order.created_at,
    items: (order.items || []).map((item) => ({
      name: item.name,
      quantity: item.quantity,
      options: (item.options || []).map((option) => option.name),
      note: item.note || '',
      department_name: item.department_name || null,
      service_status: item.service_status || 'pending',
      service_status_label: access.SERVICE_STATUS_LABELS[item.service_status || 'pending'] || item.service_status,
    })),
  };
}

class WaiterOrderService {
  /** GET /vendor/waiter/tables — the floor: every active table, its seats taken, its server. */
  async floor(kitchen) {
    kitchen.assert('service.order_for_guests');
    const tables = await DiningTable.find({ vendor_id: kitchen.vendorId, deleted_at: null, is_active: { $ne: false } }).lean();
    tables.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
    const sessions = await TableSession.find({ vendor_id: kitchen.vendorId, table_id: { $in: tables.map((t) => t._id) }, status: 'active' })
      .select('table_id server_id server_name customer_sessions')
      .lean();
    const byTable = new Map(sessions.map((s) => [String(s.table_id), s]));
    const restricted = tableOwnership.onlyOwnTables(kitchen);
    const me = String(kitchen.actor?.id || '');
    const staffIds = tables.map((t) => t.assigned_staff_id).filter(Boolean);
    const staffNames = new Map(
      (await KitchenStaff.find({ _id: { $in: staffIds }, vendor_id: kitchen.vendorId }).select('name').lean()).map((s) => [String(s._id), s.name])
    );
    const now = new Date();
    return {
      tables: tables.map((table) => {
        const visit = byTable.get(String(table._id));
        const serverId = visit?.server_id || table.assigned_staff_id || null;
        const serverName = visit?.server_id ? visit.server_name : table.assigned_staff_id ? staffNames.get(String(table.assigned_staff_id)) || '' : '';
        const seats = (table.seats || []).length || table.capacity || 0;
        const taken = (visit?.customer_sessions || []).filter((entry) => live(entry, now)).length;
        return {
          id: String(table._id),
          label: table.label,
          area: table.area || '',
          seats,
          seats_taken: taken,
          server: serverId ? { id: String(serverId), name: serverName || '' } : null,
          mine: Boolean(serverId && String(serverId) === me),
          can_order: !restricted || !serverId || String(serverId) === me,
        };
      }),
    };
  }

  /**
   * GET /vendor/waiter/tables/:table_id/seats — each seat with its own guest
   * session, status, orders and balance, so the server picks the right guest.
   */
  async seats(kitchen, tableId) {
    kitchen.assert('service.order_for_guests');
    const table = await tableService.loadForKitchen(kitchen.vendorId, tableId);
    const tableSession = await TableSession.findOne({ vendor_id: kitchen.vendorId, table_id: table._id, status: 'active' }).lean();
    const now = new Date();
    const liveSessions = (tableSession?.customer_sessions || []).filter((entry) => live(entry, now));
    const [orders, balances] = await Promise.all([
      tableSession
        ? Order.find({ table_session_id: tableSession._id, customer_session_id: { $in: liveSessions.map((s) => s._id) } }).sort({ created_at: 1 }).lean()
        : [],
      tableSession && liveSessions.length ? tablePaymentService.seatBalancesFor(tableSession, liveSessions) : [],
    ]);
    const restricted = tableOwnership.onlyOwnTables(kitchen);
    const serverId = tableSession?.server_id || table.assigned_staff_id || null;
    return {
      table: { id: String(table._id), label: table.label, area: table.area || '', is_active: table.is_active !== false },
      table_session_id: tableSession ? String(tableSession._id) : null,
      server: tableSession?.server_id ? { id: String(tableSession.server_id), name: tableSession.server_name || '' } : null,
      can_order: table.is_active !== false && (!restricted || !serverId || String(serverId) === String(kitchen.actor?.id)),
      seats: (table.seats || []).map((seat) => {
        const customerSession = liveSessions.find((entry) => entry.seat_number === seat.seat_number) || null;
        const seatOrders = customerSession ? orders.filter((o) => String(o.customer_session_id) === String(customerSession._id)) : [];
        const balance = customerSession ? balances.find((b) => b.customer_session_id === String(customerSession._id)) : null;
        const status = seatStatus({ seat, customerSession, orders: seatOrders, balance });
        return {
          seat_number: seat.seat_number,
          is_active: seat.is_active !== false,
          status,
          status_label: SEAT_STATUS_LABELS[status],
          customer_session_id: customerSession ? String(customerSession._id) : null,
          guest_name: customerSession?.guest_name || '',
          assignment_method: customerSession?.assignment_method || null,
          started_at: customerSession?.started_at || null,
          balance_rwf: balance?.balance_rwf ?? 0,
          paid_rwf: balance?.paid_rwf ?? 0,
          payment_status: balance?.payment_status || null,
          orders: seatOrders.map(orderSummary),
        };
      }),
    };
  }

  /** GET /vendor/waiter/tables/:table_id/menu — the very menu the table's guests see (same dishes, options, prices). */
  async menu(kitchen, tableId) {
    kitchen.assert('service.order_for_guests');
    const table = await tableService.loadForKitchen(kitchen.vendorId, tableId);
    const menu = await tableOrderService.menu(table.token);
    return {
      table: { id: String(table._id), label: table.label },
      kitchen: { name: menu.kitchen?.name || '' },
      menu: menu.kitchen?.menu || [],
      departments: menu.departments || [],
    };
  }

  /**
   * POST /vendor/waiter/tables/:table_id/seats/:seat_number/orders
   * { idempotency_key, customer_session_id (the seat's session the server saw, or null),
   *   items: [{ menu_item_id, quantity, option_ids, note, takeaway }], note, guest_name,
   *   expected_subtotal_rwf }
   */
  async order(kitchen, tableId, rawSeatNumber, body = {}) {
    kitchen.assert('service.order_for_guests');
    const entryKeyHash = parseEntryKey(body.idempotency_key);
    const seatNumber = parseSeatNumber(rawSeatNumber);

    // The same submission again (double tap, retry after a dropped connection).
    const repeat = await this.#repeat(kitchen, entryKeyHash, tableId, seatNumber);
    if (repeat) return repeat;

    const table = await tableService.loadForKitchen(kitchen.vendorId, tableId);
    if (table.is_active === false) throw ApiError.conflict(`${table.label} is not taking orders right now.`, 'TABLE_INACTIVE');
    const seat = (table.seats || []).find((entry) => entry.seat_number === seatNumber);
    if (!seat) throw ApiError.notFound(`${table.label} has no seat ${seatNumber}.`, 'SEAT_NOT_FOUND');
    if (seat.is_active === false) throw ApiError.conflict(`Seat ${seatNumber} at ${table.label} is not in use.`, 'SEAT_UNAVAILABLE');
    // Servers order only at their own tables; a table nobody looks after becomes theirs.
    await tableOwnership.assertOwn(kitchen, { tableId: table._id }, { claim: true });
    const vendor = await Vendor.findOne({ _id: kitchen.vendorId, deleted_at: null }).lean();
    if (!vendor || !vendor.is_active) throw ApiError.conflict('This kitchen is not taking orders right now.', 'VENDOR_UNAVAILABLE');

    // Check the order before touching the seat: nothing is created for an order that would fail.
    const lines = tableOrderService.parseLines(body);
    const note = parseOptionalText(body.note, { field: 'note', max: 300 }) || '';
    const { subtotal } = await tableOrderService.priceLines(vendor, lines);
    if (body.expected_subtotal_rwf !== undefined && body.expected_subtotal_rwf !== null && Number(body.expected_subtotal_rwf) !== subtotal) {
      throw new ApiError(
        409,
        'PRICES_CHANGED',
        `Prices changed since the menu was opened. This order now comes to RWF ${subtotal.toLocaleString('en-US')}. Check it with the guest and send again.`,
        { subtotal_rwf: subtotal }
      );
    }

    // The seat's guest: the one the server saw on screen, never someone else.
    const expected = body.customer_session_id ? String(body.customer_session_id) : null;
    let current = await this.#liveSeat(kitchen.vendorId, table._id, seatNumber);
    if (String(current?.customerSession._id || '') !== String(expected || '')) throw this.#seatChanged(table, seatNumber);

    let createdSession = null;
    if (!current) {
      const guestName = parseOptionalText(body.guest_name, { field: 'guest_name', max: 40 }) || '';
      let opened;
      try {
        // No phone, so no device key: a random one that is never kept.
        opened = await diningSessionService.open(
          { ...table, _qr_seat_number: seatNumber, _qr_seat_token_current: true },
          vendor,
          { guest_name: guestName },
          null,
          null,
          { method: 'waiter', keyHash: hashKey(crypto.randomBytes(32).toString('base64url')), reportCreated: true }
        );
      } catch (error) {
        // Someone (a QR scan, another server) took the seat a moment ago.
        if (error instanceof ApiError && error.code === 'SEAT_SESSION_OCCUPIED') throw this.#seatChanged(table, seatNumber);
        throw error;
      }
      if (opened.created) createdSession = opened;
      current = await this.#liveSeat(kitchen.vendorId, table._id, seatNumber);
      if (!current || String(current.customerSession._id) !== opened.customer_session_id) throw this.#seatChanged(table, seatNumber);
    }
    const { tableSession, customerSession } = current;

    if (await Order.exists({
      table_session_id: tableSession._id,
      customer_session_id: customerSession._id,
      status: { $ne: 'cancelled' },
      payment_lock_id: { $ne: null },
    })) {
      throw ApiError.conflict('A payment is being processed for this seat. Wait for its result before adding another order.', 'SEAT_PAYMENT_PENDING');
    }

    let order;
    try {
      ({ order } = await tableOrderService.createDineInOrder({
        vendor,
        table,
        session: tableSession,
        seat: customerSession,
        lines,
        guestName: customerSession.guest_name || '',
        note,
        source: 'staff',
        actor: kitchen.actor,
        entryKeyHash,
      }));
    } catch (error) {
      // A duplicate submission that raced this one already created the order.
      if (error?.code === 11000 && /entry_key_hash/.test(String(error.message))) {
        const raced = await this.#repeat(kitchen, entryKeyHash, tableId, seatNumber);
        if (raced) return raced;
      }
      // A seat opened only for this order must not stay behind empty.
      if (createdSession) await this.#releaseEmptySeat(createdSession);
      throw error;
    }
    // The visit may have opened with this order: a server who took it on now looks after it.
    await tableOwnership.assertOwn(kitchen, { sessionId: tableSession._id }, { claim: true }).catch(() => null);
    return this.#result(kitchen, order, table._id, seatNumber, false);
  }

  #seatChanged(table, seatNumber) {
    return ApiError.conflict(
      `Seat ${seatNumber} at ${table.label} changed since you opened it (a guest started or ended a session there). Check the seat with the guest and try again.`,
      'SEAT_CHANGED'
    );
  }

  async #liveSeat(vendorId, tableId, seatNumber) {
    const tableSession = await TableSession.findOne({ vendor_id: vendorId, table_id: tableId, status: 'active' }).lean();
    const customerSession = (tableSession?.customer_sessions || []).find((entry) => entry.seat_number === seatNumber && live(entry));
    return tableSession && customerSession ? { tableSession, customerSession } : null;
  }

  async #releaseEmptySeat(opened) {
    const hasOrder = await Order.exists({ customer_session_id: opened.customer_session_id });
    if (hasOrder) return;
    await TableSession.updateOne(
      { _id: opened.table_session_id, customer_sessions: { $elemMatch: { _id: opened.customer_session_id, status: 'active' } } },
      { $set: { 'customer_sessions.$.status': 'closed', 'customer_sessions.$.closed_at': new Date() } }
    );
  }

  async #repeat(kitchen, entryKeyHash, tableId, seatNumber) {
    const prior = await Order.findOne({ vendor_id: kitchen.vendorId, entry_key_hash: entryKeyHash }).lean();
    if (!prior) return null;
    if (String(prior.table?.table_id) !== String(tableId) || prior.table?.seat_number !== seatNumber) {
      throw ApiError.conflict('This submission was already used for another seat. Refresh and start the order again.', 'IDEMPOTENCY_KEY_REUSED');
    }
    return this.#result(kitchen, prior, prior.table.table_id, seatNumber, true);
  }

  async #result(kitchen, order, tableId, seatNumber, alreadySubmitted) {
    const view = await this.seats(kitchen, tableId).catch(() => null);
    return {
      already_submitted: alreadySubmitted,
      order: { ...orderSummary(order), table_label: order.table?.label || '', seat_number: order.table?.seat_number ?? seatNumber },
      seat: view?.seats.find((entry) => entry.seat_number === seatNumber) || null,
    };
  }
}

module.exports = new WaiterOrderService();
module.exports.SEAT_STATUS_LABELS = SEAT_STATUS_LABELS;
module.exports.seatStatus = seatStatus;
