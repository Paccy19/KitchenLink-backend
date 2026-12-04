// Big events as a kitchen module: on for every kitchen unless it (or the
// platform) turns it off. Off: the kitchen leaves the Big Event lists and
// takes no new event quotes, bookings or special-delivery requests; events
// already booked carry on (paying the balance, delivery).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { start, stop, api, createKitchen, createCustomer, NEARBY_ADDRESS, MOBILE_MONEY } = require('../helpers/testServer');
const { signToken } = require('../../src/utils/jwt');
const config = require('../../src/config');
const models = require('../../src/models');

const DAY_MS = 24 * 60 * 60 * 1000;
const tokenFor = (vendor) => signToken({ sub: String(vendor._id), role: 'vendor' });
const offer = (name) => ({
  enabled: true,
  packages: [{ id: `${name.slice(0, 4).toLowerCase()}pkg1`, name, enabled: true, tiers: [{ min_guests: 20, max_guests: 300, price_per_plate_rwf: 5000 }], menu: ['Rice', 'Beef'] }],
});

let A;
let B;
let admin;

before(async () => {
  await start();
  ({ vendor: A } = await createKitchen({ name: 'Party Caterer', event_package: offer('Party buffet') }));
  ({ vendor: B } = await createKitchen({ name: 'Wedding Caterer', event_package: offer('Wedding buffet') }));
  const doc = await models.Admin.create({ name: 'Root', email: 'root.events@kitchenlink.test', role: 'super_admin', status: 'active', is_active: true, uses_default_password: false });
  admin = signToken({ sub: String(doc._id), role: config.admin.jwtRole });
});
after(stop);

const ok = (res) => {
  assert.ok(res.status >= 200 && res.status < 300, `${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};
const eventKitchens = async () => ok(await api('GET', '/home/vendors?events=1&guests=50')).vendors.map((v) => v.name);
const quote = (vendor) =>
  api('POST', '/orders/event-quote', {
    body: { vendor_id: String(vendor._id), guests: 50, fulfillment: 'pickup', event_at: new Date(Date.now() + 10 * DAY_MS).toISOString() },
  });

test('big events is a module, on by default, so nothing changes for kitchens', async () => {
  const list = ok(await api('GET', '/vendor/modules', { token: tokenFor(A) }));
  const mod = list.modules.find((m) => m.key === 'big_events');
  assert.ok(mod, 'listed with the other modules');
  assert.equal(mod.active, true);
  assert.deepEqual((await eventKitchens()).sort(), ['Party Caterer', 'Wedding Caterer']);
  assert.equal((await quote(A)).status, 200);
});

test('a kitchen that turns it off leaves the lists and takes no new event orders; others are untouched', async () => {
  // An event booked while it was on.
  const { token } = await createCustomer();
  const booked = ok(await api('POST', '/orders/event-checkout', {
    token,
    body: { vendor_id: String(A._id), guests: 50, fulfillment: 'pickup', event_at: new Date(Date.now() + 10 * DAY_MS).toISOString(), ...MOBILE_MONEY },
  }));

  ok(await api('PUT', '/vendor/modules/big_events', { token: tokenFor(A), body: { enabled: false } }));
  assert.deepEqual(await eventKitchens(), ['Wedding Caterer']);
  const map = ok(await api('GET', '/home/vendors/map?events=1')).vendors.map((v) => v.name);
  assert.ok(!map.includes('Party Caterer'), 'not on the Big Event map either');
  const refused = await quote(A);
  assert.equal(refused.status, 404);
  assert.equal(refused.body.error.code, 'MODULE_DISABLED');
  const special = await api('POST', '/special-deliveries', {
    token,
    body: { vendor_id: String(A._id), guests: 50, event_at: new Date(Date.now() + 10 * DAY_MS).toISOString(), delivery_location: NEARBY_ADDRESS },
  });
  assert.equal(special.status, 404, JSON.stringify(special.body));
  const save = await api('PUT', '/vendor/event-package', { token: tokenFor(A), body: offer('Party buffet') });
  assert.equal(save.status, 403);
  assert.equal(save.body.error.code, 'MODULE_DISABLED');
  // The kitchen still sees its packages, and the booked event carries on.
  ok(await api('GET', '/vendor/event-package', { token: tokenFor(A) }));
  const order = booked.order || booked;
  ok(await api('GET', `/orders/${order.id}`, { token }));
  assert.equal((await quote(B)).status, 200, 'another kitchen is not affected');

  ok(await api('PUT', '/vendor/modules/big_events', { token: tokenFor(A), body: { enabled: true } }));
  assert.equal((await quote(A)).status, 200, 'back on: as before, packages kept');
});

test('an administrator can turn it off for one kitchen or for everyone', async () => {
  ok(await api('PUT', `/admin/modules/vendors/${B._id}/big_events`, { token: admin, body: { allowed: false } }));
  assert.deepEqual(await eventKitchens(), ['Party Caterer']);
  ok(await api('PUT', `/admin/modules/vendors/${B._id}/big_events`, { token: admin, body: { allowed: true } }));

  ok(await api('PUT', '/admin/modules/big_events', { token: admin, body: { available: false } }));
  assert.deepEqual(await eventKitchens(), []);
  assert.equal((await quote(B)).status, 404);
  ok(await api('PUT', '/admin/modules/big_events', { token: admin, body: { available: true } }));
  assert.deepEqual((await eventKitchens()).sort(), ['Party Caterer', 'Wedding Caterer']);
});
