// TAXI stage 3: the trip (start, pickup code, drop-off, no-show), money
// (mobile money held then split, cash fee owed, late-cancel fee, refunds,
// disputes, driver payouts) with the platform books balanced after each step,
// and safety (messages without phone numbers, ratings, share link, SOS, reports).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let config;
let ledger;
let adminToken;

const NYABUGOGO = { latitude: -1.9395, longitude: 30.0445, address: 'Nyabugogo' };
const REMERA = { latitude: -1.9545, longitude: 30.11, address: 'Remera' };
const on = (f) => ({ latitude: NYABUGOGO.latitude + (REMERA.latitude - NYABUGOGO.latitude) * f, longitude: NYABUGOGO.longitude + (REMERA.longitude - NYABUGOGO.longitude) * f });
const later = (minutes) => new Date(Date.now() + minutes * 60000).toISOString();
const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const balanced = async (step) => {
  const snap = await ledger.snapshot();
  assert.equal(snap.unreconciled_rwf, 0, `the books balance after: ${step} (${JSON.stringify(snap)})`);
};

async function verifiedDriver(name) {
  const c = await h.createCustomer(name);
  const driver = await models.TaxiDriver.create({
    customer_id: c.customer.id, full_name: name, phone: c.phone, national_id_number: '1199080012345678', licence_number: 'RW-DL-1',
    licence_expiry: new Date(Date.now() + 365 * 86400000), vehicle: { make: 'Toyota', model: 'Vitz', colour: 'Blue', plate_number: 'RAC 555 D', seats: 4 }, status: 'approved',
  });
  return { ...c, driverId: String(driver._id) };
}

/** A journey leaving in `minutes`, a passenger with an accepted then confirmed seat. */
async function confirmedRide({ minutes = 30, pay = 'mobile_money', price = 1500 } = {}) {
  const d = await verifiedDriver(`Driver ${Math.random().toString(36).slice(2, 6)}`);
  const journey = ok(await h.api('POST', '/taxi/journeys', { token: d.token, body: { origin: NYABUGOGO, destination: REMERA, departure_at: later(minutes), seats: 3, contribution_rwf: price, max_detour_m: 3000 } }), 201);
  const p = await h.createCustomer('Rider Person');
  const b = ok(await h.api('POST', `/taxi/journeys/${journey.id}/bookings`, { token: p.token, body: { seats: 1, pickup: on(0.3), dropoff: on(0.9) } }), 201);
  ok(await h.api('POST', `/taxi/bookings/${b.id}/accept`, { token: d.token }));
  const confirmed = ok(await h.api('POST', `/taxi/bookings/${b.id}/confirm`, { token: p.token, body: { payment_method: pay, phone: '0788123456' } }));
  return { d, p, journey, booking: confirmed };
}

before(async () => {
  await h.start();
  models = require('../../src/models');
  config = require('../../src/config');
  ledger = require('../../src/services/platformLedgerService');
  config.services.taxiEnabled = true;
  const { hashPassword } = require('../../src/utils/password');
  const email = `trip-admin-${process.pid}@kitchenlink.test`;
  await models.Admin.create({ name: 'Trip Admin', email, password_hash: await hashPassword('Admin-Password-2026!'), role: 'super_admin', status: 'active', is_active: true, two_factor_enabled: false, uses_default_password: false });
  adminToken = ok(await h.api('POST', '/admin/auth/login', { body: { email, password: 'Admin-Password-2026!' } })).token;
});
after(h.stop);

