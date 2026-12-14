const mongoose = require('mongoose');
const { runInBackground } = require('../../utils/background');
const ApiError = require('../../utils/ApiError');
const { parseObjectId, parseOptionalText } = require('../../utils/vendorValidators');
const { Order, Vendor, Refund } = require('../../models');
const alerts = require('./alertService');
const activity = require('./activityService');

/**
 * Changing an order after it was placed: fewer of a dish, or a dish taken off.
 * (Adding is ordering more: at a table the new order joins the same bill;
 * staff can also add straight onto an order, orderOpsService.addItem.)
 *
 * Where the dish is decides what happens:
 *  - its department hasn't accepted it yet: the change happens now;
 *  - it is being made: a customer asks, and the department answers (stop it,
 *    or "too late, it's made"); staff allowed to edit orders change it at
 *    once, and the department is told to stop;
 *  - it is made (ready, collected, served): it can't come off here. A manager
 *    can take it off the bill with a discount.
 *
 * Money: a bill paid at the restaurant, not yet paid, goes down. An order paid
 * in the app gets the difference back (while the kitchen's money is still
 * held). A bill already paid at the restaurant, a two-part (deposit) order or
 * a payment still in progress can't change here.
 */
const OPEN = ['pending', 'accepted', 'preparing'];
const ANSWER = ['kitchen.start_preparation', 'kitchen.update_progress', 'kitchen.cancel_tasks', 'orders.remove_items', 'orders.edit'];
const live = (order) => (order.items || []).filter((i) => i.service_status !== 'cancelled');
const ticketOf = (order, item) => (order.tickets || []).find((t) => String(t._id) === String(item.ticket_id));
const pendingFor = (order, item) => (order.change_requests || []).find((r) => r.status === 'pending' && String(r.item_id) === String(item._id));
const atRestaurant = (order) => order.payment_method === 'in_person';
const STATUS_LABELS = { pending: 'Waiting for the kitchen', approved: 'Done', declined: 'Too late: already being made' };

/** free: not started (changes now) · in_prep: being made (needs the department) · made · gone. */
function stateOf(order, item) {
  if (!item || item.service_status === 'cancelled') return 'gone';
  if ((item.service_status || 'pending') !== 'pending') return 'made';
  const ticket = ticketOf(order, item);
  if (!ticket || ticket.status === 'pending') return 'free';
  if (ticket.status === 'accepted' || ticket.status === 'preparing') return 'in_prep';
  return ticket.status === 'cancelled' ? 'gone' : 'made';
}

/** How the money follows a smaller order: 'bill' (lower the bill) or 'refund'; otherwise why it can't. */
function moneyMode(order) {
  if (['cancelled', 'delivered'].includes(order.status)) return { blocked: `This order is already ${order.status === 'cancelled' ? 'cancelled' : 'completed'}.`, code: 'ORDER_CLOSED' };
  if (order.deposit?.deposit_rwf != null) return { blocked: 'This order was paid in two parts. Contact the kitchen to change it.', code: 'ORDER_CHANGE_UNAVAILABLE' };
  if (order.payment_lock_id) return { blocked: 'A payment is being processed for this order. Wait for its result.', code: 'SEAT_PAYMENT_PENDING' };
  if (atRestaurant(order)) {
    if (order.payment_status === 'paid') return { blocked: 'This bill is already paid. Ask your server: they can refund it.', code: 'ORDER_ALREADY_PAID' };
    return { mode: 'bill' };
  }
  if (order.payment_status !== 'paid') return { blocked: 'Wait for your payment to finish before changing the order.', code: 'PAYMENT_PENDING' };
  if (order.settlement_status !== 'held') return { blocked: 'This order is already settled. Contact support.', code: 'ORDER_CHANGE_UNAVAILABLE' };
  return { mode: 'refund' };
}

