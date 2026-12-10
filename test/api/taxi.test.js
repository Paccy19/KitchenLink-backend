// TAXI (stage 2): driver mode and verification, journeys, route-matched
// search, seat requests (no overbooking), ride requests and driver offers.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let config;
let adminToken;

// Nyabugogo -> Remera (the test server routes in a straight line).
const NYABUGOGO = { latitude: -1.9395, longitude: 30.0445, address: 'Nyabugogo' };
const REMERA = { latitude: -1.9545, longitude: 30.11, address: 'Remera' };
const on = (f) => ({ latitude: NYABUGOGO.latitude + (REMERA.latitude - NYABUGOGO.latitude) * f, longitude: NYABUGOGO.longitude + (REMERA.longitude - NYABUGOGO.longitude) * f });
const later = (hours) => new Date(Date.now() + hours * 3600000).toISOString();
const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};

// A real 1x1 PNG and a tiny PDF (uploads are checked by their content).
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');

async function applyAsDriver(token, overrides = {}) {
  const form = new FormData();
  const fields = {
    full_name: 'Eric Driver',
    national_id_number: '1199080012345678',
    licence_number: 'RW-DL-445566',
    licence_expiry: later(24 * 365),
    vehicle: JSON.stringify({ make: 'Toyota', model: 'Corolla', colour: 'Silver', plate_number: 'RAB 123 C', year: 2015, seats: 3 }),
    ...overrides,
  };
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  form.append('licence', new Blob([PDF], { type: 'application/pdf' }), 'licence.pdf');
  form.append('national_id', new Blob([PDF], { type: 'application/pdf' }), 'id.pdf');
  form.append('vehicle_registration', new Blob([PDF], { type: 'application/pdf' }), 'reg.pdf');
  form.append('profile_photo', new Blob([PNG], { type: 'image/png' }), 'me.png');
  const res = await fetch(`${h.baseUrl()}/taxi/driver`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
  return { status: res.status, body: await res.json() };
}

async function verifiedDriver(name = 'Eric Driver') {
  const c = await h.createCustomer(name);
  ok(await applyAsDriver(c.token, { full_name: name }), 201);
  const driver = await models.TaxiDriver.findOne({ customer_id: c.customer.id }).lean();
  ok(await h.api('POST', `/admin/taxi/drivers/${driver._id}/review`, { token: adminToken, body: { decision: 'approve' } }));
  return c;
}

const publish = (token, body = {}) => h.api('POST', '/taxi/journeys', {
  token,
  body: { origin: NYABUGOGO, destination: REMERA, departure_at: later(2), seats: 3, contribution_rwf: 1500, max_detour_m: 3000, ...body },
});

before(async () => {
  await h.start();
  models = require('../../src/models');
  config = require('../../src/config');
  config.services.taxiEnabled = true;
  const { hashPassword } = require('../../src/utils/password');
  const email = `taxi-admin-${process.pid}@kitchenlink.test`;
  await models.Admin.create({ name: 'Taxi Admin', email, password_hash: await hashPassword('Admin-Password-2026!'), role: 'super_admin', status: 'active', is_active: true, two_factor_enabled: false, uses_default_password: false });
  adminToken = ok(await h.api('POST', '/admin/auth/login', { body: { email, password: 'Admin-Password-2026!' } })).token;
});
after(h.stop);

test('taxi is closed until the server opens it', async () => {
  config.services.taxiEnabled = false;
  const c = await h.createCustomer();
  const res = await h.api('GET', `/taxi/search?from_lat=${on(0.2).latitude}&from_lng=${on(0.2).longitude}&to_lat=${on(0.8).latitude}&to_lng=${on(0.8).longitude}`, { token: c.token });
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, 'TAXI_NOT_OPEN');
  assert.equal(ok(await h.api('GET', '/taxi/status')).open, false);
  config.services.taxiEnabled = true;
});

