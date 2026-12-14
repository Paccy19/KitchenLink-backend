// Kitchen staff alerts (alerts.emit / alerts.toStaff) are saved before the
// action that raised them answers (the #13 family): the team inbox read
// straight after already has them. Four representative callers: a booking,
// seating a table with a server, flagging a ticket, a guest's service request.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let signToken;
let kitchen;
let owner;
let server;
let table;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};

/** Alerts saved for this kitchen whose title contains `text`, read with no waiting. */
const alertsTitled = async (text) =>
  (await models.StaffNotification.find({ vendor_id: kitchen.vendor._id }).select('title').lean()).filter((n) => n.title.includes(text));

before(async () => {
  await h.start();
  models = require('../../src/models');
  ({ signToken } = require('../../src/utils/jwt'));
  kitchen = await h.createKitchen({ name: 'Alert Kitchen', dishes: [{ name: 'Sambaza', price_rwf: 3000 }] });
  owner = signToken({ sub: String(kitchen.vendor._id), role: 'vendor' });
  server = await models.KitchenStaff.create({ vendor_id: kitchen.vendor._id, name: 'Server Ines', is_current: true });
  table = ok(await h.api('POST', '/vendor/tables', { token: owner, body: { label: 'Alert table', capacity: 2 } }), 201);
});
after(() => h.stop());

test('a booking made by the kitchen: the "New booking" alert is saved when it answers', async () => {
  ok(await h.api('POST', '/vendor/reservations', { token: owner, body: { name: 'Alert Guest', party_size: 2, starts_at: new Date(Date.now() + 3 * 86400000).toISOString() } }), 201);
  assert.equal((await alertsTitled('New booking: Alert Guest')).length, 1);
});

test('seating a table with a server: the server\'s "New table" alert is saved when it answers', async () => {
  ok(await h.api('POST', '/vendor/table-sessions', { token: owner, body: { table_id: table.id, guest_count: 2, server_id: String(server._id) } }), 201);
  assert.equal((await alertsTitled(`New table: ${table.label}`)).length, 1);
});

test('a ticket flagged as delayed: the alert is saved when it answers', async () => {
  const { token } = await h.createCustomer('Flag Customer');
  ok(await h.api('POST', '/cart', { token, body: { menu_item_id: String(kitchen.items[0]._id), quantity: 1 } }));
  const order = ok(await h.api('POST', '/orders/checkout', { token, body: { fulfillment: 'pickup', ...h.MOBILE_MONEY } }));
  const saved = await models.Order.findById(order.id).lean();
  const before = (await models.StaffNotification.countDocuments({ vendor_id: kitchen.vendor._id }));
  ok(await h.api('POST', `/vendor/kitchen/orders/${order.id}/tickets/${saved.tickets[0]._id}/flags`, { token: owner, body: { kind: 'delayed', minutes: 10 } }), 201);
  assert.ok((await models.StaffNotification.countDocuments({ vendor_id: kitchen.vendor._id })) > before, 'a flag alert exists');
});

test('a guest asks for the bill: the service request alert is saved when it answers', async () => {
  const seatToken = table.seats[0].token;
  const before = (await models.StaffNotification.countDocuments({ vendor_id: kitchen.vendor._id }));
  ok(await h.api('POST', `/tables/${seatToken}/requests`, { body: { kind: 'request_bill' } }), 201);
  assert.ok((await models.StaffNotification.countDocuments({ vendor_id: kitchen.vendor._id })) > before, 'a service request alert exists');
});
