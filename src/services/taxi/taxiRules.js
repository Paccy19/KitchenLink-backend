/**
 * TAXI booking statuses: labels, who may move a booking where, and the actions
 * each side sees. Booking is instant: the passenger picks a ride and pays in
 * the app, like any order; there is no driver approval.
 *
 *   pending_payment -> confirmed (the payment arrived)
 *   confirmed -> driver_arriving -> picked_up (the passenger's code) -> completed
 *   confirmed / driver_arriving -> no_show (driver, once the trip started)
 *   completed / no_show / cancelled -> disputed (either side, within the window)
 *   disputed -> completed / no_show / cancelled (an admin resolves it)
 *
 * requested / accepted / declined / expired belong to bookings made before
 * booking was instant: they can still be cancelled, nothing else.
 */

const LABELS = {
  pending_payment: 'Waiting for your payment',
  requested: 'Waiting for the driver',
  accepted: 'Accepted by the driver',
  confirmed: 'Booked',
  declined: 'Declined',
  cancelled: 'Cancelled',
  expired: 'Expired',
  driver_arriving: 'Driver on the way',
  picked_up: 'On the way',
  in_progress: 'On the way',
  completed: 'Completed',
  no_show: 'No-show',
  disputed: 'In dispute',
};

// from -> { to: [who may do it] }
const TRANSITIONS = {
  pending_payment: { confirmed: ['system'], cancelled: ['passenger', 'driver', 'system'] },
  requested: { cancelled: ['passenger', 'driver', 'system'], expired: ['system'] },
  accepted: { cancelled: ['passenger', 'driver', 'system'] },
  confirmed: { driver_arriving: ['driver'], picked_up: ['driver'], no_show: ['driver'], cancelled: ['passenger', 'driver', 'system'] },
  driver_arriving: { picked_up: ['driver'], no_show: ['driver'], cancelled: ['passenger', 'driver', 'system'] },
  picked_up: { completed: ['driver', 'system'] },
  completed: { disputed: ['passenger', 'driver'] },
  no_show: { disputed: ['passenger', 'driver'] },
  cancelled: { disputed: ['passenger', 'driver'] },
  disputed: { completed: ['admin'], no_show: ['admin'], cancelled: ['admin'] },
};

// Bookings that still hold seats on the journey and are not on board yet.
const ACTIVE = ['pending_payment', 'requested', 'accepted', 'confirmed', 'driver_arriving'];
// Seats are held from booking until the booking ends.
const HOLDING = ['pending_payment', 'accepted', 'confirmed', 'driver_arriving', 'picked_up'];
// The trip is on: both sides can message, the passenger can share it.
const LIVE = ['confirmed', 'driver_arriving', 'picked_up'];

const canMove = (from, to, who) => Boolean(TRANSITIONS[from]?.[to]?.includes(who));

/**
 * What `role` ('passenger' | 'driver') may do with a booking now.
 * ctx: { journeyStatus, canDispute }
 */
function allowedActions(booking, role, ctx = {}) {
  const s = booking.status;
  const started = ctx.journeyStatus === 'in_progress';
  const out = [];
  if (role === 'passenger') {
    if (s === 'pending_payment' && booking.payment_status !== 'pending') out.push('pay');
    if (['pending_payment', 'requested', 'accepted', 'confirmed', 'driver_arriving'].includes(s)) out.push('cancel');
    if (s === 'completed' && !booking.rating_by_passenger?.stars) out.push('rate');
  } else {
    if (s === 'confirmed' && started) out.push('arriving', 'pick_up', 'no_show');
    if (s === 'driver_arriving') out.push('pick_up', 'no_show');
    if (['requested', 'accepted', 'confirmed', 'driver_arriving'].includes(s)) out.push('cancel');
    if (s === 'picked_up') out.push('drop_off');
    if (s === 'completed' && !booking.rating_by_driver?.stars) out.push('rate');
  }
  if (['completed', 'no_show'].includes(s) && ctx.canDispute) out.push('dispute');
  if (s === 'cancelled' && booking.fee_rwf > 0 && ctx.canDispute) out.push('dispute');
  return out;
}

module.exports = { LABELS, TRANSITIONS, ACTIVE, HOLDING, LIVE, canMove, allowedActions };