test('driver mode: apply with documents, wait for verification, then publish', async () => {
  const c = await h.createCustomer('Aline Driver');
  // Missing documents are refused.
  const form = new FormData();
  form.append('national_id_number', '1199080012345678');
  const noDocs = await fetch(`${h.baseUrl()}/taxi/driver`, { method: 'POST', headers: { Authorization: `Bearer ${c.token}` }, body: form });
  assert.equal(noDocs.status, 400);
  assert.equal(await applyAsDriver(c.token, { national_id_number: '123' }).then((r) => r.status), 400, 'a Rwandan ID has 16 digits');

  const applied = ok(await applyAsDriver(c.token), 201);
  assert.equal(applied.driver.status, 'pending');
  assert.equal(applied.can_publish, false);
  assert.equal(applied.driver.documents.length, 3);
  const pending = await publish(c.token);
  assert.equal(pending.status, 403);
  assert.equal(pending.body.error.code, 'DRIVER_NOT_VERIFIED');

  const driver = await models.TaxiDriver.findOne({ customer_id: c.customer.id }).lean();
  const list = ok(await h.api('GET', '/admin/taxi/drivers?status=pending', { token: adminToken }));
  assert.ok(list.items.some((d) => d.id === String(driver._id)));
  const doc = await fetch(`${h.baseUrl()}/admin/taxi/drivers/${driver._id}/documents/0`, { headers: { Authorization: `Bearer ${adminToken}` } });
  assert.equal(doc.status, 200, 'the admin opens the licence');
  assert.equal((await fetch(`${h.baseUrl()}/admin/taxi/drivers/${driver._id}/documents/0`)).status, 401, 'never public');
  assert.equal((await h.api('POST', `/admin/taxi/drivers/${driver._id}/review`, { token: adminToken, body: { decision: 'reject' } })).status, 400, 'a rejection needs a reason');
  ok(await h.api('POST', `/admin/taxi/drivers/${driver._id}/review`, { token: adminToken, body: { decision: 'approve' } }));

  const journey = ok(await publish(c.token), 201);
  assert.equal(journey.status, 'published');
  assert.equal(journey.seats_available, 3);
  assert.ok(journey.route.length >= 2 && journey.route_distance_m > 7000);
  assert.ok(journey.reference.startsWith('TJ-'));
  assert.equal((await publish(c.token, { seats: 9 })).status, 400, 'no more seats than the car has');
});

test('search finds journeys on the route, ranks them, and leaves out wrong ways', async () => {
  const d1 = await verifiedDriver('Search Driver');
  ok(await publish(d1.token), 201);
  const passenger = await h.createCustomer('Grace Passenger');
  const q = (from, to, extra = '') => h.api('GET', `/taxi/search?from_lat=${from.latitude}&from_lng=${from.longitude}&to_lat=${to.latitude}&to_lng=${to.longitude}&at=${encodeURIComponent(later(2.1))}${extra}`, { token: passenger.token });

  const fits = ok(await q(on(0.25), on(0.85)));
  assert.ok(fits.results.length >= 1);
  const first = fits.results[0];
  assert.ok(first.journey.driver.verified);
  assert.equal(first.journey.driver.vehicle.make, 'Toyota');
  assert.equal(first.journey.driver.phone, undefined, 'no phone numbers in search');
  assert.ok(first.overlap > 0.9);
  assert.ok(first.suggested_pickup && first.driver_at_pickup);

  assert.equal(ok(await q(on(0.85), on(0.25))).results.length, 0, 'opposite direction');
  const farAway = { latitude: -2.6, longitude: 29.74 }; // Huye
  assert.equal(ok(await q(on(0.25), farAway)).results.length, 0, 'not on the route');
  assert.equal(ok(await q(on(0.25), on(0.85), '&seats=4')).results.length, 0, 'not enough seats');
  assert.equal((await q(on(0.25), on(0.85), '&seats=99')).status, 400);
  // A driver does not find their own journey.
  assert.ok(ok(await h.api('GET', `/taxi/search?from_lat=${on(0.25).latitude}&from_lng=${on(0.25).longitude}&to_lat=${on(0.85).latitude}&to_lng=${on(0.85).longitude}&at=${encodeURIComponent(later(2.1))}`, { token: d1.token })).results.every((r) => r.journey.driver.name !== 'Search'));
});

