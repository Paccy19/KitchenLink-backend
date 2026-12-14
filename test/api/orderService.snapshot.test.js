// Snapshot of the customer order flows (services/orderService.js) through the
// real API, recorded before its readability refactor (B5) so the refactor can
// prove nothing changed. Each step records the response (status and body) and
// the order's records afterwards: Order, Payments, Delivery, Refunds and its
// platform ledger entries. Ids, times, order numbers, payment references and
// codes are masked; everything else must match exactly, key order included.
//
// Road distances come from a local stub, so prices and times are fixed.
// After an intended change, re-record with:
//   UPDATE_SNAPSHOTS=1 node --test test/api/orderService.snapshot.test.js
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { drain } = require('../../src/utils/background');

const SNAPSHOT_FILE = path.join(__dirname, '__snapshots__', 'orderService.snapshot.json');
const DAY_MS = 24 * 60 * 60 * 1000;

const route = { distanceM: 3000, durationS: 600 };
const osrm = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ code: 'Ok', routes: [{ distance: route.distanceM, duration: route.durationS }] }));
});

let h;
let models;
let config;
let signToken;
const steps = [];

/* ------------------------------- recording ------------------------------- */

const mask = (text) =>
  text
    .replace(/OFK-\d{8}-[0-9A-F]{6}/g, '<order_number>')
    .replace(/\b[A-Z_]+-\d{13}-\d{6}\b/g, '<reference>')
    .replace(/[0-9a-f]{32,}/g, '<hash>')
    .replace(/[0-9a-f]{24}/g, '<id>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<time>')
    .replace(/"(pickup_code|code)":"\d{4,6}"/g, '"$1":"<code>"')
    // Kitchen ticket codes (e.g. "K144BFA") are random too; error codes have no digits.
    // Kitchen ticket codes: the department prefix and the order number's random part (e.g. "K144BFA", "KFDCDFC").
    .replace(/"code":"[A-Z]{1,4}[0-9A-F]{6}"/g, '"code":"<ticket_code>"')
    .replace(/"code":"(?=[A-Z0-9-]*\d)[A-Z0-9-]{4,12}"/g, '"code":"<ticket_code>"')
    .replace(/\+?(250)?07\d{8}/g, '<phone>')
    .replace(/kitchenlink_\d+_test/g, '<db>')
    .replace(/"request_id":"[^"]*"/g, '"request_id":"<request_id>"');

const masked = (value) => JSON.parse(mask(JSON.stringify(value === undefined ? null : value)));

/**
 * Waits until background work has settled: first everything started with
 * runInBackground (driver offers among it, #29), then the counts below stop
 * changing for anything else.
 */
