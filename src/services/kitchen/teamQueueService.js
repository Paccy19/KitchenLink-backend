const { runInBackground } = require('../../utils/background');
const mongoose = require('mongoose');
const { KIGALI_OFFSET_HOURS, startOfDay } = require('../../utils/time');
const ApiError = require('../../utils/ApiError');
const { parseObjectId, parseOptionalText } = require('../../utils/vendorValidators');
const { Order, Vendor, Department, KitchenStaff, StaffNotification } = require('../../models');
const ticketService = require('./ticketService');
const serviceService = require('./serviceService');
const departmentService = require('./departmentService');
const tableOwnership = require('./tableOwnership');
const activity = require('./activityService');

/**
 * Team inbox as an action queue: every team member sees the department
 * tickets they can act on, with the actions their role allows.
 *
 * A ticket's queue stage comes from the ticket and its items:
 *   new (pending) → preparing (accepted / preparing) → ready → picked_up → served
 * plus declined (waiting for a manager). Every action goes through the existing
 * ticket and service code, so permissions, payment rules, table ownership,
 * history and the order's derived status work as everywhere else.
 *
 * Who sees and does what (checked again on every action):
 * - department staff: accept / decline / mark ready, for their departments' tickets;
 * - waiters: ready dine-in tickets of their tables (or tables nobody has): pick up, then serve;
 * - managers (kitchen.assign_tasks, or administrators): everything, plus reopen and override.
 */

const DECLINE_REASONS = { out_of_stock: 'Out of stock', too_busy: 'Too busy', other: 'Other' };
const OVERRIDE_TO = ['new', 'preparing', 'ready', 'served', 'cancelled'];
const ACCEPT = ['kitchen.accept_tasks', 'kitchen.update_progress'];
const PREPARE = ['kitchen.accept_tasks', 'kitchen.update_progress', 'kitchen.start_preparation', 'kitchen.mark_ready'];
const DONE_ITEM = ['served', 'handed_over'];
const ON_THE_ROAD = ['assigned', 'picked_up', 'out_for_delivery', 'delivered'];
// Actions that move a ticket along (the rest are a manager's tools).
const PRIMARY = ['accept', 'ready', 'pick_up', 'serve', 'reopen'];
// A manager: an administrator, or whoever coordinates the floor and kitchen
// (the kitchen manager template holds orders.cancel; the service supervisor
// orders.assign_employees). The same people the table-ownership rules exempt.
const MANAGER_PERMISSIONS = ['kitchen.assign_tasks', 'orders.cancel', 'orders.assign_employees'];
const isManager = (kitchen, dept) => kitchen.isAdmin || MANAGER_PERMISSIONS.some((p) => kitchen.can(p, dept));

const deptOf = (ticket) => (ticket.department_id ? String(ticket.department_id) : null);
const itemsOf = (order, ticket) => (order.items || []).filter((i) => String(i.ticket_id) === String(ticket._id) && i.service_status !== 'cancelled');
const actorName = (actor) => actor?.name || '';
const kigaliDayStart = (now = new Date()) => startOfDay(now, KIGALI_OFFSET_HOURS);

/** The ticket's stage in the queue. */
function stageOf(order, ticket) {
  if (ticket.status === 'cancelled') return 'cancelled';
  if (ticket.status === 'declined') return 'declined';
  if (ticket.status === 'pending') return 'new';
  if (ticket.status === 'accepted' || ticket.status === 'preparing') return 'preparing';
  // Ready: where its items are now. A delivery or pickup order that left is done.
  if (ON_THE_ROAD.includes(order.status)) return 'served';
  const items = itemsOf(order, ticket);
  if (items.length && items.every((i) => DONE_ITEM.includes(i.service_status))) return 'served';
  if (items.length && items.every((i) => ['collected', ...DONE_ITEM].includes(i.service_status))) return 'picked_up';
  return 'ready';
}

