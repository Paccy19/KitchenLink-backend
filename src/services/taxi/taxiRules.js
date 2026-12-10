/**
 * TAXI booking statuses: labels, who may move a booking where, and the actions
 * each side sees.
 *
 *   requested -> accepted (driver) -> confirmed (passenger chooses how to pay)
 *   confirmed -> driver_arriving -> picked_up (the passenger's code) -> completed
 *   confirmed / driver_arriving -> no_show (driver, once the trip started)
 *   completed / no_show / cancelled -> disputed (either side, within the window)
 *   disputed -> completed / no_show / cancelled (an admin resolves it)
 */

const LABELS = {
  requested: 'Waiting for the driver',
  accepted: 'Accepted: confirm your seat',
  confirmed: 'Confirmed',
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
  requested: { accepted: ['driver'], declined: ['driver'], cancelled: ['passenger'], expired: ['system'] },
  accepted: { confirmed: ['passenger'], declined: ['passenger'], cancelled: ['passenger', 'driver', 'system'] },
  confirmed: { driver_arriving: ['driver'], picked_up: ['driver'], no_show: ['driver'], cancelled: ['passenger', 'driver', 'system'] },
  driver_arriving: { picked_up: ['driver'], no_show: ['driver'], cancelled: ['passenger', 'driver', 'system'] },
  picked_up: { completed: ['driver', 'system'] },
  completed: { disputed: ['passenger', 'driver'] },
  no_show: { disputed: ['passenger', 'driver'] },
  cancelled: { disputed: ['passenger', 'driver'] },
  disputed: { completed: ['admin'], no_show: ['admin'], cancelled: ['admin'] },
};

// Bookings that still hold (or ask for) seats on the journey.
const ACTIVE = ['requested', 'accepted', 'confirmed', 'driver_arriving'];
// Seats are held from the driver's yes until the booking ends.
const HOLDING = ['accepted', 'confirmed', 'driver_arriving', 'picked_up'];
// The trip is on: both sides can message, the passenger can share it.
const LIVE = ['accepted', 'confirmed', 'driver_arriving', 'picked_up'];

const canMove = (from, to, who) => Boolean(TRANSITIONS[from]?.[to]?.includes(who));

/**
 * What `role` ('passenger' | 'driver') may do with a booking now.
 * ctx: { journeyStatus, now, etaPickup, canDispute }
 */
function allowedActions(booking, role, ctx = {}) {
  const s = booking.status;
  const started = ctx.journeyStatus === 'in_progress';
  const out = [];
  if (role === 'passenger') {
    if (s === 'requested') out.push('cancel');
    if (s === 'accepted') out.push('confirm', 'decline', 'cancel');
    if (['confirmed', 'driver_arriving'].includes(s)) out.push('cancel');
    if (['accepted', 'confirmed', 'driver_arriving'].includes(s) && booking.suggested_pickup) out.push('use_suggested_pickup');
    if (['confirmed', 'driver_arriving'].includes(s) && booking.payment_method === 'mobile_money' && ['failed', 'unpaid'].includes(booking.payment_status)) out.push('pay');
    if (s === 'completed' && !booking.rating_by_passenger?.stars) out.push('rate');
  } else {
    if (s === 'requested') out.push('accept', 'decline', 'suggest_pickup');
    if (s === 'accepted') out.push('cancel', 'suggest_pickup');
    if (s === 'confirmed') out.push(...(started ? ['arriving', 'pick_up', 'no_show'] : ['suggest_pickup']), 'cancel');
    if (s === 'driver_arriving') out.push('pick_up', 'no_show', 'cancel');
    if (s === 'picked_up') out.push('drop_off');
    if (s === 'completed' && !booking.rating_by_driver?.stars) out.push('rate');
  }
  if (['completed', 'no_show'].includes(s) && ctx.canDispute) out.push('dispute');
  if (s === 'cancelled' && booking.fee_rwf > 0 && ctx.canDispute) out.push('dispute');
  return out;
}

module.exports = { LABELS, TRANSITIONS, ACTIVE, HOLDING, LIVE, canMove, allowedActions };