test('a mobile money ride: paid and held, pickup code, drop-off, split, ratings, payout', async () => {
  const { d, p, journey, booking } = await confirmedRide();
  assert.equal(booking.status, 'confirmed');
  assert.equal(booking.payment_status, 'paid');
  assert.match(booking.pickup_code, /^\d{4}$/, 'the passenger sees their code');
  const driverView = ok(await h.api('GET', `/taxi/bookings/${booking.id}`, { token: d.token }));
  assert.equal(driverView.pickup_code, undefined, 'the driver never sees the code');
  await balanced('payment held');

  // Messages stay inside KitchenLink: numbers are hidden.
  const chat = ok(await h.api('POST', `/taxi/bookings/${booking.id}/messages`, { token: p.token, body: { body: 'Call me on 0788 123 456 please' } }), 201);
  assert.equal(chat.messages[0].body, 'Call me on [number hidden] please');
  assert.equal(ok(await h.api('GET', `/taxi/bookings/${booking.id}/messages`, { token: d.token })).messages[0].mine, false);

  // Too early to pick up before the start; then the trip.
  assert.equal((await h.api('POST', `/taxi/bookings/${booking.id}/pick-up`, { token: d.token, body: { code: booking.pickup_code } })).body.error.code, 'JOURNEY_NOT_STARTED');
  ok(await h.api('POST', `/taxi/journeys/${journey.id}/start`, { token: d.token }));
  ok(await h.api('POST', `/taxi/journeys/${journey.id}/location`, { token: d.token, body: on(0.2) }));
  const tracking = ok(await h.api('GET', `/taxi/bookings/${booking.id}`, { token: p.token }));
  assert.ok(tracking.driver_location, 'the passenger sees where the driver is');
  ok(await h.api('POST', `/taxi/bookings/${booking.id}/arriving`, { token: d.token }));
  assert.equal((await h.api('POST', `/taxi/bookings/${booking.id}/pick-up`, { token: d.token, body: { code: '0000' } })).body.error.code, 'WRONG_PICKUP_CODE');
  ok(await h.api('POST', `/taxi/bookings/${booking.id}/pick-up`, { token: d.token, body: { code: booking.pickup_code } }));
  const done = ok(await h.api('POST', `/taxi/journeys/${journey.id}/complete`, { token: d.token }));
  assert.equal(done.status, 'completed');
  const finished = ok(await h.api('GET', `/taxi/bookings/${booking.id}`, { token: d.token }));
  assert.equal(finished.status, 'completed');
  assert.equal(finished.driver_earning_rwf, 1350, '1,500 minus the 10% platform fee');
  assert.equal(finished.platform_fee_rwf, 150);
  await balanced('ride settled');

  // Ratings, once each way.
  ok(await h.api('POST', `/taxi/bookings/${booking.id}/rate`, { token: p.token, body: { stars: 5, comment: 'Great driver' } }));
  assert.equal((await h.api('POST', `/taxi/bookings/${booking.id}/rate`, { token: p.token, body: { stars: 4 } })).body.error.code, 'ALREADY_RATED');
  ok(await h.api('POST', `/taxi/bookings/${booking.id}/rate`, { token: d.token, body: { stars: 4 } }));
  const driver = await models.TaxiDriver.findById(d.driverId).lean();
  assert.equal(driver.rating_avg, 5);
  assert.equal(driver.completed_trips, 1);

  // Payout: the balance moves out now; "paid" only with the transfer reference.
  const earnings = ok(await h.api('GET', '/taxi/driver/earnings', { token: d.token }));
  assert.equal(earnings.balance_rwf, 1350);
  assert.equal((await h.api('POST', '/taxi/driver/payouts', { token: d.token, body: { amount_rwf: 5000 } })).body.error.code, 'INSUFFICIENT_BALANCE');
  const payout = ok(await h.api('POST', '/taxi/driver/payouts', { token: d.token, body: { amount_rwf: 1000 } }), 201);
  await balanced('payout requested');
  assert.equal((await h.api('POST', `/admin/taxi/payouts/${payout.id}/complete`, { token: adminToken, body: {} })).status, 400, 'a reference is required');
  ok(await h.api('POST', `/admin/taxi/payouts/${payout.id}/complete`, { token: adminToken, body: { reference: 'MP-123456' } }));
  assert.equal((await models.TaxiDriver.findById(d.driverId).lean()).balance_rwf, 350);
  await balanced('payout sent');
});