async function settle() {
  await drain();
  let last = '';
  for (let stable = 0, tries = 0; stable < 3 && tries < 40; tries += 1) {
    const counts = await Promise.all([models.Delivery, models.Invoice, models.Notification, models.Transaction, models.Payment].map((m) => m.countDocuments()));
    // Orders change in the background too (e.g. tickets cancelled after a cancel).
    const orders = await models.Order.find().select('status payment_status items.service_status tickets.status').lean();
    const now = `${counts.join(',')}|${JSON.stringify(orders)}`;
    stable = now === last ? stable + 1 : 0;
    last = now;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function orderRecords(orderId) {
  if (!orderId) return null;
  const strip = ({ __v, ...rest }) => rest;
  const byOrder = { order_id: orderId };
  const [order, payments, deliveries, refunds, ledger] = await Promise.all([
    models.Order.findById(orderId).select('+pickup_code').lean(),
    models.Payment.find(byOrder).sort({ _id: 1 }).lean(),
    models.Delivery.find(byOrder).sort({ _id: 1 }).lean(),
    models.Refund.find(byOrder).sort({ _id: 1 }).lean(),
    models.Transaction.find(byOrder).sort({ _id: 1 }).lean(),
  ]);
  return {
    order: order && strip(order),
    payments: payments.map(strip),
    deliveries: deliveries.map(strip),
    refunds: refunds.map(strip),
    ledger: ledger.map((t) => ({ type: t.type, direction: t.direction, status: t.status, amount_rwf: t.amount_rwf, description: t.description })),
  };
}

/** Records one API call and, when it concerns an order, that order's records. */
async function step(name, res, orderId = res.body?.id) {
  await settle();
  steps.push({ name, status: res.status, body: masked(res.body), records: masked(await orderRecords(orderId)) });
  return res.body;
}

/* --------------------------------- setup --------------------------------- */

let kitchen;
let other;
let closedKitchen;
let inactiveKitchen;
let specialKitchen;
let plainKitchen;
let shop;
let caterer;
let shopOwner;

before(async () => {
  await new Promise((resolve) => osrm.listen(0, '127.0.0.1', resolve));
  process.env.ROUTING_PROVIDER = 'osrm';
  process.env.OSRM_URL = `http://127.0.0.1:${osrm.address().port}`;
  process.env.OSRM_MIN_INTERVAL_MS = '0';
  h = require('../helpers/testServer');
  await h.start();
  models = require('../../src/models');
  config = require('../../src/config');
  ({ signToken } = require('../../src/utils/jwt'));

  kitchen = await h.createKitchen({
    name: 'Snapshot Kitchen',
    phone: '0788000111',
    delivery_available: true,
    estimated_prep_time: 20,
    dishes: [
      { name: 'Isombe', price_rwf: 4000, preparation_time_minutes: 25 },
      { name: 'Brochette', price_rwf: 2500 },
      { name: 'Sold out', price_rwf: 1000, is_available: false },
    ],
  });
  other = await h.createKitchen({ name: 'Other Kitchen', dishes: [{ name: 'Chips', price_rwf: 1500 }] });
  closedKitchen = await h.createKitchen({ name: 'Closed Kitchen', is_open: false, dishes: [{ name: 'Soup', price_rwf: 3000 }] });
  inactiveKitchen = await h.createKitchen({ name: 'Inactive Kitchen', is_active: false, dishes: [{ name: 'Tea', price_rwf: 500 }] });
  specialKitchen = await h.createKitchen({
    name: 'Special Kitchen',
    special: { text: 'Goat stew tomorrow', cutoff_at: new Date(Date.now() + 6 * 60 * 60 * 1000), delivery_at: new Date(Date.now() + DAY_MS), is_active: true, updated_at: new Date() },
    dishes: [{ name: 'Goat stew', price_rwf: 6000 }],
  });
  plainKitchen = await h.createKitchen({ name: 'No Special Kitchen', dishes: [{ name: 'Beans', price_rwf: 2000 }] });

  ({ vendor: shop } = await h.createKitchen({ name: 'Snapshot Shop', vendor_type: 'fresh_produce' }));
  await models.KitchenModuleState.create({ vendor_id: shop._id, enabled: ['store'] });
  shopOwner = signToken({ sub: String(shop._id), role: 'vendor' });

  ({ vendor: caterer } = await h.createKitchen({
    name: 'Snapshot Caterer',
    event_package: {
      enabled: true,
      packages: [{ id: 'wedding1', name: 'Wedding buffet', enabled: true, tiers: [{ min_guests: 50, max_guests: 300, price_per_plate_rwf: 5000 }], menu: ['Rice', 'Chicken'] }],
    },
    delivery_coverage: { big_event_enabled: true, areas: [{ id: 'radius01', kind: 'radius', radius_km: 20 }] },
  }));
  await models.KitchenModuleState.updateOne({ vendor_id: caterer._id }, { $addToSet: { enabled: 'big_events' } }, { upsert: true });
});

after(async () => {
  await h.stop();
  await new Promise((resolve) => osrm.close(resolve));
});

/* --------------------------------- flows --------------------------------- */

const dish = (k, i = 0) => String(k.items[i]._id);
const addToCart = (token, body) => h.api('POST', '/cart', { token, body });
const checkout = (token, body = {}) => h.api('POST', '/orders/checkout', { token, body: { delivery_location: h.NEARBY_ADDRESS, ...h.MOBILE_MONEY, ...body } });
const agent = (orderId, status, extra = {}) =>
  h.api('PATCH', `/orders/agent/orders/${orderId}/status`, { headers: { 'x-agent-key': config.orders.agentKey }, body: { status, ...extra } });

test('order flows give exactly the recorded responses and records', async () => {
  const c = await h.createCustomer('Snapshot Customer');
  const { token } = c;

  // Errors before any order exists.
  await step('checkout: empty cart', await checkout(token));
  await addToCart(token, { menu_item_id: dish(kitchen, 0), quantity: 2 });
  await step('checkout: card is not available', await checkout(token, { payment_method: 'card', payment_details: { card_number: '4111111111111111', card_expiry: '12/30', card_cvv: '123' } }));
  await step('checkout: unknown payment method', await checkout(token, { payment_method: 'cash' }));
  await step('checkout: missing address', await h.api('POST', '/orders/checkout', { token, body: { ...h.MOBILE_MONEY } }));
  await step('checkout: scheduled in the past', await checkout(token, { order_type: 'scheduled', scheduled_for: new Date(Date.now() - 60000).toISOString() }));
  Object.assign(route, { distanceM: 120000, durationS: 7200 });
  await step('checkout: far address', await checkout(token, { delivery_location: { address: 'Huye', latitude: -2.6, longitude: 29.74 } }));
  Object.assign(route, { distanceM: 3000, durationS: 600 });

  // Immediate delivery, paid, then through the kitchen statuses to ready.
  await addToCart(token, { menu_item_id: dish(kitchen, 1), quantity: 1 });
  const paid = await step('checkout: immediate delivery, paid', await checkout(token, { delivery_location: { ...h.NEARBY_ADDRESS, note: 'Blue gate' } }));
  await step('detail', await h.api('GET', `/orders/${paid.id}`, { token }), paid.id);
  await step('track', await h.api('GET', `/orders/${paid.id}/track`, { token }), paid.id);
  for (const status of ['confirmed', 'preparing', 'ready']) await step(`agent: ${status}`, await agent(paid.id, status), paid.id);
  await step('agent: unknown status', await agent(paid.id, 'teleported'), paid.id);
  await step('agent: no key', await h.api('PATCH', `/orders/agent/orders/${paid.id}/status`, { body: { status: 'delivered' } }), paid.id);
  await step('track when ready', await h.api('GET', `/orders/${paid.id}/track`, { token }), paid.id);
  await step('resend delivery code', await h.api('POST', `/orders/${paid.id}/delivery-code/resend`, { token, body: {} }), paid.id);

  // Payment declined, retried.
  await addToCart(token, { menu_item_id: dish(kitchen, 1), quantity: 3 });
  const failed = await step('checkout: payment declined', await checkout(token, { payment_simulate: 'fail' }));
  await step('pay again: declined', await h.api('POST', `/orders/${failed.id}/pay`, { token, body: { ...h.MOBILE_MONEY, payment_simulate: 'fail' } }), failed.id);
  await step('pay again: paid', await h.api('POST', `/orders/${failed.id}/pay`, { token, body: { ...h.MOBILE_MONEY } }), failed.id);
  await step('pay again: already paid', await h.api('POST', `/orders/${failed.id}/pay`, { token, body: { ...h.MOBILE_MONEY } }), failed.id);
  await step('payment check', await h.api('POST', `/orders/${failed.id}/payment/check`, { token, body: {} }), failed.id);

  // Cancelling: a paid order (refund) and an unpaid one.
  await step('cancel paid order', await h.api('POST', `/orders/${failed.id}/cancel`, { token, body: { reason: 'Changed my mind' } }), failed.id);
  await step('cancel twice', await h.api('POST', `/orders/${failed.id}/cancel`, { token, body: {} }), failed.id);
  await addToCart(token, { menu_item_id: dish(kitchen, 0), quantity: 1 });
  const unpaid = await step('checkout: unpaid (declined)', await checkout(token, { payment_simulate: 'fail' }));
  await step('cancel unpaid order', await h.api('POST', `/orders/${unpaid.id}/cancel`, { token, body: {} }), unpaid.id);
  await step('refunds list', await h.api('GET', '/orders/refunds', { token }), null);

  // Pickup, then switched to delivery.
  await addToCart(token, { menu_item_id: dish(kitchen, 0), quantity: 1 });
  const pickup = await step('checkout: pickup', await h.api('POST', '/orders/checkout', { token, body: { fulfillment: 'pickup', delivery_location: { note: '  I will be at the door  ' }, ...h.MOBILE_MONEY } }));
  await step('track pickup', await h.api('GET', `/orders/${pickup.id}/track`, { token }), pickup.id);
  await step('switch quote', await h.api('POST', `/orders/${pickup.id}/switch-to-delivery/quote`, { token, body: { delivery_location: h.NEARBY_ADDRESS } }), pickup.id);
  await step('switch to delivery', await h.api('POST', `/orders/${pickup.id}/switch-to-delivery`, { token, body: { delivery_location: h.NEARBY_ADDRESS, ...h.MOBILE_MONEY } }), pickup.id);
  await step('switch again', await h.api('POST', `/orders/${pickup.id}/switch-to-delivery/quote`, { token, body: { delivery_location: h.NEARBY_ADDRESS } }), pickup.id);
  // An unpaid pickup order switches without charging the fee now.
  await addToCart(token, { menu_item_id: dish(kitchen, 1), quantity: 1 });
  const unpaidPickup = await step('checkout: pickup, declined', await h.api('POST', '/orders/checkout', { token, body: { fulfillment: 'pickup', ...h.MOBILE_MONEY, payment_simulate: 'fail' } }));
  await step('switch unpaid pickup to delivery', await h.api('POST', `/orders/${unpaidPickup.id}/switch-to-delivery`, { token, body: { delivery_location: h.NEARBY_ADDRESS } }), unpaidPickup.id);
  await step('switch: bad address', await h.api('POST', `/orders/${unpaidPickup.id}/switch-to-delivery`, { token, body: { delivery_location: { address: '' } } }), unpaidPickup.id);

  // Scheduled for later.
  await addToCart(token, { menu_item_id: dish(kitchen, 1), quantity: 2 });
  await step('checkout: scheduled', await checkout(token, { order_type: 'scheduled', scheduled_for: new Date(Date.now() + 5 * 60 * 60 * 1000).toISOString() }));

  // Cart problems.
  await addToCart(token, { menu_item_id: dish(kitchen, 0), quantity: 1 });
  await models.MenuItem.updateOne({ _id: dish(kitchen, 0) }, { $set: { is_available: false } });
  await step('checkout: dish became unavailable', await checkout(token));
  await models.MenuItem.updateOne({ _id: dish(kitchen, 0) }, { $set: { is_available: true } });
  // The cart API keeps one kitchen per basket, so the second kitchen's line is written directly.
  await models.CartItem.create({ customer_id: c.customer.id, menu_item_id: other.items[0]._id, vendor_id: other.vendor._id, quantity: 1 });
  await step('checkout: two kitchens', await checkout(token));
  await h.api('DELETE', '/cart', { token });

  for (const [label, k] of [['closed', closedKitchen], ['inactive', inactiveKitchen]]) {
    const buyer = await h.createCustomer(`Buyer ${label}`);
    // The cart refuses an inactive kitchen's dishes, so the kitchen is switched off after adding.
    if (label === 'inactive') await models.Vendor.updateOne({ _id: k.vendor._id }, { $set: { is_active: true } });
    await addToCart(buyer.token, { menu_item_id: dish(k), quantity: 1 });
    if (label === 'inactive') await models.Vendor.updateOne({ _id: k.vendor._id }, { $set: { is_active: false } });
    await step(`checkout: kitchen ${label}`, await checkout(buyer.token));
  }
  const closedLater = await h.createCustomer('Closed later');
  await addToCart(closedLater.token, { menu_item_id: dish(closedKitchen), quantity: 1 });
  await step('checkout: closed kitchen, scheduled', await checkout(closedLater.token, { order_type: 'scheduled', scheduled_for: new Date(Date.now() + 26 * 60 * 60 * 1000).toISOString() }));

  // Pre-orders (the kitchen's special).
  const pre = await h.createCustomer('Pre-order buyer');
  await addToCart(pre.token, { menu_item_id: dish(specialKitchen), quantity: 1 });
  await step('checkout: pre-order', await checkout(pre.token, { order_type: 'preorder' }));
  await addToCart(pre.token, { menu_item_id: dish(plainKitchen), quantity: 1 });
  await step('checkout: pre-order without a special', await checkout(pre.token, { order_type: 'preorder' }));
  await h.api('DELETE', '/cart', { token: pre.token });

  // Store products (grocery basket): one paid pickup order, then out of stock.
  const product = (await h.api('POST', '/vendor/store/products', { token: shopOwner, body: { status: 'published', name: 'Tomatoes', unit: 'kg', unit_amount: 0.5, unit_price_rwf: 1200, stock: 3 } })).body;
  const grocer = await h.createCustomer('Grocery buyer');
  await addToCart(grocer.token, { product_id: product.id, quantity: 2, substitution: 'none' });
  await step('checkout: grocery pickup', await h.api('POST', '/orders/checkout', { token: grocer.token, body: { service: 'grocery', fulfillment: 'pickup', ...h.MOBILE_MONEY } }));
  // Stock runs out between adding to the cart and paying.
  await addToCart(grocer.token, { product_id: product.id, quantity: 2 });
  await models.Product.updateOne({ _id: product.id }, { $set: { stock: 0 } });
  await step('checkout: grocery product sold out after adding', await h.api('POST', '/orders/checkout', { token: grocer.token, body: { service: 'grocery', fulfillment: 'pickup', ...h.MOBILE_MONEY } }), null);

  // Big events: quote, booking with a deposit, balance.
  const eventBody = (extra = {}) => ({ vendor_id: String(caterer._id), package_id: 'wedding1', guests: 120, fulfillment: 'delivery', delivery_location: h.NEARBY_ADDRESS, event_at: new Date(Date.now() + 10 * DAY_MS).toISOString(), ...h.MOBILE_MONEY, ...extra });
  await step('event quote', await h.api('POST', '/orders/event-quote', { body: eventBody() }), null);
  await step('event quote: too few guests', await h.api('POST', '/orders/event-quote', { body: eventBody({ guests: 10 }) }), null);
  const host = await h.createCustomer('Event host');
  await step('event checkout: too soon', await h.api('POST', '/orders/event-checkout', { token: host.token, body: eventBody({ event_at: new Date(Date.now() + DAY_MS).toISOString() }) }), null);
  const event = await step('event checkout', await h.api('POST', '/orders/event-checkout', { token: host.token, body: eventBody() }));
  await step('pay balance: declined', await h.api('POST', `/orders/${event.id}/pay-balance`, { token: host.token, body: { payment_simulate: 'fail' } }), event.id);
  await step('pay balance', await h.api('POST', `/orders/${event.id}/pay-balance`, { token: host.token, body: {} }), event.id);
  await step('pay balance twice', await h.api('POST', `/orders/${event.id}/pay-balance`, { token: host.token, body: {} }), event.id);
  await step('event pickup checkout', await h.api('POST', '/orders/event-checkout', { token: host.token, body: eventBody({ fulfillment: 'pickup', delivery_location: undefined }) }));

  // Lists and lookups.
  await step('order list', await h.api('GET', '/orders', { token }), null);
  await step('order list page 2', await h.api('GET', '/orders?page=2&limit=2', { token }), null);
  await step('detail: bad id', await h.api('GET', '/orders/nope', { token }), null);
  await step('detail: someone else', await h.api('GET', `/orders/${event.id}`, { token }), null);

  /* ------------------------------ compare ------------------------------ */
  const text = (value) => JSON.stringify(value, null, 2);
  if (process.env.UPDATE_SNAPSHOTS === '1') {
    fs.mkdirSync(path.dirname(SNAPSHOT_FILE), { recursive: true });
    fs.writeFileSync(SNAPSHOT_FILE, `${text(steps)}\n`);
    return;
  }
  assert.ok(fs.existsSync(SNAPSHOT_FILE), 'No snapshot recorded yet: run with UPDATE_SNAPSHOTS=1 first.');
  const expected = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'));
  assert.deepEqual(steps.map((s) => s.name), expected.map((s) => s.name), 'the list of steps changed');
  steps.forEach((actual, i) => assert.equal(text(actual), text(expected[i]), `order flow output changed at step "${actual.name}"`));
});
