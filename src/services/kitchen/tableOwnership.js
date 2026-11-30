const ApiError = require('../../utils/ApiError');
const { Order, TableSession, DiningTable } = require('../../models');
const alerts = require('./alertService');

/**
 * Servers look after their own tables. A server (someone who works from
 * "assigned orders") may see the whole floor, but orders for guests, changes
 * their orders, collects and serves their food and answers their requests
 * only at tables that are theirs. A table nobody looks after yet becomes
 * theirs when they take it on.
 *
 * Hosts, supervisors and managers (anyone who seats guests, gives tables to
 * servers, or accepts and cancels the kitchen's orders) and the kitchen's
 * administrators aren't limited.
 */
const COORDINATE = ['tables.seat', 'service.assign_servers', 'service.transfer_servers', 'orders.assign_employees', 'tables.session_override', 'orders.accept', 'orders.cancel'];

function onlyOwnTables(kitchen) {
  if (kitchen.isAdmin || kitchen.actor?.type !== 'staff') return false;
  return kitchen.can('service.view_assigned') && !COORDINATE.some((p) => kitchen.can(p));
}

/** The table visit and its server for an order (dine-in), a session, or a table. */
async function visitOf({ order = null, sessionId = null, tableId = null }) {
  if (order && order.fulfillment !== 'dine_in') return null;
  const id = sessionId || order?.table_session_id;
  if (id) return TableSession.findById(id).lean();
  const table = tableId || order?.table?.table_id;
  if (!table) return null;
  return TableSession.findOne({ table_id: table, status: { $in: ['open', 'active', 'awaiting_payment', 'closing'] } }).sort({ started_at: -1 }).lean();
}

/**
 * Refuses a server acting on someone else's table. With `claim`, a table
 * nobody looks after becomes theirs. `what` names the action in the message.
 */
async function assertOwn(kitchen, target, { claim = false } = {}) {
  if (!onlyOwnTables(kitchen)) return;
  const visit = await visitOf(target);
  const me = String(kitchen.actor.id);
  if (!visit) {
    // A table with no open visit: its usual server, if it has one.
    const tableId = target.tableId || target.order?.table?.table_id;
    const table = tableId ? await DiningTable.findById(tableId).select('assigned_staff_id label').lean() : null;
    if (table?.assigned_staff_id && String(table.assigned_staff_id) !== me) {
      throw ApiError.forbidden(`${table.label} is looked after by someone else. Ask a supervisor to give it to you.`, 'NOT_YOUR_TABLE');
    }
    return;
  }
  if (visit.server_id && String(visit.server_id) === me) return;
  if (visit.server_id) {
    throw ApiError.forbidden(`${visit.table_label} is looked after by ${visit.server_name || 'another server'}. Ask a supervisor to give it to you.`, 'NOT_YOUR_TABLE');
  }
  if (!claim) return;
  // Nobody's table yet: it's theirs now (unless someone took it a moment ago).
  const taken = await TableSession.updateOne({ _id: visit._id, server_id: null }, { $set: { server_id: kitchen.actor.id, server_name: kitchen.actor.name } });
  if (!taken.modifiedCount) {
    const now = await TableSession.findById(visit._id).select('server_id server_name').lean();
    if (now?.server_id && String(now.server_id) !== me) throw ApiError.forbidden(`${visit.table_label} was just taken by ${now.server_name || 'another server'}.`, 'NOT_YOUR_TABLE');
    return;
  }
  await Order.updateMany(
    { table_session_id: visit._id, status: { $nin: ['delivered', 'cancelled'] } },
    { $set: { assigned_staff: { type: 'staff', id: me, name: kitchen.actor.name } } }
  );
}

/** Who to tell about a table's order: its server, or null (then everyone who serves). */
async function serverFor(order) {
  const visit = await visitOf({ order });
  return visit?.server_id ? String(visit.server_id) : null;
}

/** "Ready" for a table goes to its server; with no server, to everyone who serves. */
async function tellReady(vendorId, order, { title, body, link = '/vendor-dashboard/service' }) {
  const serverId = order.fulfillment === 'dine_in' ? await serverFor(order) : null;
  if (serverId) return alerts.toStaff(vendorId, serverId, { title, body, link: '/vendor-dashboard/my-tables' });
  return alerts.emit(vendorId, 'order_alerts', { title, body, link, permission: 'service.view_ready' });
}

module.exports = { onlyOwnTables, assertOwn, serverFor, tellReady, COORDINATE };
