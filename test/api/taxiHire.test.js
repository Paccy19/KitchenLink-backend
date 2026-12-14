// TAXI and MOVE IN/OUT hires: drivers say they are available with their
// vehicle type; a customer finds the vehicles of a type near the pickup, priced
// by road km x the type's price per km (car 900, rifani 1500, pickup 1800,
// truck 2000), and hires one. The hire is a booking like a ride's (paid in the
// app, pickup code, tracking, call the driver) and stays in My rides.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let config;

const NYABUGOGO = { latitude: -1.9395, longitude: 30.0445, address: 'Nyabugogo' };
const REMERA = { latitude: -1.9545, longitude: 30.11, address: 'Remera' };
const NEAR_NYABUGOGO = { latitude: -1.942, longitude: 30.05 };
const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};

let plates = 0;
async function availableDriver(name, kind = 'car') {
  const c = await h.createCustomer(name);
  plates += 1;
  const driver = await models.TaxiDriver.create({
    customer_id: c.customer.id, full_name: name, phone: c.phone,
    vehicle: { make: kind === 'car' ? 'Toyota Corolla' : 'Isuzu', colour: 'White', plate_number: `RAD ${100 + plates} A`, seats: kind === 'car' ? 4 : 1, kind },
    status: 'approved',
  });
  ok(await h.api('PUT', '/taxi/driver/availability', { token: c.token, body: { available: true, ...NEAR_NYABUGOGO } }));
  return { ...c, driverId: String(driver._id) };
}

const find = (body, token) => h.api('POST', '/taxi/hire/vehicles', { token, body: { pickup: NYABUGOGO, dropoff: REMERA, ...body } });
const hire = (p, body) => h.api('POST', '/taxi/hire', { token: p.token, body: { pickup: NYABUGOGO, dropoff: REMERA, phone: '0788123456', ...body } });

before(async () => {
  await h.start();
  models = require('../../src/models');
  config = require('../../src/config');
  config.services.taxiEnabled = true;
});
after(h.stop);

test('prices per km by vehicle type; only available vehicles of that type are listed', async () => {
  const car = await availableDriver('Car Driver', 'car');
  const truck = await availableDriver('Truck Driver', 'truck');
  await availableDriver('Pickup Driver', 'pickup');
  const off = await availableDriver('Resting Driver', 'truck');
  ok(await h.api('PUT', '/taxi/driver/availability', { token: off.token, body: { available: false } }));

  const taxi = ok(await find({ service: 'taxi' }));
  const km = taxi.distance_m / 1000;
  assert.equal(taxi.rate_per_km_rwf, 900);
  assert.equal(taxi.total_rwf, Math.round(km * 900));
  assert.deepEqual(taxi.vehicles.map((v) => v.driver.id), [car.driverId], 'taxi lists cars only');

  const trucks = ok(await find({ service: 'move', kind: 'truck' }));
  assert.equal(trucks.rate_per_km_rwf, 2000);
  assert.equal(trucks.total_rwf, Math.round(km * 2000));
  assert.deepEqual(trucks.vehicles.map((v) => v.driver.id), [truck.driverId], 'only trucks that are available');
  assert.equal(trucks.vehicles[0].driver.vehicle.kind, 'truck');
  assert.equal(ok(await find({ service: 'move', kind: 'pickup' })).rate_per_km_rwf, 1800);
  assert.equal(ok(await find({ service: 'move', kind: 'rifani' })).rate_per_km_rwf, 1500);
  assert.equal(ok(await find({ service: 'move', kind: 'rifani' })).vehicles.length, 0);

  const bad = await find({ service: 'move' });
  assert.equal(bad.status, 400, 'move needs the vehicle type');
});

