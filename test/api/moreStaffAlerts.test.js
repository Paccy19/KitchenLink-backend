// Staff alerts the first audit missed (found by the no-floating-promises lint
// pilot) are saved before the action answers: assigning a ticket, a shop
// product running low, a table's bill paid in full.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let signToken;
let kitchen;
let owner;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const alertTitles = async () => (await models.StaffNotification.find({ vendor_id: kitchen.vendor._id }).select('title').lean()).map((n) => n.title);

before(async () => {
  await h.start();
  models = require('../../src/models');
  ({ signToken } = require('../../src/utils/jwt'));
  kitchen = await h.createKitchen({ name: 'More Alerts Kitchen', dishes: [{ name: 'Ugali', price_rwf: 2000 }] });
  await models.KitchenModuleState.create({ vendor_id: kitchen.vendor._id, enabled: ['store'] });
  owner = signToken({ sub: String(kitchen.vendor._id), role: 'vendor' });
});
after(() => h.stop());

test('a ticket assigned to a cook: their "is yours" alert is saved when the call answers', async () => {
  const cook = await models.KitchenStaff.create({ vendor_id: kitchen.vendor._id, name: 'Cook Jean', is_active: true, is_current: true });
  const { token } = await h.createCustomer('Assign Customer');
  ok(await h.api('POST', '/cart', { token, body: { menu_item_id: String(kitchen.items[0]._id), quantity: 1 } }));
  const order = ok(await h.api('POST', '/orders/checkout', { token, body: { fulfillment: 'pickup', ...h.MOBILE_MONEY } }));
  const ticket = (await models.Order.findById(order.id).lean()).tickets[0];
  ok(await h.api('PATCH', `/vendor/kitchen/orders/${order.id}/tickets/${ticket._id}/assign`, { token: owner, body: { staff_id: String(cook._id) } }));
  assert.ok((await alertTitles()).includes(`${ticket.code} is yours`));
});

test('a shop product taken down to its alert level: the "Low stock" alert is saved when the call answers', async () => {
  const product = ok(await h.api('POST', '/vendor/store/products', { token: owner, body: { status: 'published', name: 'Soap', price_rwf: 900, stock: 5, low_stock_threshold: 2 } }), 201);
  ok(await h.api('POST', `/vendor/store/products/${product.id}/stock`, { token: owner, body: { delta: -3, reason: 'damaged', note: 'Broken bars' } }));
  assert.ok((await alertTitles()).includes('Low stock: Soap'), JSON.stringify(await alertTitles()));
});

test('a table bill paid in full at the till: the "has paid" alert is saved when the payment answers', async () => {
  const table = ok(await h.api('POST', '/vendor/tables', { token: owner, body: { label: 'Paid table', capacity: 1 } }), 201);
  const seatToken = table.seats[0].token;
  const session = ok(await h.api('POST', `/tables/${seatToken}/session`, { body: {} }), 201);
  const placed = ok(await h.api('POST', `/tables/${seatToken}/orders`, {
    headers: { 'x-dining-session-key': session.session_key },
    body: { items: [{ menu_item_id: String(kitchen.items[0]._id), quantity: 1 }] },
  }), 201);
  const order = await models.Order.findById(placed.order.id).lean();
  const bill = ok(await h.api('GET', `/vendor/invoices/${order.invoice_id}`, { token: owner }));
  ok(await h.api('POST', `/vendor/invoices/${order.invoice_id}/payments`, { token: owner, body: { amount_rwf: bill.balance_due_rwf, idempotency_key: `paid-table-payment-${process.pid}-001`, method: 'cash' } }));
  assert.ok((await alertTitles()).includes('Paid table has paid'), JSON.stringify(await alertTitles()));
});
