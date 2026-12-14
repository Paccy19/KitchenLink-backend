// Loyalty points for a paid bill (customerService.earnForInvoice) are added
// before the payment answers: the customer's balance read straight after
// already has them. If adding them fails, the payment still succeeds and the
// failure is logged.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let signToken;
let kitchen;
let owner;
let seq = 0;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};

before(async () => {
  await h.start();
  models = require('../../src/models');
  ({ signToken } = require('../../src/utils/jwt'));
  kitchen = await h.createKitchen({ name: 'Loyalty Kitchen', dishes: [{ name: 'Burger', price_rwf: 6000 }] });
  owner = signToken({ sub: String(kitchen.vendor._id), role: 'vendor' });
  ok(await h.api('PUT', '/vendor/operations', { token: owner, body: { loyalty: { enabled: true, earn_per_rwf: 1000, point_value_rwf: 100 } } }));
});
after(() => h.stop());

/** A table bill of two burgers (12,000 RWF) with a kitchen customer on it. */
async function billWithCustomer() {
  seq += 1;
  const customer = ok(await h.api('POST', '/vendor/customers', { token: owner, body: { name: `Regular ${seq}`, phone: `07886000${String(seq).padStart(2, '0')}` } }), 201);
  const table = ok(await h.api('POST', '/vendor/tables', { token: owner, body: { label: `Loyalty table ${seq}`, capacity: 1 } }), 201);
  const seatToken = table.seats[0].token;
  const session = ok(await h.api('POST', `/tables/${seatToken}/session`, { body: {} }), 201);
  const placed = ok(await h.api('POST', `/tables/${seatToken}/orders`, {
    headers: { 'x-dining-session-key': session.session_key },
    body: { items: [{ menu_item_id: String(kitchen.items[0]._id), quantity: 2 }] },
  }), 201);
  const order = await models.Order.findById(placed.order.id).lean();
  const bill = ok(await h.api('PUT', `/vendor/invoices/${order.invoice_id}/customer`, { token: owner, body: { customer_id: customer.id } }));
  return { customer, bill };
}

const pay = (bill) =>
  h.api('POST', `/vendor/invoices/${bill.id}/payments`, { token: owner, body: { amount_rwf: bill.balance_due_rwf, idempotency_key: `loyalty-payment-${process.pid}-${seq}`, method: 'cash' } });

test('a bill paid at the till: the customer has their points when the payment answers', async () => {
  const { customer, bill } = await billWithCustomer();
  ok(await pay(bill));
  const saved = await models.KitchenCustomer.findById(customer.id).lean();
  assert.equal(saved.loyalty_points, 12, 'RWF 12,000 at 1 point per RWF 1,000');
});

test('adding the points fails: the payment still succeeds and the failure is logged', async () => {
  const customerService = require('../../src/services/kitchen/customerService');
  const { bill } = await billWithCustomer();
  const original = customerService.earnForInvoice;
  const originalError = console.error;
  const logged = [];
  customerService.earnForInvoice = async () => {
    throw new Error('simulated loyalty failure');
  };
  console.error = (...args) => logged.push(args.join(' '));
  try {
    const paid = ok(await pay(bill));
    assert.equal(paid.status, 'paid', JSON.stringify(paid));
  } finally {
    customerService.earnForInvoice = original;
    console.error = originalError;
  }
  assert.ok(logged.some((line) => line.includes('[loyalty]') && line.includes('simulated loyalty failure')), 'the failure is logged');
});
