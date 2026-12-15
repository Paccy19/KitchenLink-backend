// TAXI and MOVE IN/OUT next to RIDE: three ways to drive.
// - RIDE drivers post trips (unchanged); only they post rides.
// - TAXI drivers are full-time and always listed: Available, In use (on a hire)
//   or Off duty; a customer hires an available one, priced per km (car 900).
// - MOVE IN/OUT: a rifani (1500/km), pickup (1800) or truck (2000) with a size
//   guide, now or for a date, loaders (5000 each) and what is moved; the driver
//   accepts the job (or it ends and is refunded).
// Every hire is a booking like a ride's (paid in the app, pickup code, tracking,
// call the driver) and stays in My rides.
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
async function driver(name, service, kind = 'car', { onDuty = true } = {}) {
  const c = await h.createCustomer(name);
  plates += 1;
  const d = await models.TaxiDriver.create({
    customer_id: c.customer.id, full_name: name, phone: c.phone, service,
    stage: service === 'taxi' ? { lat: NEAR_NYABUGOGO.latitude, lng: NEAR_NYABUGOGO.longitude, address: 'Nyabugogo stage' } : undefined,
    vehicle: { make: kind === 'car' ? 'Toyota Corolla' : 'Isuzu', colour: 'White', plate_number: `RAD ${100 + plates} A`, seats: kind === 'car' ? 4 : 1, kind },
    status: 'approved',
  });
  if (service !== 'ride') ok(await h.api('PUT', '/taxi/driver/availability', { token: c.token, body: { available: onDuty, ...NEAR_NYABUGOGO } }));
  return { ...c, driverId: String(d._id) };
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

test('taxis are always listed (available, in use, off duty); only ride drivers post rides', async () => {
  const free = await driver('Free Taxi', 'taxi');
  const resting = await driver('Resting Taxi', 'taxi', 'car', { onDuty: false });
  const rider = await driver('Ride Driver', 'ride');
  await driver('Truck Driver', 'move', 'truck');

  const list = ok(await h.api('GET', `/taxi/taxis?latitude=${NYABUGOGO.latitude}&longitude=${NYABUGOGO.longitude}`)).taxis;
  assert.deepEqual(list.map((t) => [t.driver.id, t.now]), [[free.driverId, 'available'], [resting.driverId, 'off_duty']], 'taxis only, available first');
  assert.equal(list[1].can_hire, false);

  // A taxi does not post rides; a ride driver does not go on duty.
  assert.equal((await h.api('POST', '/taxi/journeys', { token: free.token, body: { origin: NYABUGOGO, destination: REMERA, leave_now: true, seats: 3 } })).status, 403);
  assert.equal((await h.api('PUT', '/taxi/driver/availability', { token: rider.token, body: { available: true, ...NEAR_NYABUGOGO } })).status, 403);
  ok(await h.api('POST', '/taxi/journeys', { token: rider.token, body: { origin: NYABUGOGO, destination: REMERA, leave_now: true, seats: 3 } }), 201);

  // Hire the free taxi: priced per km, then shown In use to everyone.
  const p = await h.createCustomer('Taxi Customer');
  const quote = ok(await find({ service: 'taxi' }));
  assert.equal(quote.rate_per_km_rwf, 900);
  assert.equal(quote.total_rwf, Math.round((quote.distance_m / 1000) * 900));
  const booking = ok(await hire(p, { service: 'taxi', driver_id: free.driverId }), 201);
  assert.equal(booking.service, 'taxi');
  assert.equal(booking.status, 'confirmed');
  assert.equal(booking.driver_phone, free.phone, 'the customer can call their driver');
  const after = ok(await h.api('GET', '/taxi/taxis')).taxis.find((t) => t.driver.id === free.driverId);
  assert.equal(after.now, 'in_use');
  assert.equal(after.now_label, 'In use');
  assert.equal((await hire(await h.createCustomer('Late Customer'), { service: 'taxi', driver_id: free.driverId })).body.error.code, 'VEHICLE_NOT_AVAILABLE');
  assert.equal(ok(await h.api('GET', '/taxi/rides')).rides.every((r) => r.service === 'ride'), true, 'hires are never in the rides list');

  // The trip; completed, the taxi is available again and the ride stays in My rides.
  ok(await h.api('POST', `/taxi/journeys/${booking.journey_id}/start`, { token: free.token }));
  ok(await h.api('POST', `/taxi/bookings/${booking.id}/pick-up`, { token: free.token, body: { code: booking.pickup_code } }));
  ok(await h.api('POST', `/taxi/journeys/${booking.journey_id}/complete`, { token: free.token }));
  assert.equal(ok(await h.api('GET', '/taxi/taxis')).taxis.find((t) => t.driver.id === free.driverId).now, 'available');
  const mine = ok(await h.api('GET', '/taxi/bookings?scope=all&service=taxi', { token: p.token })).bookings;
  assert.deepEqual(mine.map((b) => [b.id, b.status]), [[booking.id, 'completed']]);
  assert.equal(mine[0].driver_phone, undefined, 'no phone once the trip is over');
});

test('move in/out: size guide, loaders and items; the driver accepts; a free cancel releases the vehicle', async () => {
  const options = ok(await h.api('GET', '/taxi/move/vehicles'));
  assert.deepEqual(options.vehicles.map((v) => [v.kind, v.rate_per_km_rwf]), [['rifani', 1500], ['pickup', 1800], ['truck', 2000]]);
  assert.ok(options.vehicles.every((v) => v.fits));
  assert.equal(options.loader_rwf, 5000);

  const truck = await driver('Move Truck', 'move', 'truck');
  await driver('Move Pickup', 'move', 'pickup');
  const p = await h.createCustomer('Moving Customer');
  const quote = ok(await find({ service: 'move', kind: 'truck', loaders: 2, items: 'Sofa, bed, 10 boxes' }));
  assert.equal(quote.distance_rwf, Math.round((quote.distance_m / 1000) * 2000));
  assert.equal(quote.loaders_rwf, 10000);
  assert.equal(quote.total_rwf, quote.distance_rwf + 10000);
  assert.ok(quote.vehicles.some((v) => v.driver.id === truck.driverId));
  assert.ok(quote.vehicles.every((v) => v.driver.vehicle.kind === 'truck'), 'trucks only');
  assert.equal((await find({ service: 'move', kind: 'truck', loaders: 9 })).status, 400);

  const booking = ok(await hire(p, { service: 'move', kind: 'truck', driver_id: truck.driverId, loaders: 2, items: 'Sofa, bed, 10 boxes' }), 201);
  assert.equal(booking.total_rwf, quote.total_rwf);
  assert.equal(booking.status_label, 'Paid · waiting for the driver to accept');
  assert.equal(booking.journey.move.loaders, 2);
  assert.equal(booking.journey.move.items, 'Sofa, bed, 10 boxes');
  assert.equal(booking.cancellation_fee_rwf, 0);

  // Not accepted yet: the driver can't start; they accept, then it goes like any trip.
  const job = ok(await h.api('GET', `/taxi/journeys/${booking.journey_id}`, { token: truck.token }));
  assert.deepEqual(job.allowed_actions, ['accept', 'cancel']);
  assert.equal((await h.api('POST', `/taxi/journeys/${booking.journey_id}/start`, { token: truck.token })).body.error.code, 'NOT_ACCEPTED');
  ok(await h.api('POST', `/taxi/journeys/${booking.journey_id}/accept`, { token: truck.token }));
  const accepted = ok(await h.api('GET', `/taxi/bookings/${booking.id}`, { token: p.token }));
  assert.equal(accepted.status_label, 'Booked');
  assert.equal(accepted.journey.move.accepted, true);

  // Cancelling before the driver is on the way is free; the truck is available again.
  const cancelled = ok(await h.api('POST', `/taxi/bookings/${booking.id}/cancel`, { token: p.token, body: {} }));
  assert.equal(cancelled.refunded_rwf, booking.total_rwf);
  assert.equal(ok(await find({ service: 'move', kind: 'truck' })).vehicles.find((v) => v.driver.id === truck.driverId).now, 'available');
});

test('a move for a date: the driver is held at that time only; refusing refunds the customer', async () => {
  const rifani = await driver('Date Rifani', 'move', 'rifani', { onDuty: false });
  const p = await h.createCustomer('Planner');
  const when = new Date(Date.now() + 2 * 86400000).toISOString();
  const quote = ok(await find({ service: 'move', kind: 'rifani', when }));
  assert.equal(quote.vehicles[0].now, 'available', 'off duty today does not matter for another day');
  const booking = ok(await hire(p, { service: 'move', kind: 'rifani', driver_id: rifani.driverId, when, items: 'A bed' }), 201);
  assert.equal(booking.journey.move.scheduled, true);
  assert.equal(new Date(booking.journey.move.at).toISOString(), when);
  // That time is taken; the driver is not "in use" now.
  assert.equal(ok(await find({ service: 'move', kind: 'rifani', when })).vehicles[0].now, 'booked');
  assert.equal(ok(await h.api('GET', '/taxi/move/vehicles')).vehicles.length, 3);
  assert.equal((await models.TaxiDriver.findById(rifani.driverId).lean()).in_use_journey_id, null);
  // The driver refuses: the customer is refunded.
  ok(await h.api('POST', `/taxi/journeys/${booking.journey_id}/cancel`, { token: rifani.token, body: { reason: 'Busy that day' } }));
  const refunded = ok(await h.api('GET', `/taxi/bookings/${booking.id}`, { token: p.token }));
  assert.equal(refunded.status, 'cancelled');
  assert.equal(refunded.refunded_rwf, booking.total_rwf);
  assert.equal((await find({ service: 'move', kind: 'rifani', when: new Date(Date.now() + 30 * 60000).toISOString() })).status, 400, 'a date must be far enough ahead');
});

test('a move nobody accepts in time ends and is refunded', async () => {
  const pickup = await driver('Slow Pickup', 'move', 'pickup');
  const p = await h.createCustomer('Waiting Customer');
  const booking = ok(await hire(p, { service: 'move', kind: 'pickup', driver_id: pickup.driverId }), 201);
  await models.TaxiJourney.collection.updateOne({ _id: new (require('mongoose').Types.ObjectId)(booking.journey_id) }, { $set: { created_at: new Date(Date.now() - 11 * 60000) } });
  const list = ok(await h.api('GET', '/taxi/bookings?scope=all', { token: p.token })).bookings;
  assert.equal(list[0].status, 'cancelled');
  assert.equal(list[0].refunded_rwf, booking.total_rwf);
  assert.equal((await models.TaxiDriver.findById(pickup.driverId).lean()).in_use_journey_id, null, 'free again');
});

test('drivers apply as Ride, Taxi (with a stage) or Move in/out (a moving vehicle); a car switches Ride/Taxi', async () => {
  const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
  const apply = async (token, fields) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, typeof v === 'string' ? v : JSON.stringify(v));
    form.append('licence', new Blob([PDF], { type: 'application/pdf' }), 'licence.pdf');
    const res = await fetch(`${h.baseUrl()}/taxi/driver`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
    return { status: res.status, body: await res.json() };
  };
  const t = await h.createCustomer('Taxi Applicant');
  assert.equal((await apply(t.token, { service: 'taxi', vehicle: { make: 'Toyota', colour: 'White', plate_number: 'RAE 100 A', seats: 4 } })).status, 400, 'a taxi needs its stage');
  const taxi = await apply(t.token, { service: 'taxi', vehicle: { make: 'Toyota', colour: 'White', plate_number: 'RAE 100 A', seats: 4 }, stage: { ...NYABUGOGO, address: 'Nyabugogo stage' } });
  assert.equal(taxi.status, 201, JSON.stringify(taxi.body));
  assert.equal(taxi.body.driver.service, 'taxi');
  assert.equal(taxi.body.driver.stage.address, 'Nyabugogo stage');

  const m = await h.createCustomer('Truck Applicant');
  assert.equal((await apply(m.token, { service: 'move', vehicle: { kind: 'car', make: 'Toyota', colour: 'Blue', plate_number: 'RAE 900 B' } })).status, 400);
  const move = await apply(m.token, { service: 'move', vehicle: { kind: 'truck', make: 'Mitsubishi Fuso', colour: 'Blue', plate_number: 'RAE 900 B' } });
  assert.equal(move.status, 201, JSON.stringify(move.body));
  assert.equal(move.body.driver.vehicle.kind, 'truck');
  assert.equal(move.body.driver.vehicle.seats, 1);

  const r = await driver('Switching Driver', 'ride');
  assert.equal((await h.api('PATCH', '/taxi/driver', { token: r.token, body: { service: 'taxi' } })).status, 400, 'a stage first');
  const switched = ok(await h.api('PATCH', '/taxi/driver', { token: r.token, body: { service: 'taxi', stage: NYABUGOGO } }));
  assert.equal(switched.driver.service, 'taxi');
  assert.equal(switched.can_publish, false);
});
