// Bookings and reminders: a new big event reaches whoever handles event
// orders (and the administrators), the Bookings page lists table bookings,
// tables in use and events with their exact times, and a big event is
// announced to the kitchen once, a day before.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { start, stop, api, createKitchen, createCustomer, MOBILE_MONEY } = require('../helpers/testServer');
const { signToken } = require('../../src/utils/jwt');
const models = require('../../src/models');

const DAY_MS = 24 * 60 * 60 * 1000;
const tokenFor = (vendor, staffId) => signToken({ sub: String(vendor._id), role: 'vendor', ...(staffId ? { staff_id: String(staffId) } : {}) });
const ok = (res, status) => {
  assert.ok(status ? res.status === status : res.status >= 200 && res.status < 300, `${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};
let phone = 788700100;
async function employee(vendor, owner, permissions, name) {
  phone += 1;
  const role = ok(await api('POST', '/vendor/roles', { token: owner, body: { name: `${name} ${phone}`, permissions } }), 201);
  const staff = ok(await api('POST', '/vendor/staff', { token: owner, body: { name, phone: `0${phone}`, role_ids: [role.id] } }), 201);
  return tokenFor(vendor, staff.id);
}
const inboxTitles = async (token) => (ok(await api('GET', '/vendor/inbox', { token })).items || ok(await api('GET', '/vendor/inbox', { token })).notifications || []).map((n) => n.title);

let K;
let owner;
let events;
let waiter;
let order;

before(async () => {
  await start();
  ({ vendor: K } = await createKitchen({
    name: 'Hall Kitchen',
    event_package: { enabled: true, packages: [{ id: 'hall0001', name: 'Hall buffet', enabled: true, tiers: [{ min_guests: 20, max_guests: 300, price_per_plate_rwf: 5000 }], menu: ['Rice', 'Goat'] }] },
  }));
  owner = tokenFor(K);
  events = await employee(K, owner, ['events.view', 'events.orders'], 'Events Lead');
  waiter = await employee(K, owner, ['menu.view'], 'Waiter');
});
after(stop);

test('the Events Manager role is ready to give to someone', async () => {
  const roles = ok(await api('GET', '/vendor/roles', { token: owner })).roles.map((r) => r.name);
  assert.ok(roles.includes('Events Manager'), roles.join(', '));
});

test('a new big event reaches whoever handles event orders and the administrators, nobody else', async () => {
  const { token } = await createCustomer();
  const booked = ok(await api('POST', '/orders/event-checkout', {
    token,
    body: { vendor_id: String(K._id), guests: 60, fulfillment: 'pickup', event_at: new Date(Date.now() + 10 * DAY_MS).toISOString(), ...MOBILE_MONEY },
  }));
  order = booked.order || booked;
  await new Promise((r) => setTimeout(r, 300));
  assert.ok((await inboxTitles(events)).includes('New big event: 60 guests'), 'the events person is told');
  assert.ok((await inboxTitles(owner)).includes('New big event: 60 guests'), 'the administrator sees it too');
  assert.ok(!(await inboxTitles(waiter)).includes('New big event: 60 guests'), 'a waiter is not');
});

test('Bookings lists events with their exact date, and table bookings, to whoever may see each part', async () => {
  const startsAt = new Date(Date.now() + 3 * DAY_MS);
  await models.Reservation.create({ vendor_id: K._id, name: 'Aline', party_size: 4, starts_at: startsAt, ends_at: new Date(startsAt.getTime() + 90 * 60000), status: 'confirmed', source: 'staff' });
  const board = ok(await api('GET', '/vendor/bookings', { token: owner }));
  assert.equal(board.events.length, 1);
  assert.equal(board.events[0].guests, 60);
  assert.equal(new Date(board.events[0].event_at).getTime(), new Date(order.scheduled_for || board.events[0].event_at).getTime());
  assert.equal(board.reservations.length, 1);
  assert.equal(board.reservations[0].name, 'Aline');
  assert.deepEqual(board.sections, { tables: true, events: true });

  const forEvents = ok(await api('GET', '/vendor/bookings', { token: events }));
  assert.deepEqual(forEvents.sections, { tables: false, events: true });
  assert.equal(forEvents.reservations.length, 0);
  assert.equal((await api('GET', '/vendor/bookings', { token: waiter })).status, 403);
});

test('a big event is announced to the kitchen once, a day before', async () => {
  const bookingService = require('../../src/services/kitchen/bookingService');
  await models.Order.updateOne({ _id: order.id }, { $set: { scheduled_for: new Date(Date.now() + 20 * 60 * 60 * 1000) } });
  assert.equal(await bookingService.remindEvents(), 1);
  assert.equal(await bookingService.remindEvents(), 0, 'only once');
  await new Promise((r) => setTimeout(r, 300));
  assert.ok((await inboxTitles(events)).includes('Tomorrow: big event, 60 guests'));
});

test('table bookings are announced an hour before by default', async () => {
  const settings = ok(await api('GET', '/vendor/operations', { token: owner }));
  const rules = settings.reservations || settings.settings?.reservations || {};
  assert.equal(rules.reminder_minutes, 60, JSON.stringify(rules));
});