/** What this person may do with the ticket's department (store tickets: the pickers). */
function abilities(kitchen, order, ticket) {
  const dept = deptOf(ticket);
  const store = ticket.kind === 'store';
  const can = (permissions) => permissions.some((p) => kitchen.can(p, store ? undefined : dept));
  const prepares = store ? can(['picking.confirm_items', 'picking.complete']) : can(PREPARE);
  const manager = isManager(kitchen, store ? undefined : dept);
  const dineIn = order.fulfillment === 'dine_in';
  // Servers act only at their own tables (or tables nobody looks after yet).
  const me = String(kitchen.actor?.id || '');
  const myTable = !tableOwnership.onlyOwnTables(kitchen) || !order.assigned_staff?.id || String(order.assigned_staff.id) === me;
  return {
    prepares,
    manager,
    accept: store ? can(['picking.confirm_items']) : can(ACCEPT),
    ready: store ? can(['picking.complete']) : can(['kitchen.mark_ready']),
    decline: store ? can(['picking.confirm_items']) : can([...ACCEPT, 'kitchen.cancel_tasks']),
    pickUp: dineIn && myTable && (kitchen.can('service.collect') || (!store && kitchen.can('kitchen.item_handover', dept))),
    serve: dineIn && myTable && kitchen.can('service.serve'),
  };
}

/** The buttons this person gets for the ticket, main action first. */
function actionsFor(kitchen, order, ticket, stage = stageOf(order, ticket)) {
  const a = abilities(kitchen, order, ticket);
  const out = [];
  if (stage === 'new') {
    if (a.accept) out.push('accept');
    if (a.decline) out.push('decline');
  } else if (stage === 'preparing') {
    if (a.ready) out.push('ready');
    if (a.decline) out.push('decline');
  } else if (stage === 'ready') {
    if (a.pickUp) out.push('pick_up');
  } else if (stage === 'picked_up') {
    if (a.serve) out.push('serve');
  } else if (stage === 'declined' && a.manager) {
    out.push('reopen');
  }
  if (a.manager && !['served', 'cancelled'].includes(stage)) out.push('reassign', 'override');
  return out;
}

/** Can this person see the ticket at all? */
function visible(kitchen, order, ticket, stage) {
  const a = abilities(kitchen, order, ticket);
  if (a.manager || a.prepares) return true;
  // Waiters: from the moment it is ready.
  return ['ready', 'picked_up', 'served'].includes(stage) && (a.pickUp || a.serve);
}

function destination(order) {
  if (order.fulfillment === 'dine_in') {
    return { kind: 'table', label: order.table?.label || 'Table', table_label: order.table?.label || null, seat_number: order.table?.seat_number ?? null };
  }
  if (order.fulfillment === 'pickup') return { kind: 'pickup', label: 'Pickup', at: order.scheduled_for || null };
  return { kind: 'delivery', label: 'Delivery', at: order.scheduled_for || null };
}

function view(kitchen, order, ticket) {
  const stage = stageOf(order, ticket);
  return {
    id: String(ticket._id),
    order_id: String(order._id),
    order_number: order.order_number,
    code: ticket.code,
    kind: ticket.kind || 'preparation',
    department: { id: deptOf(ticket), name: ticket.department_name || 'Kitchen' },
    status: stage,
    ticket_status: ticket.status,
    destination: destination(order),
    source: order.source || null,
    items: itemsOf(order, ticket).map((item) => ({
      id: String(item._id),
      name: item.name,
      quantity: item.quantity,
      options: (item.options || []).map((o) => o.name),
      note: item.note || '',
      takeaway: Boolean(item.takeaway),
      service_status: item.service_status || 'pending',
    })),
    note: order.delivery_location?.note || '',
    // The rest of the order goes to other departments ("Croissants go to Bakery").
    other_parts: (order.tickets || [])
      .filter((t) => String(t._id) !== String(ticket._id) && t.status !== 'cancelled')
      .map((t) => ({ department_name: t.department_name || 'Kitchen', status: stageOf(order, t) })),
    waiter: order.assigned_staff?.name ? { id: order.assigned_staff.id || null, name: order.assigned_staff.name } : null,
    paused: Boolean(ticket.paused),
    created_at: order.created_at,
    accepted_at: ticket.accepted_at || null,
    accepted_by: actorName(ticket.accepted_by) || ticket.assigned_staff_name || null,
    ready_at: ticket.ready_at || null,
    picked_up_at: ticket.picked_up_at || null,
    picked_up_by: actorName(ticket.picked_up_by) || null,
    served_at: ticket.served_at || null,
    declined: ticket.status === 'declined'
      ? { reason: ticket.decline_reason, reason_label: DECLINE_REASONS[ticket.decline_reason] || '', note: ticket.decline_note || '', at: ticket.declined_at, by: actorName(ticket.declined_by) || null }
      : null,
    actions: actionsFor(kitchen, order, ticket, stage),
  };
}