test('a cash ride: the driver keeps the cash and owes the platform fee', async () => {
  const { d, journey, booking } = await confirmedRide({ pay: 'cash' });
  assert.equal(booking.payment_method, 'cash');
  assert.equal(booking.payment_status, 'unpaid');
  ok(await h.api('POST', `/taxi/journeys/${journey.id}/start`, { token: d.token }));
  // Completing with someone still waiting is refused.
  assert.equal((await h.api('POST', `/taxi/journeys/${journey.id}/complete`, { token: d.token })).body.error.code, 'PASSENGERS_WAITING');
  ok(await h.api('POST', `/taxi/bookings/${booking.id}/pick-up`, { token: d.token, body: { code: (await models.TaxiBooking.findById(booking.id).lean()).pickup_code } }));
  ok(await h.api('POST', `/taxi/bookings/${booking.id}/drop-off`, { token: d.token }));
  assert.equal((await models.TaxiDriver.findById(d.driverId).lean()).balance_rwf, -150, 'the fee is owed by the driver');
  await balanced('cash ride');
});

test('cancellation policy: late passenger cancellation pays the fee; the rest is refunded through the refunds queue', async () => {
  const { d, p, booking } = await confirmedRide({ minutes: 30 });
  const view = ok(await h.api('GET', `/taxi/bookings/${booking.id}`, { token: p.token }));
  assert.equal(view.cancellation_fee_rwf, 750, '50% within an hour of departure');
  ok(await h.api('POST', `/taxi/bookings/${booking.id}/cancel`, { token: p.token, body: { reason: 'Running late' } }));
  const after = await models.TaxiBooking.findById(booking.id).lean();
  assert.equal(after.fee_rwf, 750);
  assert.equal(after.refunded_rwf, 750);
  assert.equal((await models.TaxiDriver.findById(d.driverId).lean()).balance_rwf, 675);
  const refund = await models.Refund.findOne({ taxi_booking_id: booking.id }).lean();
  assert.equal(refund.amount_rwf, 750);
  assert.equal(refund.kind, 'taxi_booking');
  await balanced('late cancel');
  // The admin sends it through the normal refunds page.
  ok(await h.api('PATCH', `/admin/refunds/${refund._id}`, { token: adminToken, body: { status: 'completed', reference: 'RF-9988' } }));
  assert.equal((await models.TaxiBooking.findById(booking.id).lean()).payment_status, 'partly_refunded');
  await balanced('refund sent');

  // Early cancellation is free: everything back.
  const early = await confirmedRide({ minutes: 300 });
  assert.equal(ok(await h.api('GET', `/taxi/bookings/${early.booking.id}`, { token: early.p.token })).cancellation_fee_rwf, 0);
  ok(await h.api('POST', `/taxi/bookings/${early.booking.id}/cancel`, { token: early.p.token, body: {} }));
  assert.equal((await models.Refund.findOne({ taxi_booking_id: early.booking.id }).lean()).amount_rwf, 1500);
  await balanced('free cancel');
});

test('no-show and dispute: the admin decides and money comes back from the driver', async () => {
  const { d, p, journey, booking } = await confirmedRide();
  ok(await h.api('POST', `/taxi/journeys/${journey.id}/start`, { token: d.token }));
  ok(await h.api('POST', `/taxi/bookings/${booking.id}/arriving`, { token: d.token }));
  const noShow = ok(await h.api('POST', `/taxi/bookings/${booking.id}/no-show`, { token: d.token, body: { note: 'Waited 10 minutes' } }));
  assert.equal(noShow.status, 'no_show');
  await balanced('no-show');
  const passengerView = ok(await h.api('GET', `/taxi/bookings/${booking.id}`, { token: p.token }));
  assert.ok(passengerView.allowed_actions.includes('dispute'));
  assert.equal((await h.api('POST', `/taxi/bookings/${booking.id}/dispute`, { token: p.token, body: { reason: 'short' } })).status, 400);
  ok(await h.api('POST', `/taxi/bookings/${booking.id}/dispute`, { token: p.token, body: { reason: 'I was at the pickup point, the car never came.' } }));
  const disputed = ok(await h.api('GET', '/admin/taxi/bookings?status=disputed', { token: adminToken }));
  assert.ok(disputed.items.some((b) => b.id === booking.id));
  assert.equal((await h.api('POST', `/admin/taxi/bookings/${booking.id}/resolve`, { token: adminToken, body: { outcome: 'cancelled', note: 'GPS shows the car far away', refund_rwf: 5000 } })).status, 400, 'no more than what is refundable');
  ok(await h.api('POST', `/admin/taxi/bookings/${booking.id}/resolve`, { token: adminToken, body: { outcome: 'cancelled', note: 'GPS shows the car far away', refund_rwf: 750 } }));
  const resolved = await models.TaxiBooking.findById(booking.id).lean();
  assert.equal(resolved.status, 'cancelled');
  assert.equal(resolved.refunded_rwf, 1500, 'all of it back');
  assert.equal((await models.TaxiDriver.findById(d.driverId).lean()).balance_rwf, 0, 'the no-show fee was taken back');
  await balanced('dispute resolved');
  const log = await models.AdminActionLog.findOne({ action: 'taxi_booking.resolve_dispute' }).lean();
  assert.ok(log, 'the decision is in the audit log');
});