/** For each dish on the customer's page: can it change now, by asking, or not at all. */
function itemChange(order, item) {
  const state = stateOf(order, item);
  if (state === 'gone') return null;
  if (moneyMode(order).blocked) return { mode: null, reason: moneyMode(order).blocked };
  if (pendingFor(order, item)) return { mode: null, reason: 'Waiting for the kitchen to answer your change.' };
  if (state === 'made') return { mode: null, reason: 'Already made.' };
  return { mode: state === 'free' ? 'now' : 'ask', reason: state === 'free' ? '' : 'Already being made: the kitchen will answer.' };
}

/** The change requests, for the customer's page and the department's ticket. */
function serialize(order, { ticketId } = {}) {
  return (order.change_requests || [])
    .filter((r) => !ticketId || String(r.ticket_id) === String(ticketId))
    .map((r) => ({
      id: String(r._id),
      item_id: String(r.item_id),
      item_name: r.item_name,
      department_name: r.department_name || '',
      quantity_from: r.quantity_from,
      quantity_to: r.quantity_to,
      summary: r.quantity_to === 0 ? `Remove ${r.quantity_from}× ${r.item_name}` : `${r.item_name}: ${r.quantity_from} → ${r.quantity_to}`,
      status: r.status,
      status_label: STATUS_LABELS[r.status],
      answer_note: r.answer_note || '',
      refund_rwf: r.refund_rwf || 0,
      requested_by: r.requested_by?.name || '',
      created_at: r.created_at,
      answered_at: r.answered_at || null,
    }));
}

function parseQuantity(raw, item) {
  const quantity = Number(raw);
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > 50) throw ApiError.badRequest('Quantities are 0 (remove) to 50.', { quantity: 'expected 0-50' });
  if (quantity === item.quantity) throw ApiError.badRequest('That is already the quantity.', { quantity: 'unchanged' });
  return quantity;
}

function tell(order, title, body) {
  if (!order.customer_id) return; // a guest at a table sees it on the table page
  runInBackground('orderChangeService: notifyCustomerOrder', require('../notificationService')
    .notifyCustomerOrder(order.customer_id, { orderId: order._id, orderNumber: order.order_number, title, body }));
}

const money = (rwf) => `RWF ${Number(rwf || 0).toLocaleString('en-US')}`;
const describe = (item, quantity) => (quantity === 0 ? `${item.quantity}× ${item.name} removed` : `${item.name}: ${item.quantity} → ${quantity}`);

class OrderChangeService {
  stateOf(order, item) {
    return stateOf(order, item);
  }

  itemChange(order, item) {
    return itemChange(order, item);
  }

  serialize(order, options) {
    return serialize(order, options);
  }

