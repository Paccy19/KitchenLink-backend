// TAXI, kept simple: driver mode and verification; drivers post rides; every
// upcoming ride is listed for passengers; the server prices a trip by road
// distance with the delivery fee settings; booking is instant and paid in the
// app (mobile money) like an order; seats never overbook; unpaid seats come back.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let config;
let adminToken;
let pricing;

// Nyabugogo -> Remera (the test server routes in a straight line).
const NYABUGOGO = { latitude: -1.9395, longitude: 30.0445, address: 'Nyabugogo' };
const REMERA = { latitude: -1.9545, longitude: 30.11, address: 'Remera' };
const on = (f) => ({ latitude: NYABUGOGO.latitude + (REMERA.latitude - NYABUGOGO.latitude) * f, longitude: NYABUGOGO.longitude + (REMERA.longitude - NYABUGOGO.longitude) * f });
const later = (hours) => new Date(Date.now() + hours * 3600000).toISOString();
const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
// The delivery fee for a distance (the test server has no road routing: the formula).
const deliveryFee = (meters) => pricing.feeForRoute({ distance_m: meters, distance_km: meters / 1000, source: 'straight' }).fee;

// A real 1x1 PNG and a tiny PDF (uploads are checked by their content).
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');

async function applyAsDriver(token, overrides = {}) {
  const form = new FormData();
  const fields = {
    full_name: 'Eric Driver',
    vehicle: JSON.stringify({ make: 'Toyota Corolla', colour: 'Silver', plate_number: 'RAB 123 C', seats: 3 }),
    ...overrides,
  };
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  form.append('licence', new Blob([PDF], { type: 'application/pdf' }), 'licence.pdf');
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
  body: { origin: NYABUGOGO, destination: REMERA, departure_at: later(2), seats: 3, ...body },
});
const book = (p, journeyId, body = {}) => h.api('POST', `/taxi/journeys/${journeyId}/bookings`, { token: p.token, body: { seats: 1, phone: '0788123456', ...body } });

before(async () => {
  await h.start();
  models = require('../../src/models');
  config = require('../../src/config');
  pricing = require('../../src/services/deliveryPricingService');
  config.services.taxiEnabled = true;
  const { hashPassword } = require('../../src/utils/password');
  const email = `taxi-admin-${process.pid}@kitchenlink.test`;
  await models.Admin.create({ name: 'Taxi Admin', email, password_hash: await hashPassword('Admin-Password-2026!'), role: 'super_admin', status: 'active', is_active: true, two_factor_enabled: false, uses_default_password: false });
  adminToken = ok(await h.api('POST', '/admin/auth/login', { body: { email, password: 'Admin-Password-2026!' } })).token;
});
after(h.stop);

test('taxi is closed until the server opens it', async () => {
  config.services.taxiEnabled = false;
  const res = await h.api('GET', '/taxi/rides');
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, 'TAXI_NOT_OPEN');
  assert.equal(ok(await h.api('GET', '/taxi/status')).open, false);
  config.services.taxiEnabled = true;
  assert.deepEqual(ok(await h.api('GET', '/taxi/status')).payment_methods, ['mobile_money'], 'paid in the app, like an order');
});

test('driver mode: apply with a licence photo and the car, wait for verification, then post a ride (no price to set)', async () => {
  const c = await h.createCustomer('Aline Driver');
  const form = new FormData();
  form.append('vehicle', JSON.stringify({ make: 'Toyota Corolla', colour: 'Silver', plate_number: 'RAB 123 C', seats: 3 }));
  const noLicence = await fetch(`${h.baseUrl()}/taxi/driver`, { method: 'POST', headers: { Authorization: `Bearer ${c.token}` }, body: form });
  assert.equal(noLicence.status, 400);
  assert.deepEqual(Object.keys((await noLicence.json()).error.details), ['licence'], 'only the licence photo is missing: no ID, licence number or registration asked');
  assert.equal(await applyAsDriver(c.token, { vehicle: JSON.stringify({ make: 'Toyota', colour: 'Red', plate_number: '!', seats: 3 }) }).then((r) => r.status), 400, 'a plate has letters and digits');

  const applied = ok(await applyAsDriver(c.token), 201);
  assert.equal(applied.driver.status, 'pending');
  assert.equal(applied.can_publish, false);
  assert.equal(applied.driver.documents.length, 1);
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

  // A price sent by the driver is ignored: the server prices every trip.
  const journey = ok(await publish(c.token, { contribution_rwf: 99999 }), 201);
  assert.equal(journey.status, 'published');
  assert.equal(journey.seats_available, 3);
  assert.ok(journey.route.length >= 2 && journey.route_distance_m > 7000);
  assert.ok(journey.reference.startsWith('TJ-'));
  assert.equal(journey.price_per_seat_rwf, deliveryFee(journey.route_distance_m), 'the delivery fee for the road distance');
  assert.equal(journey.contribution_rwf, undefined);
  assert.equal((await publish(c.token, { seats: 9 })).status, 400, 'no more seats than the car has');
});