test('seats: request, accept, confirm, and no overbooking', async () => {
  const d = await verifiedDriver('Seat Driver');
  const journey = ok(await publish(d.token, { seats: 2 }), 201);
  const [p1, p2, p3] = await Promise.all([h.createCustomer('P One'), h.createCustomer('P Two'), h.createCustomer('P Three')]);
  const ask = (p, seats, f = 0.3) => h.api('POST', `/taxi/journeys/${journey.id}/bookings`, { token: p.token, body: { seats, pickup: on(f), dropoff: on(0.9) } });

  assert.equal((await h.api('POST', `/taxi/journeys/${journey.id}/bookings`, { token: d.token, body: { seats: 1, pickup: on(0.3), dropoff: on(0.9) } })).body.error.code, 'OWN_JOURNEY');
  const b1 = ok(await ask(p1, 1), 201);
  assert.equal(b1.status, 'requested');
  assert.equal(b1.contribution_rwf, 1500);
  assert.deepEqual(b1.allowed_actions, ['cancel']);
  assert.equal((await ask(p1, 1)).body.error.code, 'BOOKING_EXISTS');
  const b2 = ok(await ask(p2, 1), 201);
  const b3 = ok(await ask(p3, 2), 201);
  assert.equal(b3.contribution_rwf, 3000);
  assert.equal((await ask(await h.createCustomer(), 3)).body.error.code, 'NOT_ENOUGH_SEATS');

  // The driver sees the requests with first names only.
  const view = ok(await h.api('GET', `/taxi/journeys/${journey.id}`, { token: d.token }));
  assert.equal(view.bookings.length, 3);
  assert.deepEqual(view.bookings[0].allowed_actions, ['accept', 'decline', 'suggest_pickup']);
  assert.equal(view.bookings[0].passenger.name, 'P');

  // Accepting two single seats fills the car; the third request can't be accepted.
  const accepted = await Promise.all([b1, b2, b3].map((b) => h.api('POST', `/taxi/bookings/${b.id}/accept`, { token: d.token })));
  assert.equal(accepted.filter((r) => r.status === 200).length >= 1, true);
  const after = await models.TaxiJourney.findById(journey.id).lean();
  assert.ok(after.seats_available >= 0, 'never below zero');
  const held = await models.TaxiBooking.find({ journey_id: journey.id, seats_held: true }).lean();
  assert.equal(held.reduce((n, b) => n + b.seats, 0) + after.seats_available, 2, 'held + free = the seats offered');
  assert.equal(accepted.find((r) => r.status === 409)?.body.error.code, 'NOT_ENOUGH_SEATS');

  // The passenger confirms; then cancels, and the seat comes back.
  // Whoever got a seat (the accepts raced): confirm theirs.
  const myBooking = held[0];
  const mine = [p1, p2, p3].find((p) => p.customer.id === String(myBooking.passenger_customer_id));
  assert.equal((await h.api('POST', `/taxi/bookings/${myBooking._id}/confirm`, { token: d.token })).status, 403, 'only the passenger confirms');
  const confirmed = ok(await h.api('POST', `/taxi/bookings/${myBooking._id}/confirm`, { token: mine.token, body: { payment_method: 'cash' } }));
  assert.equal(confirmed.status, 'confirmed');
  assert.ok(confirmed.journey.driver.name);
  const before = (await models.TaxiJourney.findById(journey.id).lean()).seats_available;
  ok(await h.api('POST', `/taxi/bookings/${myBooking._id}/cancel`, { token: mine.token, body: { reason: 'Plans changed' } }));
  assert.equal((await models.TaxiJourney.findById(journey.id).lean()).seats_available, before + myBooking.seats);
  assert.equal((await h.api('POST', `/taxi/bookings/${myBooking._id}/confirm`, { token: mine.token, body: { payment_method: 'cash' } })).body.error.code, 'INVALID_TRANSITION');
  assert.equal((await h.api('GET', `/taxi/bookings/${myBooking._id}`, { token: (await h.createCustomer()).token })).status, 404, 'others never see a booking');
});