  /**
   * A customer (or a guest whose key was checked) changes a dish:
   * `{ item_id, quantity }`, 0 to remove. Returns { result: 'changed' | 'asked' }.
   */
  async fromCustomer(order, body = {}, actor) {
    const item = live(order).find((i) => String(i._id) === String(parseObjectId(body.item_id, 'item_id')));
    if (!item) throw ApiError.notFound('That dish is not on this order.', 'ORDER_ITEM_NOT_FOUND');
    const quantity = parseQuantity(body.quantity, item);
    if (quantity > item.quantity) {
      throw ApiError.conflict(order.fulfillment === 'dine_in' ? 'To have more, order it again: it joins the same bill.' : 'To have more, place another order.', 'ORDER_ADD_SEPARATELY');
    }
    const pay = moneyMode(order);
    if (pay.blocked) throw ApiError.conflict(pay.blocked, pay.code);
    if (pendingFor(order, item)) throw ApiError.conflict('You already asked to change this dish. Wait for the kitchen to answer.', 'CHANGE_PENDING');
    const state = stateOf(order, item);
    if (state === 'made') throw ApiError.conflict(`${item.name} is already made, so it can't come off. Ask your server.`, 'ITEM_ALREADY_MADE');
    if (state === 'free') {
      if (pay.mode === 'refund' && quantity === 0 && live(order).length === 1) {
        throw ApiError.conflict('This is the only dish on the order: cancel the order instead.', 'LAST_ITEM');
      }
      const vendor = await Vendor.findById(order.vendor_id);
      if (quantity === 0 && live(order).length === 1) {
        // A table guest taking off their only dish: the order is cancelled.
        await require('../vendorOrderService').applyStatus(vendor, order, 'cancelled', { note: `The guest took off ${item.name}`, actor });
        await alerts.emit(order.vendor_id, 'order_alerts', { title: `${order.table?.label || order.order_number}: order cancelled by the guest`, body: `${item.name} was the only dish.`, link: '/vendor-dashboard/kitchen', permission: 'kitchen.view_queue', departmentId: ticketOf(order, item)?.department_id || null });
        await this.#tellServer(order, `${order.table?.label || order.order_number}: order cancelled by the guest`, `${item.name} was the only dish.`);
        return { result: 'cancelled', refund_rwf: 0 };
      }
      const { refund } = await this.apply(vendor, order, item, quantity, actor);
      const ticket = ticketOf(order, item);
      const where = order.table?.label || order.order_number;
      await alerts.emit(order.vendor_id, 'order_alerts', {
        title: `${where}: ${describe(item, quantity)}`,
        body: `The customer changed it before you started.${refund ? ` ${money(refund)} goes back to them.` : ''}`,
        link: '/vendor-dashboard/kitchen',
        permission: 'kitchen.view_queue',
        departmentId: ticket?.department_id || null,
        admins: false,
      });
      await this.#tellServer(order, `${where}: ${describe(item, quantity)}`, 'Changed by the guest.');
      return { result: 'changed', refund_rwf: refund };
    }
    // Being made: the department decides.
    const ticket = ticketOf(order, item);
    const request = {
      _id: new mongoose.Types.ObjectId(),
      item_id: item._id,
      ticket_id: ticket?._id || null,
      department_name: ticket?.department_name || item.department_name || '',
      item_name: item.name,
      quantity_from: item.quantity,
      quantity_to: quantity,
      status: 'pending',
      requested_by: actor,
      created_at: new Date(),
    };
    const saved = await Order.updateOne(
      { _id: order._id, change_requests: { $not: { $elemMatch: { item_id: item._id, status: 'pending' } } } },
      { $push: { change_requests: { $each: [request], $slice: -30 } } }
    );
    if (!saved.modifiedCount) throw ApiError.conflict('You already asked to change this dish. Wait for the kitchen to answer.', 'CHANGE_PENDING');
    const where = order.table?.label || order.order_number;
    const title = `${where} asks: ${quantity === 0 ? `remove ${item.quantity}× ${item.name}` : `${item.name} ${item.quantity} → ${quantity}`}`;
    await alerts.emit(order.vendor_id, 'order_alerts', {
      title,
      body: `${ticket?.code || 'The ticket'} is already started. Stop it, or say it's too late.`,
      link: '/vendor-dashboard/kitchen',
      permission: 'kitchen.view_queue',
      departmentId: ticket?.department_id || null,
    });
    await this.#tellServer(order, title, 'The kitchen is answering.');
    runInBackground('orderChangeService: recordSystem', activity.recordSystem(order.vendor_id, { action: 'order.change_asked', target_type: 'order', target_id: order._id, summary: `${order.order_number}: ${title}` }, actor));
    return { result: 'asked', refund_rwf: 0 };
  }

