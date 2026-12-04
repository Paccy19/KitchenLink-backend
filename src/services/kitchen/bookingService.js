const ApiError = require('../../utils/ApiError');
const { Order, Reservation, TableSession } = require('../../models');
const alerts = require('./alertService');
const moduleService = require('./moduleService');

/**
 * Bookings: one page for what is booked and when. Table bookings with their
 * exact time, the tables in use right now, and big events with their exact
 * date. Each part only for people allowed to see it.
 *
 * Reminders: a table booking is announced to whoever seats guests ahead of
 * time by reservationService (an hour before, by default); a big event is
 * announced to whoever handles event orders a day before (here).
 */
const DAY_MS = 24 * 60 * 60 * 1000;
const EVENT_REMINDER_MS = DAY_MS;
const LIVE = ['pending', 'confirmed', 'booked', 'arrived', 'seated'];

const kigali = (date) =>
  new Date(date).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Kigali' });

/** "YYYY-MM-DD" (Kigali) → the start of that day as a Date. */
function kigaliDay(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value))) throw ApiError.badRequest('Dates are YYYY-MM-DD.', { date: 'expected YYYY-MM-DD' });
  return new Date(`${value}T00:00:00+02:00`);
}

const serializeEvent = (o, names = new Map()) => ({
  order_id: String(o._id),
  order_number: o.order_number,
  event_at: o.scheduled_for,
  guests: o.event?.guests || null,
  package_name: o.event?.package_name || '',
  status: o.status,
  fulfillment: o.fulfillment,
  customer_name: names.get(String(o.customer_id)) || '',
  customer_phone: o.payment_details?.phone || '',
  venue: o.fulfillment === 'pickup' ? '' : [o.delivery_location?.address, o.delivery_location?.neighborhood].filter(Boolean).join(', '),
  total_rwf: o.total_rwf,
  paid_rwf: o.amount_paid_rwf ?? (o.payment_status === 'paid' ? o.total_rwf : 0),
  balance_rwf: o.deposit?.balance_paid_at ? 0 : o.deposit?.balance_rwf || 0,
  balance_due_at: o.deposit?.balance_due_at || null,
});

class BookingService {
  /**
   * ?from=YYYY-MM-DD&to=YYYY-MM-DD (Kigali days; today to 30 days ahead by default).
   */
  async board(kitchen, query = {}) {
    const todayStart = kigaliDay(new Date(Date.now() + 2 * 3600000).toISOString().slice(0, 10));
    const from = kigaliDay(query.from, todayStart);
    const to = new Date(kigaliDay(query.to, new Date(from.getTime() + 30 * DAY_MS)).getTime() + DAY_MS);
    if (to <= from) throw ApiError.badRequest('"to" must be on or after "from".', { to: 'expected a later day' });
    if (to - from > 120 * DAY_MS) throw ApiError.badRequest('Show at most 120 days at a time.', { to: 'expected at most 120 days' });

    const can = (...keys) => kitchen.isAdmin || keys.some((key) => kitchen.can(key));
    const seesTables = can('reservations.view', 'tables.sessions_view', 'reservations.active_sessions', 'tables.seat');
    const seesEvents = can('events.view', 'events.orders') && (await moduleService.isActive(kitchen.vendorId, 'big_events'));
    if (!seesTables && !seesEvents) throw new ApiError(403, 'FORBIDDEN', 'Your role does not include bookings.');

    const [reservations, sessions, events] = await Promise.all([
      seesTables
        ? Reservation.find({ vendor_id: kitchen.vendorId, starts_at: { $gte: from, $lt: to }, status: { $in: LIVE } }).sort({ starts_at: 1 }).limit(500).lean()
        : [],
      seesTables ? TableSession.find({ vendor_id: kitchen.vendorId, status: 'active' }).sort({ started_at: 1 }).lean() : [],
      seesEvents
        ? Order.find({
            vendor_id: kitchen.vendorId,
            'event.guests': { $ne: null },
            scheduled_for: { $gte: from, $lt: to },
            status: { $ne: 'cancelled' },
            payment_status: 'paid',
          })
            .sort({ scheduled_for: 1 })
            .limit(300)
            .lean()
        : [],
    ]);

    const names = await this.#customerNames(events);
    return {
      from,
      to,
      reservations: reservations.map((r) => ({
        id: String(r._id),
        name: r.name,
        phone: r.phone || '',
        party_size: r.party_size,
        starts_at: r.starts_at,
        ends_at: r.ends_at,
        table: r.table_id ? { id: String(r.table_id), label: r.table_label } : null,
        status: r.status,
        special_requests: r.special_requests || '',
      })),
      tables_in_use: sessions.map((s) => ({
        session_id: String(s._id),
        table: { id: String(s.table_id), label: s.table_label },
        since: s.started_at,
        guests: s.guest_count || null,
        customer_name: s.customer_name || '',
        server_name: s.server_name || '',
        booked: Boolean(s.reservation_id),
      })),
      events: events.map((o) => serializeEvent(o, names)),
      sections: { tables: seesTables, events: seesEvents },
    };
  }

  async #customerNames(orders) {
    const ids = [...new Set(orders.map((o) => String(o.customer_id || '')).filter(Boolean))];
    if (!ids.length) return new Map();
    const { Customer } = require('../../models');
    const users = await Customer.find({ _id: { $in: ids } }).select('name').lean();
    return new Map(users.map((u) => [String(u._id), u.name || '']));
  }

  /** Every few minutes: big events a day away, announced once to whoever handles event orders. */
  async remindEvents(now = new Date()) {
    const due = await Order.find({
      'event.guests': { $ne: null },
      'event.kitchen_reminded_at': null,
      scheduled_for: { $gt: now, $lte: new Date(now.getTime() + EVENT_REMINDER_MS) },
      status: { $nin: ['cancelled', 'delivered', 'completed'] },
      payment_status: 'paid',
    })
      .limit(500)
      .lean();
    let sent = 0;
    for (const o of due) {
      const claimed = await Order.updateOne({ _id: o._id, 'event.kitchen_reminded_at': null }, { $set: { 'event.kitchen_reminded_at': now } });
      if (!claimed.modifiedCount) continue;
      if (!(await moduleService.isActive(o.vendor_id, 'big_events'))) continue;
      sent += 1;
      const balance = o.deposit?.balance_rwf && !o.deposit?.balance_paid_at ? ` · balance of ${Math.round(o.deposit.balance_rwf).toLocaleString('en-US')} RWF not paid yet` : '';
      alerts.emit(o.vendor_id, 'events', {
        title: `Tomorrow: big event, ${o.event.guests} guests`,
        body: `${kigali(o.scheduled_for)} · ${o.event.package_name || 'Event'} · ${o.order_number}${o.fulfillment === 'pickup' ? ' · customer collects' : ''}${balance}`,
        link: '/vendor-dashboard/bookings',
        permission: 'events.orders',
      });
    }
    return sent;
  }

  start(intervalMs = 10 * 60000) {
    if (this.timer) return;
    const tick = () => this.remindEvents().catch((error) => console.error('[bookings] event reminders failed:', error.message));
    this.timer = setInterval(tick, intervalMs);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }
}

module.exports = new BookingService();