test('the rides list: every upcoming ride with a free seat, soonest first, a destination filter', async () => {
  const d1 = await verifiedDriver('List Driver');
  const later2 = ok(await publish(d1.token, { departure_at: later(5) }), 201);
  const sooner = ok(await publish(d1.token, { departure_at: later(1), destination: { ...REMERA, address: 'Remera, Giporoso' } }), 201);
  const draft = ok(await publish(d1.token, { publish: false }), 201);
  const passenger = await h.createCustomer('List Passenger');

  const { rides } = ok(await h.api('GET', '/taxi/rides', { token: passenger.token }));
  const ids = rides.map((r) => r.id);
  assert.ok(ids.includes(sooner.id) && ids.includes(later2.id));
  assert.ok(ids.indexOf(sooner.id) < ids.indexOf(later2.id), 'soonest first');
  assert.ok(!ids.includes(draft.id), 'drafts are not listed');
  const ride = rides.find((r) => r.id === sooner.id);
  assert.equal(ride.driver.vehicle.make, 'Toyota Corolla');
  assert.equal(ride.driver.phone, undefined, 'no phone numbers');
  assert.ok(ride.price_per_seat_rwf > 0);
  assert.equal(ok(await h.api('GET', '/taxi/rides')).rides.length >= 2, true, 'no sign-in needed to look');
  assert.ok(ok(await h.api('GET', '/taxi/rides?q=giporoso', { token: passenger.token })).rides.every((r) => /giporoso/i.test(r.destination.address)));
  assert.ok(!ok(await h.api('GET', '/taxi/rides', { token: d1.token })).rides.some((r) => r.id === sooner.id), "a driver doesn't see their own rides");
});

test('the price: by road distance like delivery; a shorter trip on the route costs less', async () => {
  const d = await verifiedDriver('Quote Driver');
  const journey = ok(await publish(d.token), 201);
  const p = await h.createCustomer('Quote Passenger');
  const quote = (body) => h.api('POST', `/taxi/journeys/${journey.id}/quote`, { token: p.token, body });

  const whole = ok(await quote({ seats: 2 }));
  assert.equal(whole.price_per_seat_rwf, journey.price_per_seat_rwf);
  assert.equal(whole.total_rwf, whole.price_per_seat_rwf * 2);
  assert.equal(whole.distance_m, journey.route_distance_m);
  assert.equal(whole.pickup.label, 'Nyabugogo');

  const part = ok(await quote({ seats: 1, pickup: { ...on(0.25), label: 'Kimisagara' }, dropoff: { ...on(0.75), label: 'Kacyiru' } }));
  assert.ok(Math.abs(part.distance_m - journey.route_distance_m / 2) < 300, 'about half the route');
  assert.equal(part.price_per_seat_rwf, deliveryFee(part.distance_m));
  assert.ok(part.price_per_seat_rwf <= whole.price_per_seat_rwf);

  assert.equal((await quote({ pickup: on(0.75), dropoff: on(0.25) })).status, 400, 'the wrong way');
  assert.equal((await quote({ dropoff: { latitude: -2.6, longitude: 29.74 } })).status, 400, 'Huye is not on this route');
});

test('instant booking, paid in the app: the seat is booked at once, never overbooked', async () => {
  const d = await verifiedDriver('Seat Driver');
  const journey = ok(await publish(d.token, { seats: 2 }), 201);
  const [p1, p2, p3] = await Promise.all([h.createCustomer('P One'), h.createCustomer('P Two'), h.createCustomer('P Three')]);

  assert.equal((await book(d, journey.id)).body.error.code, 'OWN_JOURNEY');
  assert.equal((await book(p1, journey.id, { phone: '' })).status, 400, 'a mobile money number is needed');
  const b1 = ok(await book(p1, journey.id), 201);
  assert.equal(b1.status, 'confirmed', 'no driver approval: paid means booked');
  assert.equal(b1.payment_status, 'paid');
  assert.equal(b1.payment_method, 'mobile_money');
  assert.equal(b1.total_rwf, journey.price_per_seat_rwf);
  assert.match(b1.pickup_code, /^\d{4}$/);
  assert.deepEqual(b1.allowed_actions, ['cancel']);
  assert.equal((await book(p1, journey.id)).body.error.code, 'BOOKING_EXISTS');

  // Two passengers race for the last seat: one gets it.
  const raced = await Promise.all([book(p2, journey.id), book(p3, journey.id)]);
  assert.equal(raced.filter((r) => r.status === 201).length, 1);
  assert.equal(raced.find((r) => r.status === 409).body.error.code, 'NOT_ENOUGH_SEATS');
  assert.equal((await models.TaxiJourney.findById(journey.id).lean()).seats_available, 0);
  assert.ok(!ok(await h.api('GET', '/taxi/rides')).rides.some((r) => r.id === journey.id), 'a full ride leaves the list');

  // The driver sees who is coming (first names) and is told.
  const view = ok(await h.api('GET', `/taxi/journeys/${journey.id}`, { token: d.token }));
  assert.equal(view.bookings.length, 2);
  assert.equal(view.bookings[0].passenger.name, 'P');
  assert.ok(await models.Notification.findOne({ customer_id: d.customer.id, title: 'New passenger' }).lean());

  // Cancelling gives the seat back; others never see a booking.
  ok(await h.api('POST', `/taxi/bookings/${b1.id}/cancel`, { token: p1.token, body: { reason: 'Plans changed' } }));
  assert.equal((await models.TaxiJourney.findById(journey.id).lean()).seats_available, 1);
  assert.equal((await h.api('GET', `/taxi/bookings/${b1.id}`, { token: (await h.createCustomer()).token })).status, 404);
});

