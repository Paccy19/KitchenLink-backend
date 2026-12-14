// After a payment succeeds, orderService.#announcePaid runs follow-up steps
// (the invoice, offering the order to delivery workers). They are awaited so
// the order is complete when the customer is answered (bugs #16, #17), but a
// failing follow-up must never turn a successful payment into an error: it
// is logged and the payment response still succeeds.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let invoiceService;
let deliveryService;
let kitchen;

before(async () => {
  await h.start();
  models = require('../../src/models');
  invoiceService = require('../../src/services/kitchen/invoiceService');
  deliveryService = require('../../src/services/deliveryService');
  kitchen = await h.createKitchen({ name: 'Follow-up Kitchen', delivery_available: true, dishes: [{ name: 'Brochette', price_rwf: 3000 }] });
});
after(() => h.stop());

/** Runs `fn` with `object[key]` replaced by a function that throws, and silences the expected error log. */
async function whileFailing(object, key, fn) {
  const original = object[key];
  const originalError = console.error;
  const logged = [];
  object[key] = async () => {
    throw new Error(`simulated ${key} failure`);
  };
  console.error = (...args) => logged.push(args.join(' '));
  try {
    return { result: await fn(), logged };
  } finally {
    object[key] = original;
    console.error = originalError;
  }
}

async function payForAnOrder() {
  const { token } = await h.createCustomer('Follow-up Customer');
  await h.api('POST', '/cart', { token, body: { menu_item_id: String(kitchen.items[0]._id), quantity: 1 } });
  return h.api('POST', '/orders/checkout', { token, body: { delivery_location: h.NEARBY_ADDRESS, ...h.MOBILE_MONEY } });
}

test('the invoice step fails: the payment still succeeds and the failure is logged', async () => {
  const { result: res, logged } = await whileFailing(invoiceService, 'ensureForOrder', payForAnOrder);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.payment_status, 'paid');
  assert.equal((await models.Order.findById(res.body.id).lean()).payment_status, 'paid');
  assert.ok(logged.some((line) => line.includes('[invoice]') && line.includes('simulated ensureForOrder failure')), 'the failure is logged');
});

test('offering the order to delivery workers fails: the payment still succeeds and the failure is logged', async () => {
  const { result: res, logged } = await whileFailing(deliveryService, 'handleOrderPlaced', payForAnOrder);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.payment_status, 'paid');
  assert.equal((await models.Order.findById(res.body.id).lean()).payment_status, 'paid');
  assert.ok(logged.some((line) => line.includes('[delivery]') && line.includes('simulated handleOrderPlaced failure')), 'the failure is logged');
});