  /** The department answers a customer's change: stop it (`accept: true`) or "too late". */
  async answer(kitchen, orderId, changeId, body = {}) {
    const id = parseObjectId(orderId, 'order_id');
    const order = await Order.findOne({ _id: id, vendor_id: kitchen.vendorId }).lean();
    if (!order) throw ApiError.notFound('Order not found.', 'ORDER_NOT_FOUND');
    const rid = parseObjectId(changeId, 'change_id');
    const request = (order.change_requests || []).find((r) => String(r._id) === String(rid));
    if (!request) throw ApiError.notFound('That change was not found.', 'CHANGE_NOT_FOUND');
    const ticket = (order.tickets || []).find((t) => String(t._id) === String(request.ticket_id));
    const department = ticket?.department_id ? String(ticket.department_id) : null;
    // Whoever prepares this ticket answers (or a manager who edits orders).
    if (!ANSWER.some((p) => kitchen.can(p, department))) kitchen.assert('kitchen.update_progress', department);
    if (request.status !== 'pending') throw ApiError.conflict('This change was already answered.', 'CHANGE_ANSWERED');
    if (typeof body.accept !== 'boolean') throw ApiError.badRequest('Say whether you can make the change.', { accept: 'expected true or false' });
    const note = parseOptionalText(body.note, { field: 'note', max: 200 }) || '';
    const item = (order.items || []).find((i) => String(i._id) === String(request.item_id));
    let accept = body.accept;
    let refund = 0;
    let reason = note;
    if (accept) {
      const state = stateOf(order, item);
      const pay = moneyMode(order);
      if (state === 'gone') {
        reason = 'It was already taken off.';
      } else if (state === 'made') {
        throw ApiError.conflict(`${item.name} is already made. Answer "too late" instead.`, 'ITEM_ALREADY_MADE');
      } else if (pay.blocked) {
        throw ApiError.conflict(pay.blocked, pay.code);
      } else {
        const vendor = await Vendor.findById(order.vendor_id);
        // The quantity may have changed since the request (staff edited it).
        const to = Math.min(request.quantity_to, item.quantity);
        if (to === 0 && live(order).length === 1) {
          if (pay.mode === 'refund') {
            accept = false;
            reason = 'This was the last dish: cancel the order to get your money back.';
          } else {
            await require('../vendorOrderService').applyStatus(vendor, order, 'cancelled', { note: `The guest took off the last dish (${item.name})`, actor: kitchen.actor });
          }
        } else if (to !== item.quantity) {
          ({ refund } = await this.apply(vendor, order, item, to, kitchen.actor, { stopped: true }));
        }
      }
    }
    const answered = await Order.updateOne(
      { _id: order._id, change_requests: { $elemMatch: { _id: rid, status: 'pending' } } },
      {
        $set: {
          'change_requests.$.status': accept ? 'approved' : 'declined',
          'change_requests.$.answered_by': kitchen.actor,
          'change_requests.$.answer_note': reason,
          'change_requests.$.refund_rwf': refund,
          'change_requests.$.answered_at': new Date(),
        },
      }
    );
    if (!answered.modifiedCount) throw ApiError.conflict('This change was already answered.', 'CHANGE_ANSWERED');
    const summary = request.quantity_to === 0 ? `${request.item_name} removed` : `${request.item_name}: ${request.quantity_from} → ${request.quantity_to}`;
    tell(
      order,
      accept ? `${order.order_number}: ${summary}` : `${order.order_number}: ${request.item_name} is already being made`,
      accept ? (refund ? `${money(refund)} goes back to you.` : 'Your bill was updated.') : reason || "The kitchen couldn't stop it in time, so it stays on your order."
    );
    await this.#tellServer(order, `${order.table?.label || order.order_number}: ${accept ? summary : `kept ${request.item_name} (too late)`}`, `Answered by ${kitchen.actor.name}.`);
    runInBackground('orderChangeService: record', activity.record(kitchen, { action: accept ? 'order.change_approved' : 'order.change_declined', target_type: 'order', target_id: order._id, summary: `${order.order_number}: ${accept ? summary : `kept ${request.item_name}`}`, department_id: ticket?.department_id || null }));
    // Only the answer: department staff don't see the order's prices.
    const fresh = await Order.findById(order._id).lean();
    return { change: serialize(fresh).find((r) => r.id === String(rid)), order_status: fresh.status };
  }

