// After a payment succeeds, orderService.#announcePaid runs follow-up steps.
// The ones that write to the order (its invoice, its delivery and the
// delivery_id link) finish before the customer is answered (bugs #16, #17);
// offering the order to drivers (in-app + SMS) runs in the background.
//  - A failing follow-up never turns a successful payment into an error: it
//    is logged and the payment response still succeeds.
//  - A slow SMS provider never holds up checkout, paying again or the
//    payment provider's confirmation.
//  - The order's delivery is linked (delivery_id) when the response returns.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const h = require('../helpers/testServer');

const SLOW_SMS_MS = 10000;
const QUICK_MS = 1000;

let models;
let config;
let signToken;
let invoiceService;
let deliveryService;
let paypackService;
let kitchen;

// An SMS gateway that answers only after 10 seconds.
const pendingSms = new Set();
const slowSms = http.createServer((req, res) => {
  const timer = setTimeout(() => res.end('{"status":"sent"}'), SLOW_SMS_MS);
  pendingSms.add(timer);
});

before(async () => {
  await h.start();
  models = require('../../src/models');
  config = require('../../src/config');
  ({ signToken } = require('../../src/utils/jwt'));
  invoiceService = require('../../src/services/kitchen/invoiceService');
  deliveryService = require('../../src/services/deliveryService');
  paypackService = require('../../src/services/paypackService');
  kitchen = await h.createKitchen({ name: 'Follow-up Kitchen', delivery_available: true, dishes: [{ name: 'Brochette', price_rwf: 3000 }] });
});
after(async () => {
  for (const timer of pendingSms) clearTimeout(timer);
  slowSms.closeAllConnections?.();
  await new Promise((resolve) => slowSms.close(() => resolve()));
  await h.stop();
});

/** Runs `fn` with `object[key]` replaced by a function that throws; returns what was logged. */
async function whileFailing(object, key, fn, { waitMs = 0 } = {}) {
  const original = object[key];
  const originalError = console.error;
  const logged = [];
  object[key] = async () => {
    throw new Error(`simulated ${key} failure`);
  };
  console.error = (...args) => logged.push(args.join(' '));
  try {
    const result = await fn();
    // Background steps fail after the response.
    if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
    return { result, logged };
  } finally {
    object[key] = original;
    console.error = originalError;
  }
}

const addToCart = (token) => h.api('POST', '/cart', { token, body: { menu_item_id: String(kitchen.items[0]._id), quantity: 1 } });

async function payForAnOrder() {
  const { token } = await h.createCustomer('Follow-up Customer');
  await addToCart(token);
  return h.api('POST', '/orders/checkout', { token, body: { delivery_location: h.NEARBY_ADDRESS, ...h.MOBILE_MONEY } });
}

async function assertPaid(res) {
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.payment_status, 'paid');
  assert.equal((await models.Order.findById(res.body.id).lean()).payment_status, 'paid');
}

/* ------------------------------ failures logged ------------------------------ */

test('the invoice step fails: the payment still succeeds and the failure is logged', async () => {
  const { result: res, logged } = await whileFailing(invoiceService, 'ensureForOrder', payForAnOrder);
  await assertPaid(res);
  assert.ok(logged.some((line) => line.includes('[invoice]') && line.includes('simulated ensureForOrder failure')), 'the failure is logged');
});

test('creating the delivery fails: the payment still succeeds and the failure is logged', async () => {
  const { result: res, logged } = await whileFailing(deliveryService, 'prepareOrderPlaced', payForAnOrder);
  await assertPaid(res);
  assert.ok(logged.some((line) => line.includes('[delivery] could not create') && line.includes('simulated prepareOrderPlaced failure')), 'the failure is logged');
});

test('offering to drivers fails in the background: the payment still succeeds and the failure is logged', async () => {
  const { result: res, logged } = await whileFailing(deliveryService, 'dispatch', payForAnOrder, { waitMs: 300 });
  await assertPaid(res);
  assert.ok((await models.Order.findById(res.body.id).lean()).delivery_id, 'the delivery was still created and linked');
  assert.ok(logged.some((line) => line.includes('[delivery] could not offer') && line.includes('simulated dispatch failure')), 'the failure is logged');
});