test('mobile money waiting on the phone: the seat is held, booked when paid; unpaid seats come back', async () => {
  const paypack = require('../../src/services/paypackService');
  const taxiMoney = require('../../src/services/taxi/taxiMoneyService');
  const realCashin = paypack.cashin;
  let n = 0;
  paypack.cashin = async () => ({ reference: `PP-TAXI-${process.pid}-${(n += 1)}` });
  config.payments.simulated = false;
  try {
    const d = await verifiedDriver('Paypack Driver');
    const journey = ok(await publish(d.token, { seats: 2 }), 201);
    const p = await h.createCustomer('Waiting Passenger');
    const waiting = ok(await book(p, journey.id), 201);
    assert.equal(waiting.status, 'pending_payment');
    assert.equal(waiting.payment_status, 'pending');
    assert.deepEqual(waiting.allowed_actions, ['cancel'], 'no second prompt while one is waiting');
    assert.equal((await models.TaxiJourney.findById(journey.id).lean()).seats_available, 1, 'the seat is held meanwhile');
    await taxiMoney.settleProviderPayment(`PP-TAXI-${process.pid}-1`, 'successful');
    const paid = ok(await h.api('GET', `/taxi/bookings/${waiting.id}`, { token: p.token }));
    assert.equal(paid.status, 'confirmed');
    assert.equal(paid.payment_status, 'paid');

    // A refused prompt: try again, or let it go; after 15 minutes the seat comes back.
    const q = await h.createCustomer('Refusing Passenger');
    const refused = ok(await book(q, journey.id), 201);
    await taxiMoney.settleProviderPayment(`PP-TAXI-${process.pid}-2`, 'failed');
    const failed = ok(await h.api('GET', `/taxi/bookings/${refused.id}`, { token: q.token }));
    assert.equal(failed.payment_status, 'failed');
    assert.deepEqual(failed.allowed_actions, ['pay', 'cancel']);
    // (straight to the collection: Mongoose keeps created_at from changing)
    await models.TaxiBooking.collection.updateOne({ _id: new (require('mongoose').Types.ObjectId)(refused.id) }, { $set: { created_at: new Date(Date.now() - 20 * 60000) } });
    ok(await h.api('GET', '/taxi/rides'));
    assert.equal((await models.TaxiBooking.findById(refused.id).lean()).status, 'cancelled');
    assert.equal((await models.TaxiJourney.findById(journey.id).lean()).seats_available, 1, 'the unpaid seat is free again');
  } finally {
    paypack.cashin = realCashin;
    config.payments.simulated = true;
  }
});

test('a ride with passengers is not edited, only cancelled: everyone is told and refunded', async () => {
  const d = await verifiedDriver('Edit Driver');
  const journey = ok(await publish(d.token), 201);
  const p = await h.createCustomer('Edit Passenger');
  const b = ok(await book(p, journey.id, { pickup: { ...on(0.3), label: 'Bus stop' } }), 201);
  assert.equal((await h.api('PATCH', `/taxi/journeys/${journey.id}`, { token: d.token, body: { seats: 2 } })).body.error.code, 'JOURNEY_HAS_PASSENGERS');
  const cancelled = ok(await h.api('POST', `/taxi/journeys/${journey.id}/cancel`, { token: d.token, body: { reason: 'Car broke down' } }));
  assert.equal(cancelled.status, 'cancelled');
  const booking = ok(await h.api('GET', `/taxi/bookings/${b.id}`, { token: p.token }));
  assert.equal(booking.status, 'cancelled');
  assert.equal(booking.pickup.label, 'Bus stop');
  assert.equal((await models.Refund.findOne({ taxi_booking_id: b.id }).lean()).amount_rwf, b.total_rwf, 'all of it back');
  assert.ok(await models.Notification.findOne({ customer_id: p.customer.id, type: 'taxi_update', title: 'Your ride was cancelled' }).lean(), 'the passenger is told');
});