test('the driver can suggest a pickup point; a journey with passengers is not edited, only cancelled', async () => {
  const d = await verifiedDriver('Edit Driver');
  const journey = ok(await publish(d.token), 201);
  const p = await h.createCustomer('Edit Passenger');
  const b = ok(await h.api('POST', `/taxi/journeys/${journey.id}/bookings`, { token: p.token, body: { seats: 1, pickup: on(0.3), dropoff: on(0.9) } }), 201);
  const suggested = ok(await h.api('POST', `/taxi/bookings/${b.id}/suggest-pickup`, { token: d.token, body: { ...on(0.31), label: 'Bus stop' } }));
  assert.equal(suggested.suggested_pickup.label, 'Bus stop');
  ok(await h.api('POST', `/taxi/bookings/${b.id}/use-suggested-pickup`, { token: p.token }));
  ok(await h.api('POST', `/taxi/bookings/${b.id}/accept`, { token: d.token }));
  assert.equal((await h.api('PATCH', `/taxi/journeys/${journey.id}`, { token: d.token, body: { seats: 2 } })).body.error.code, 'JOURNEY_HAS_PASSENGERS');
  const cancelled = ok(await h.api('POST', `/taxi/journeys/${journey.id}/cancel`, { token: d.token, body: { reason: 'Car broke down' } }));
  assert.equal(cancelled.status, 'cancelled');
  const booking = ok(await h.api('GET', `/taxi/bookings/${b.id}`, { token: p.token }));
  assert.equal(booking.status, 'cancelled');
  assert.equal(booking.pickup.label, 'Bus stop');
  const note = await models.Notification.findOne({ customer_id: p.customer.id, type: 'taxi_update', title: 'Your ride was cancelled' }).lean();
  assert.ok(note, 'the passenger is told');
});

test('ride requests: a passenger posts one, a driver offers seats, the passenger confirms', async () => {
  const d = await verifiedDriver('Offer Driver');
  const journey = ok(await publish(d.token, { departure_at: later(3) }), 201);
  const p = await h.createCustomer('Request Passenger');
  const created = ok(await h.api('POST', '/taxi/ride-requests', {
    token: p.token,
    body: { origin: { ...on(0.2), address: 'Kimisagara' }, destination: { ...on(0.95), address: 'Remera' }, earliest_at: later(2), latest_at: later(4), seats: 1 },
  }), 201);
  assert.ok(created.matching_journeys.some((j) => j.journey.id === journey.id), 'journeys that fit are listed for the passenger');
  const waiting = ok(await h.api('GET', `/taxi/journeys/${journey.id}/ride-requests`, { token: d.token }));
  assert.equal(waiting.requests.length, 1);
  assert.equal(waiting.requests[0].passenger.name, 'Request');
  const offer = ok(await h.api('POST', `/taxi/journeys/${journey.id}/offers`, { token: d.token, body: { ride_request_id: created.request.id } }), 201);
  assert.equal(offer.status, 'accepted');
  assert.equal(offer.initiated_by, 'driver');
  assert.equal((await h.api('POST', `/taxi/journeys/${journey.id}/offers`, { token: d.token, body: { ride_request_id: created.request.id } })).body.error.code, 'REQUEST_NOT_OPEN');
  const confirmed = ok(await h.api('POST', `/taxi/bookings/${offer.id}/confirm`, { token: p.token, body: { payment_method: 'mobile_money', phone: '0788123456' } }));
  assert.equal(confirmed.status, 'confirmed');
  const mine = ok(await h.api('GET', '/taxi/bookings', { token: p.token }));
  assert.equal(mine.bookings.length, 1);
  assert.equal((await models.TaxiRideRequest.findById(created.request.id).lean()).status, 'matched');
});