  /**
   * Staff take a dish off or change its quantity (orderOpsService). A dish
   * already made can't come off; one being made can, and its department is
   * told to stop. A paid app order gets the difference refunded, which also
   * needs a refund permission.
   */
  async fromStaff(kitchen, order, item, quantity) {
    const pay = moneyMode(order);
    if (pay.blocked) throw ApiError.conflict(pay.blocked, pay.code);
    const state = stateOf(order, item);
    if (state === 'gone') throw ApiError.notFound('Item not found on this order.', 'ORDER_ITEM_NOT_FOUND');
    if (state === 'made') throw ApiError.conflict(`${item.name} is already made. Give a discount on the bill instead.`, 'ITEM_PREPARED');
    if (pay.mode === 'refund') {
      if (quantity > item.quantity) throw ApiError.conflict('This order was paid in the app: anything extra is a new order.', 'ORDER_PAID_ONLINE');
      if (!['orders.refunds', 'invoices.refund'].some((p) => kitchen.can(p))) kitchen.assert('orders.refunds');
    }
    if (quantity === 0 && live(order).length === 1) throw ApiError.conflict('This is the last item: cancel the order instead.', 'LAST_ITEM');
    const vendor = await Vendor.findById(order.vendor_id);
    const result = await this.apply(vendor, order, item, quantity, kitchen.actor, { stopped: state === 'in_prep' });
    const ticket = ticketOf(order, item);
    const where = order.table?.label || order.order_number;
    if (state === 'in_prep' || quantity > item.quantity) {
      await alerts.emit(order.vendor_id, 'order_alerts', {
        title: quantity < item.quantity ? `Stop: ${where} ${describe(item, quantity)}` : `${where}: ${describe(item, quantity)}`,
        body: `${ticket?.code || 'Ticket'} changed by ${kitchen.actor.name}.`,
        link: '/vendor-dashboard/kitchen',
        permission: 'kitchen.view_queue',
        departmentId: ticket?.department_id || null,
        admins: false,
      });
    }
    tell(order, `${order.order_number} was changed`, `${describe(item, quantity)} by ${kitchen.actor.name}.${result.refund ? ` ${money(result.refund)} goes back to you.` : ''}`);
    return result;
  }

  /** Writes the change: the dish, its ticket, the totals, the bill or the refund. */
  async apply(vendor, order, item, quantity, actor, { stopped = false } = {}) {
    const mode = moneyMode(order);
    if (mode.blocked) throw ApiError.conflict(mode.blocked, mode.code);
    const items = order.items.map((i) => {
      if (String(i._id) !== String(item._id)) return i;
      return quantity === 0 ? { ...i, service_status: 'cancelled' } : { ...i, quantity, subtotal_rwf: i.price_rwf * quantity };
    });
    const tickets = order.tickets.map((t) =>
      !OPEN.includes(t.status) || items.some((i) => String(i.ticket_id) === String(t._id) && i.service_status !== 'cancelled')
        ? t
        : { ...t, status: 'cancelled', cancelled_at: new Date(), cancel_reason: stopped ? 'Stopped: the order changed' : 'The order changed' }
    );
    const note = `${describe(item, quantity)} (${actor?.name || 'customer'})`;
    const before = item.subtotal_rwf;
    const after = quantity === 0 ? 0 : item.price_rwf * quantity;
    const difference = before - after; // positive: the order costs less
    const set = { items, tickets };
    const filter = { _id: order._id, updated_at: order.updated_at };
    let refund = 0;
    if (mode.mode === 'bill') {
      const subtotal = items.filter((i) => i.service_status !== 'cancelled').reduce((sum, i) => sum + i.subtotal_rwf, 0);
      Object.assign(set, { subtotal_rwf: subtotal, total_rwf: subtotal + (order.delivery_fee_rwf || 0) });
      filter.payment_status = { $ne: 'paid' };
    } else {
      if (difference <= 0) throw ApiError.conflict('This order was paid in the app: anything extra is a new order.', 'ORDER_PAID_ONLINE');
      const sent = await Refund.exists({ order_id: order._id, kind: 'order_change', status: { $ne: 'pending' } });
      if (sent) throw ApiError.conflict('Part of this order was already refunded. Contact support to change it again.', 'ORDER_CHANGE_UNAVAILABLE');
      const settlementService = require('../settlementService');
      const subtotal = Math.max(0, (order.subtotal_rwf || 0) - difference);
      const split = settlementService.splitForPercent({ ...order, subtotal_rwf: subtotal }, order.commission_percent || 0);
      Object.assign(set, {
        subtotal_rwf: subtotal,
        total_rwf: Math.max(0, (order.total_rwf || 0) - difference),
        // What the customer actually paid stays known, so a later cancel refunds only the rest.
        amount_paid_rwf: order.amount_paid_rwf ?? order.total_rwf,
        commission_rwf: split.commissionRwf,
        vendor_payout_rwf: split.vendorPayout,
      });
      filter.settlement_status = 'held';
      refund = difference;
    }
    const saved = await Order.findOneAndUpdate(
      filter,
      { $set: set, $push: { status_history: { status: order.status, at: new Date(), note: refund ? `${note}: ${money(refund)} refunded` : note } } },
      { returnDocument: 'after' }
    ).lean();
    if (!saved) throw ApiError.conflict('This order was just changed by someone else. Refresh and try again.', 'ORDER_CHANGED');
    if (refund) await require('../refundService').openItemRefund(saved, { amountRwf: refund, reason: note, kind: 'order_change' });
    await require('./invoiceService').syncOrderLines(order._id).catch(() => null);
    await require('./ticketService').syncParent(vendor, saved);
    runInBackground('orderChangeService: recordSystem', activity.recordSystem(order.vendor_id, { action: 'order.edited', target_type: 'order', target_id: order._id, summary: `${order.order_number}: ${note}` }, actor || { type: 'customer', name: 'Customer' }));
    return { order: await Order.findById(order._id).lean(), refund };
  }