class TeamQueueService {
  /**
   * GET /vendor/team/queue — this person's open tickets (and today's done
   * ones), grouped by stage, newest last within each group.
   */
  async queue(kitchen) {
    const dayStart = kigaliDayStart();
    const orders = await Order.find({
      vendor_id: kitchen.vendorId,
      'tickets.0': { $exists: true },
      $or: [
        { status: { $nin: ['delivered', 'cancelled'] } },
        { status: { $in: ['delivered', ...ON_THE_ROAD] }, updated_at: { $gte: dayStart } },
      ],
    })
      .sort({ created_at: 1 })
      .limit(300)
      .lean();

    const groups = { new: [], preparing: [], ready: [], declined: [], done: [] };
    for (const order of orders) {
      for (const ticket of order.tickets || []) {
        const stage = stageOf(order, ticket);
        if (stage === 'cancelled' || !visible(kitchen, order, ticket, stage)) continue;
        if (stage === 'served') {
          const doneAt = ticket.served_at || order.delivered_at || order.updated_at;
          if (new Date(doneAt) >= dayStart) groups.done.push(view(kitchen, order, ticket));
          continue;
        }
        groups[stage === 'picked_up' ? 'ready' : stage].push(view(kitchen, order, ticket));
      }
    }
    groups.done.reverse();
    const open = [...groups.new, ...groups.preparing, ...groups.ready, ...groups.declined];
    return {
      groups,
      counts: {
        new: groups.new.length,
        preparing: groups.preparing.length,
        ready: groups.ready.length,
        declined: groups.declined.length,
        done: groups.done.length,
        open: open.length,
        // The sidebar badge: tickets waiting for THIS person to move them on.
        needs_action: open.filter((t) => t.actions.some((a) => PRIMARY.includes(a))).length,
      },
      server_time: new Date().toISOString(),
    };
  }