test('a hire: the driver is claimed, paid in the app, tracked, the customer can call the driver; it stays in My rides', async () => {
  const d = await availableDriver('Hire Driver', 'rifani');
  const p = await h.createCustomer('Moving Customer');
  const booking = ok(await hire(p, { service: 'move', kind: 'rifani', driver_id: d.driverId }), 201);
  assert.equal(booking.service, 'move');
  assert.equal(booking.status, 'confirmed', 'paid (simulated mobile money)');
  assert.equal(booking.total_rwf, Math.round((booking.distance_m / 1000) * 1500));
  assert.equal(booking.driver_phone, d.phone, 'the customer can call their driver');
  assert.equal(booking.cancellation_fee_rwf, 0, 'free to cancel until the driver is on the way');

  // Taken: nobody else sees or hires this driver; the hire is not in the rides list.
  assert.equal(ok(await find({ service: 'move', kind: 'rifani' })).vehicles.length, 0);
  const other = await h.createCustomer('Second Customer');
  assert.equal((await hire(other, { service: 'move', kind: 'rifani', driver_id: d.driverId })).body.error.code, 'VEHICLE_NOT_AVAILABLE');
  assert.equal(ok(await h.api('GET', '/taxi/rides')).rides.length, 0);

  // The driver's side: the job is in their journeys, they can only refuse it before starting.
  const journeys = ok(await h.api('GET', '/taxi/driver/journeys', { token: d.token })).journeys;
  assert.equal(journeys[0].service, 'move');
  assert.deepEqual(journeys[0].allowed_actions, ['cancel']);
  ok(await h.api('POST', `/taxi/journeys/${booking.journey_id}/start`, { token: d.token }));
  ok(await h.api('POST', `/taxi/bookings/${booking.id}/arriving`, { token: d.token }));
  ok(await h.api('POST', `/taxi/bookings/${booking.id}/pick-up`, { token: d.token, body: { code: booking.pickup_code } }));
  const onTheWay = ok(await h.api('GET', `/taxi/bookings/${booking.id}`, { token: p.token }));
  assert.equal(onTheWay.driver_phone, d.phone);
  const current = ok(await h.api('GET', '/taxi/bookings?scope=active', { token: p.token })).bookings;
  assert.deepEqual(current.map((b) => b.id), [booking.id], 'on the way: in My rides');
  ok(await h.api('POST', `/taxi/journeys/${booking.journey_id}/complete`, { token: d.token }));

  // Completed: still in My rides (past, all, and under its service), no phone any more.
  const done = ok(await h.api('GET', `/taxi/bookings/${booking.id}`, { token: p.token }));
  assert.equal(done.status, 'completed');
  assert.equal(done.driver_phone, undefined);
  assert.deepEqual(ok(await h.api('GET', '/taxi/bookings?scope=past', { token: p.token })).bookings.map((b) => b.id), [booking.id]);
  assert.deepEqual(ok(await h.api('GET', '/taxi/bookings?scope=all&service=move', { token: p.token })).bookings.map((b) => b.id), [booking.id]);
  assert.equal(ok(await h.api('GET', '/taxi/bookings?scope=all&service=ride', { token: p.token })).bookings.length, 0);

  // Free again where they dropped the customer.
  assert.ok(ok(await find({ service: 'move', kind: 'rifani' })).vehicles.some((v) => v.driver.id === d.driverId));
});

test('cancelling a hire before the driver comes is free and frees the driver', async () => {
  const d = await availableDriver('Taxi Driver Two', 'car');
  const p = await h.createCustomer('Taxi Customer');
  const booking = ok(await hire(p, { service: 'taxi', driver_id: d.driverId }), 201);
  const cancelled = ok(await h.api('POST', `/taxi/bookings/${booking.id}/cancel`, { token: p.token, body: {} }));
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.refunded_rwf, booking.total_rwf);
  const journey = await models.TaxiJourney.findById(booking.journey_id).lean();
  assert.equal(journey.status, 'cancelled');
  assert.ok(ok(await find({ service: 'taxi' })).vehicles.some((v) => v.driver.id === d.driverId), 'available again');
});

test('drivers apply with their vehicle type; moving vehicles need no seats', async () => {
  const c = await h.createCustomer('Truck Applicant');
  const form = new FormData();
  form.append('vehicle', JSON.stringify({ kind: 'truck', make: 'Mitsubishi Fuso', colour: 'Blue', plate_number: 'RAE 900 B' }));
  form.append('licence', new Blob([Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n')], { type: 'application/pdf' }), 'licence.pdf');
  const res = await fetch(`${h.baseUrl()}/taxi/driver`, { method: 'POST', headers: { Authorization: `Bearer ${c.token}` }, body: form });
  const body = await res.json();
  assert.equal(res.status, 201, JSON.stringify(body));
  assert.equal(body.driver.vehicle.kind, 'truck');
  assert.equal(body.driver.vehicle.seats, 1);
});