  /**
   * The customer's unanswered changes for the kitchen's order screen (the
   * app works on whole orders): only this person's departments when they are
   * limited to some, and whether they may answer each.
   */
  forKitchen(order, kitchen, departments = null) {
    const tickets = new Map((order.tickets || []).map((t) => [String(t._id), t]));
    return serialize(order)
      .filter((r) => r.status === 'pending')
      .map((r) => {
        const raw = order.change_requests.find((c) => String(c._id) === r.id);
        const department = tickets.get(String(raw.ticket_id))?.department_id;
        const departmentId = department ? String(department) : null;
        return { ...r, department_id: departmentId, can_answer: !kitchen || ANSWER.some((p) => kitchen.can(p, departmentId)) };
      })
      .filter((r) => !departments || (r.department_id && departments.has(r.department_id)));
  }

  /** Every unanswered change on this order is closed as "already made" (the order went ready without an answer). */
  async closeAsMade(orderId, actor = { type: 'system', name: 'System' }) {
    const order = await Order.findById(orderId).lean();
    const open = (order?.change_requests || []).filter((r) => r.status === 'pending');
    if (!open.length) return;
    const note = 'It was already made.';
    await Order.updateOne(
      { _id: order._id },
      { $set: { 'change_requests.$[r].status': 'declined', 'change_requests.$[r].answer_note': note, 'change_requests.$[r].answered_by': actor, 'change_requests.$[r].answered_at': new Date() } },
      { arrayFilters: [{ 'r.status': 'pending' }] }
    );
    for (const r of open) tell(order, `${order.order_number}: ${r.item_name} is already made`, `${note} It stays on your order.`);
  }

  /** The table's server (or the order's), so the floor knows too. */
  #tellServer(order, title, body) {
    const staffId = order.assigned_staff?.type === 'staff' ? order.assigned_staff.id : null;
    if (staffId) return alerts.toStaff(order.vendor_id, staffId, { title, body, link: '/vendor-dashboard/my-tables' });
    return null;
  }
}

module.exports = new OrderChangeService();
module.exports.stateOf = stateOf;
module.exports.serialize = serialize;