test('safety: emergency contact, share link, SOS and reports', async () => {
  const { d, p, journey, booking } = await confirmedRide();
  assert.equal((await h.api('PUT', '/taxi/safety', { token: p.token, body: { emergency_contact: { name: 'Mum', phone: '123' } } })).status, 400);
  ok(await h.api('PUT', '/taxi/safety', { token: p.token, body: { emergency_contact: { name: 'Mum', phone: '0788111222' } } }));
  assert.equal(ok(await h.api('GET', '/taxi/safety', { token: p.token })).emergency_contact.name, 'Mum');

  const share = ok(await h.api('POST', `/taxi/bookings/${booking.id}/share`, { token: p.token }));
  assert.match(share.url, /\/taxi\/shared\//);
  assert.equal((await h.api('POST', `/taxi/bookings/${booking.id}/share`, { token: d.token })).status, 409, 'only the passenger shares');
  ok(await h.api('POST', `/taxi/journeys/${journey.id}/start`, { token: d.token }));
  ok(await h.api('POST', `/taxi/journeys/${journey.id}/location`, { token: d.token, body: on(0.25) }));
  const shared = ok(await h.api('GET', `/taxi/shared/${share.token}`));
  assert.equal(shared.vehicle.plate_number, 'RAC 555 D');
  assert.ok(shared.driver_location, 'the trusted person can follow the car');
  assert.equal(shared.driver.phone, undefined);
  assert.equal((await h.api('GET', '/taxi/shared/not-a-real-token-at-all-123')).status, 404);

  const sos = ok(await h.api('POST', `/taxi/bookings/${booking.id}/sos`, { token: p.token, body: { details: 'The driver is driving dangerously' } }));
  assert.equal(sos.emergency_numbers.police, '112');
  const reports = ok(await h.api('GET', '/admin/taxi/reports', { token: adminToken }));
  const urgent = reports.items.find((r) => r.id === sos.report_id);
  assert.ok(urgent.urgent);
  assert.equal(urgent.reporter_role, 'passenger');
  assert.equal((await h.api('POST', `/admin/taxi/reports/${urgent.id}`, { token: adminToken, body: { status: 'resolved' } })).status, 400, 'a resolution note is needed');
  ok(await h.api('POST', `/admin/taxi/reports/${urgent.id}`, { token: adminToken, body: { status: 'resolved', resolution: 'Driver warned and retrained' } }));

  const overview = ok(await h.api('GET', '/admin/taxi/overview', { token: adminToken }));
  assert.ok(overview.journeys.in_progress >= 1);
  assert.equal(overview.policy.platform_fee_percent, 10);
  const journeys = ok(await h.api('GET', '/admin/taxi/journeys?status=in_progress', { token: adminToken }));
  assert.ok(journeys.items.some((j) => j.id === journey.id));
});

test('a journey cannot start long before its departure', async () => {
  const d = await verifiedDriver('Early Driver');
  const journey = ok(await h.api('POST', '/taxi/journeys', { token: d.token, body: { origin: NYABUGOGO, destination: REMERA, departure_at: later(180), seats: 2, contribution_rwf: 1000 } }), 201);
  assert.equal((await h.api('POST', `/taxi/journeys/${journey.id}/start`, { token: d.token })).body.error.code, 'TOO_EARLY');
});