/* ------------------- slow SMS: quick answers, delivery linked ------------------- */

async function timed(fn) {
  const startedAt = Date.now();
  const res = await fn();
  return { res, ms: Date.now() - startedAt };
}

/** The order's delivery_id, read straight after the response (no waiting). */
const deliveryIdOf = async (orderId) => (await models.Order.findById(orderId).select('delivery_id').lean())?.delivery_id;

test('a 10 s SMS provider: checkout, paying again and the payment confirmation answer in under 1 s, with the delivery linked', async () => {
  await new Promise((resolve) => slowSms.listen(0, '127.0.0.1', resolve));
  const sms = config.notifications.sms;
  const savedSms = { ...sms };
  Object.assign(sms, { enabled: true, apiUrl: `http://127.0.0.1:${slowSms.address().port}/send`, apiKey: 'test-key' });

  // Two online drivers near the kitchen, so the order is offered by SMS.
  for (const n of [1, 2]) {
    const driver = await models.Driver.create({ name: `SMS Rider ${n}`, phone: `+25073000${String(process.pid % 1000).padStart(3, '0')}${n}`, verification_status: 'approved' });
    const token = signToken({ sub: String(driver._id), role: config.delivery.jwtRole });
    await h.api('PATCH', '/driver/availability', { token, body: { is_online: true } });
    await h.api('PATCH', '/driver/location', { token, body: { latitude: -1.9445, longitude: 30.0625, accuracy_m: 10 } });
  }

  try {
    // Checkout.
    const buyer = await h.createCustomer('SMS Buyer');
    await addToCart(buyer.token);
    const checkout = await timed(() => h.api('POST', '/orders/checkout', { token: buyer.token, body: { delivery_location: h.NEARBY_ADDRESS, ...h.MOBILE_MONEY } }));
    await assertPaid(checkout.res);
    assert.ok(await deliveryIdOf(checkout.res.body.id), 'checkout: delivery_id is set when the response returns');
    assert.ok(checkout.ms < QUICK_MS, `checkout answered in ${checkout.ms} ms`);

    // Paying again after a declined payment.
    await addToCart(buyer.token);
    const declined = await h.api('POST', '/orders/checkout', { token: buyer.token, body: { delivery_location: h.NEARBY_ADDRESS, ...h.MOBILE_MONEY, payment_simulate: 'fail' } });
    assert.equal(declined.body.payment_status, 'failed');
    const payAgain = await timed(() => h.api('POST', `/orders/${declined.body.id}/pay`, { token: buyer.token, body: { ...h.MOBILE_MONEY } }));
    await assertPaid(payAgain.res);
    assert.ok(await deliveryIdOf(declined.body.id), 'pay again: delivery_id is set when the response returns');
    assert.ok(payAgain.ms < QUICK_MS, `paying again answered in ${payAgain.ms} ms`);

    // The payment provider's confirmation (a real provider: the order waits for it).
    const original = { simulated: config.payments.simulated, cashin: paypackService.cashin, status: paypackService.transactionStatus };
    config.payments.simulated = false;
    paypackService.cashin = async () => ({ reference: `followup-${process.pid}`, status: 'processing' });
    paypackService.transactionStatus = async () => 'successful';
    try {
      await addToCart(buyer.token);
      const pending = await h.api('POST', '/orders/checkout', { token: buyer.token, body: { delivery_location: h.NEARBY_ADDRESS, ...h.MOBILE_MONEY } });
      assert.equal(pending.body.payment_status, 'pending', JSON.stringify(pending.body));
      const confirmed = await timed(() => h.api('POST', `/orders/${pending.body.id}/payment/check`, { token: buyer.token, body: {} }));
      await assertPaid(confirmed.res);
      assert.ok(await deliveryIdOf(pending.body.id), 'confirmation: delivery_id is set when the response returns');
      assert.ok(confirmed.ms < QUICK_MS, `the confirmation answered in ${confirmed.ms} ms`);
    } finally {
      Object.assign(config.payments, { simulated: original.simulated });
      paypackService.cashin = original.cashin;
      paypackService.transactionStatus = original.status;
    }
  } finally {
    Object.assign(sms, savedSms);
  }
});