  async #load(kitchen, orderId, ticketId) {
    const oid = parseObjectId(orderId, 'order_id');
    const tid = parseObjectId(ticketId, 'ticket_id');
    const order = await Order.findOne({ _id: oid, vendor_id: kitchen.vendorId }).lean();
    const ticket = order?.tickets?.find((t) => String(t._id) === String(tid));
    if (!order || !ticket) throw ApiError.notFound('Ticket not found.', 'TICKET_NOT_FOUND');
    return { order, ticket, vendor: await Vendor.findById(kitchen.vendorId).lean() };
  }

  /** Refuses an action this person doesn't get for this ticket right now. */
  #allow(kitchen, order, ticket, action) {
    const stage = stageOf(order, ticket);
    if (actionsFor(kitchen, order, ticket, stage).includes(action)) return stage;
    const a = abilities(kitchen, order, ticket);
    const allowedSomewhere = { accept: a.accept, decline: a.decline, ready: a.ready, pick_up: a.pickUp, serve: a.serve, reopen: a.manager, reassign: a.manager, override: a.manager }[action];
    if (!allowedSomewhere) {
      throw ApiError.forbidden("Your role doesn't allow this for that ticket.", 'KITCHEN_PERMISSION_DENIED');
    }
    if (action === 'accept' && stage !== 'new') this.#alreadyTaken(ticket);
    const now = { new: 'new', preparing: 'being prepared', ready: 'ready at the counter', picked_up: 'picked up', served: 'served', declined: 'declined', cancelled: 'cancelled' }[stage];
    throw ApiError.conflict(`This ticket is ${now} now. Refresh to see what's next.`, 'INVALID_TICKET_TRANSITION');
  }

  #alreadyTaken(ticket) {
    const who = actorName(ticket.accepted_by) || ticket.assigned_staff_name || actorName(ticket.declined_by) || 'someone else';
    if (ticket.status === 'declined') throw new ApiError(409, 'TICKET_ALREADY_DECLINED', `Already declined by ${who}.`, { by: who });
    throw new ApiError(409, 'TICKET_ALREADY_ACCEPTED', `Already accepted by ${who}.`, { accepted_by: who });
  }

  async #result(kitchen, orderId, ticketId) {
    const order = await Order.findById(orderId).lean();
    const ticket = order.tickets.find((t) => String(t._id) === String(ticketId));
    return { ticket: view(kitchen, order, ticket), order_status: order.status };
  }

  /**
   * Accept & start: one conditional update (only while it is still new), so
   * of two people accepting at once exactly one wins; the other gets 409
   * "Already accepted by <name>". Goes straight on to preparing when the
   * department's workflow has that stage.
   */
  async accept(kitchen, orderId, ticketId) {
    const { order, ticket, vendor } = await this.#load(kitchen, orderId, ticketId);
    this.#allow(kitchen, order, ticket, 'accept');
    const department = ticket.department_id ? await Department.findById(ticket.department_id).lean() : null;
    const stages = departmentService.workflowStages(department).map((s) => s.id);
    const first = stages.includes('accepted') ? 'accepted' : 'preparing';
    try {
      await ticketService.advance(vendor, kitchen, order._id, ticket._id, { status: first });
    } catch (error) {
      if (['TICKET_CHANGED', 'INVALID_TICKET_TRANSITION'].includes(error.code)) {
        const now = await Order.findById(order._id).lean();
        const current = now?.tickets.find((t) => String(t._id) === String(ticket._id));
        if (current && current.status !== 'pending') this.#alreadyTaken(current);
      }
      throw error;
    }
    if (first === 'accepted' && stages.includes('preparing')) {
      // "Start" is best effort: the accept itself already stands.
      await ticketService.advance(vendor, kitchen, order._id, ticket._id, { status: 'preparing' }).catch(() => null);
    }
    return this.#result(kitchen, order._id, ticket._id);
  }

  async ready(kitchen, orderId, ticketId) {
    const { order, ticket, vendor } = await this.#load(kitchen, orderId, ticketId);
    this.#allow(kitchen, order, ticket, 'ready');
    await ticketService.advance(vendor, kitchen, order._id, ticket._id, { status: 'ready' });
    return this.#result(kitchen, order._id, ticket._id);
  }

  /**
   * The department can't make it: { reason: out_of_stock | too_busy | other, note }.
   * The ticket waits as "declined" (the order stays open, never silently
   * stops) and every manager gets an alert that can't be switched off.
   */
  async decline(kitchen, orderId, ticketId, body = {}) {
    const reason = String(body.reason || '');
    if (!DECLINE_REASONS[reason]) {
      throw ApiError.badRequest('Say why you are declining it.', { reason: 'expected out_of_stock, too_busy or other' });
    }
    const note = parseOptionalText(body.note, { field: 'note', max: 200 }) || '';
    if (reason === 'other' && !note) throw ApiError.badRequest('Write a few words about why.', { note: 'required when reason is other' });
    const { order, ticket } = await this.#load(kitchen, orderId, ticketId);
    const from = ticket.status;
    this.#allow(kitchen, order, ticket, 'decline');
    const now = new Date();
    const by = kitchen.actor;
    const label = DECLINE_REASONS[reason];
    const updated = await Order.findOneAndUpdate(
      { _id: order._id, tickets: { $elemMatch: { _id: ticket._id, status: from } } },
      {
        $set: {
          'tickets.$[t].status': 'declined',
          'tickets.$[t].decline_reason': reason,
          'tickets.$[t].decline_note': note,
          'tickets.$[t].declined_at': now,
          'tickets.$[t].declined_by': by,
        },
        $push: {
          'tickets.$[t].history': { status: 'declined', at: now, by, note: [label, note].filter(Boolean).join(': ') },
          status_history: { status: order.status, at: now, note: `${ticket.department_name || 'Kitchen'} declined its part (${label.toLowerCase()})` },
        },
      },
      { arrayFilters: [{ 't._id': ticket._id }], returnDocument: 'after' }
    ).lean();
    if (!updated) {
      const current = (await Order.findById(order._id).lean())?.tickets.find((t) => String(t._id) === String(ticket._id));
      if (current && current.status !== from) this.#alreadyTaken(current);
      throw ApiError.conflict('Someone else just updated this ticket. Refresh and try again.', 'TICKET_CHANGED');
    }
    const where = order.table?.label || (order.fulfillment === 'pickup' ? 'Pickup' : order.order_number);
    const items = itemsOf(order, ticket).map((i) => `${i.quantity}× ${i.name}`).join(', ');
    // To every manager of that department and the administrators; it can't be muted or switched off.
    await StaffNotification.create({
      vendor_id: order.vendor_id,
      kind: 'alert',
      alert_type: 'ticket_declined',
      title: `Declined: ${ticket.department_name || 'Kitchen'} · ${where}`,
      body: `${by.name || 'Someone'}: ${label}${note ? ` — ${note}` : ''}. ${order.order_number} (${items}) is waiting: reopen, reassign or cancel it.`,
      link: '/vendor-dashboard/inbox',
      recipients: { staff_ids: await this.#managerIds(order.vendor_id, ticket), admins: true },
    }).catch((error) => console.error('[team queue] could not alert the managers:', error.message));
    runInBackground('teamQueueService: record', activity.record(kitchen, { action: 'ticket.declined', target_type: 'order', target_id: order._id, summary: `${ticket.code} declined: ${label}${note ? ` (${note})` : ''}`, department_id: ticket.department_id }));
    return this.#result(kitchen, order._id, ticket._id);
  }

  /** The waiter takes the ticket's dishes from the counter. */
  async pickUp(kitchen, orderId, ticketId) {
    const { order, ticket } = await this.#load(kitchen, orderId, ticketId);
    this.#allow(kitchen, order, ticket, 'pick_up');
    const ids = itemsOf(order, ticket).filter((i) => i.service_status === 'waiting_collection').map((i) => String(i._id));
    await serviceService.collect(kitchen, order._id, { item_ids: ids });
    await this.#stamp(order._id, ticket._id, { picked_up_at: new Date(), picked_up_by: kitchen.actor });
    return this.#result(kitchen, order._id, ticket._id);
  }

  /** The dishes are on the table (completes the order when everything is served). */
  async serve(kitchen, orderId, ticketId) {
    const { order, ticket } = await this.#load(kitchen, orderId, ticketId);
    this.#allow(kitchen, order, ticket, 'serve');
    const ids = itemsOf(order, ticket).filter((i) => ['waiting_collection', 'collected'].includes(i.service_status) && !i.takeaway).map((i) => String(i._id));
    if (!ids.length) throw ApiError.conflict('Nothing of this ticket is waiting to be served.', 'NOTHING_TO_SERVE');
    await serviceService.serve(kitchen, order._id, { item_ids: ids });
    await this.#stamp(order._id, ticket._id, { served_at: new Date(), served_by: kitchen.actor });
    return this.#result(kitchen, order._id, ticket._id);
  }

  /**
   * Manager: give the ticket back to its department (a declined ticket opens
   * again as new) and, optionally, to one person ({ staff_id }).
   */
  async reassign(kitchen, orderId, ticketId, body = {}) {
    const { order, ticket, vendor } = await this.#load(kitchen, orderId, ticketId);
    this.#allow(kitchen, order, ticket, ticket.status === 'declined' ? 'reopen' : 'reassign');
    if (ticket.status === 'declined') await this.#setStatus(kitchen, order, ticket, 'pending', 'Reopened by a manager');
    if (body.staff_id) await ticketService.assignTicket(vendor, kitchen, order._id, ticket._id, { staff_id: body.staff_id });
    return this.#result(kitchen, order._id, ticket._id);
  }

  /** Manager: move the ticket to any stage: { status: new | preparing | ready | served | cancelled, note }. */
  async override(kitchen, orderId, ticketId, body = {}) {
    const to = String(body.status || '');
    if (!OVERRIDE_TO.includes(to)) throw ApiError.badRequest('Choose the stage to move it to.', { status: `expected one of: ${OVERRIDE_TO.join(', ')}` });
    const { order, ticket, vendor } = await this.#load(kitchen, orderId, ticketId);
    this.#allow(kitchen, order, ticket, 'override');
    const note = parseOptionalText(body.note, { field: 'note', max: 200 }) || 'Changed by a manager';
    if (to === 'cancelled') {
      await ticketService.cancelTicket(vendor, kitchen, order._id, ticket._id, { reason: note });
      const after = await Order.findById(order._id).lean();
      return { ticket: view(kitchen, after, after.tickets.find((t) => String(t._id) === String(ticket._id))), order_status: after.status };
    }
    if (to === 'served') {
      if (order.fulfillment !== 'dine_in') throw ApiError.conflict('Only dine-in tickets are served at the table.', 'NOT_A_DINE_IN_ORDER');
      if (ticket.status !== 'ready') await this.#setStatus(kitchen, order, ticket, 'ready', note);
      const fresh = await Order.findById(order._id).lean();
      const ids = itemsOf(fresh, ticket).filter((i) => !DONE_ITEM.includes(i.service_status)).map((i) => i._id);
      const now = new Date();
      await Order.updateOne(
        { _id: order._id },
        { $set: { 'items.$[it].service_status': 'served', 'items.$[it].served_at': now, 'items.$[it].served_by': kitchen.actor } },
        { arrayFilters: [{ 'it._id': { $in: ids } }] }
      );
      await this.#stamp(order._id, ticket._id, { served_at: now, served_by: kitchen.actor });
      await serviceService.completeIfDone(order._id);
    } else {
      await this.#setStatus(kitchen, order, ticket, { new: 'pending', preparing: 'preparing', ready: 'ready' }[to], note);
    }
    await ticketService.syncParent(vendor, await Order.findById(order._id).lean());
    return this.#result(kitchen, order._id, ticket._id);
  }

  /** Sets a ticket's status as a manager (conditional on what was read). */
  async #setStatus(kitchen, order, ticket, status, note) {
    const now = new Date();
    const set = { 'tickets.$[t].status': status };
    if (status === 'pending') Object.assign(set, { 'tickets.$[t].decline_reason': null, 'tickets.$[t].decline_note': '', 'tickets.$[t].declined_at': null, 'tickets.$[t].declined_by': null });
    if (status === 'preparing' && !ticket.accepted_at) Object.assign(set, { 'tickets.$[t].accepted_at': now, 'tickets.$[t].accepted_by': kitchen.actor, 'tickets.$[t].started_at': now });
    if (status === 'ready') Object.assign(set, { 'tickets.$[t].ready_at': now, 'items.$[it].service_status': 'waiting_collection' });
    const arrayFilters = [{ 't._id': ticket._id }];
    if (status === 'ready') arrayFilters.push({ 'it.ticket_id': new mongoose.Types.ObjectId(String(ticket._id)), 'it.service_status': 'pending' });
    const result = await Order.updateOne(
      { _id: order._id, tickets: { $elemMatch: { _id: ticket._id, status: ticket.status } } },
      { $set: set, $push: { 'tickets.$[t].history': { status, at: now, by: kitchen.actor, note } } },
      { arrayFilters }
    );
    if (!result.modifiedCount) throw ApiError.conflict('Someone else just updated this ticket. Refresh and try again.', 'TICKET_CHANGED');
    runInBackground('teamQueueService: record', activity.record(kitchen, { action: `ticket.override_${status}`, target_type: 'order', target_id: order._id, summary: `${ticket.code} → ${status} (${note})`, department_id: ticket.department_id }));
  }

  /** Staff who count as managers for this ticket (same rule as the queue's buttons). */
  async #managerIds(vendorId, ticket) {
    const { forStaff } = require('./accessService');
    const vendor = await Vendor.findById(vendorId).lean();
    const team = await KitchenStaff.find({ vendor_id: vendorId, deleted_at: null, is_active: { $ne: false } }).lean();
    const dept = ticket.kind === 'store' ? undefined : deptOf(ticket);
    const ids = [];
    for (const member of team) {
      if (isManager(await forStaff(vendor, member), dept)) ids.push(String(member._id));
    }
    return ids;
  }

  async #stamp(orderId, ticketId, fields) {
    const set = Object.fromEntries(Object.entries(fields).map(([key, value]) => [`tickets.$[t].${key}`, value]));
    await Order.updateOne({ _id: orderId }, { $set: set }, { arrayFilters: [{ 't._id': ticketId }] });
  }
}

module.exports = new TeamQueueService();
Object.assign(module.exports, { stageOf, actionsFor, DECLINE_REASONS });
