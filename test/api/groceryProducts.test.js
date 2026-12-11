// GROCERY PRODUCTS: promotional prices (used everywhere a price is shown or
// charged), cost prices only for those allowed, barcodes unique per shop,
// VAT and cost snapshots on order lines, stock reserved by open orders, and
// batches with expiry dates (received, listed when expiring, written off).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let shop;
let other;
let owner;
let otherOwner;
let phone = 0;
const HOUR = 3600000;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const denied = (res) => {
  assert.equal(res.status, 403, JSON.stringify(res.body));
  assert.equal(res.body.error.code, 'KITCHEN_PERMISSION_DENIED');
};
const tokenFor = (vendor, staffId) => require('../../src/utils/jwt').signToken({ sub: String(vendor._id), role: 'vendor', ...(staffId ? { staff_id: String(staffId) } : {}) });
const product = (body, token = owner) => h.api('POST', '/vendor/store/products', { token, body: { status: 'published', ...body } });

async function employee(permissions) {
  phone += 1;
  const role = ok(await h.api('POST', '/vendor/roles', { token: owner, body: { name: `Products ${phone}`, permissions } }), 201);
  const staff = ok(await h.api('POST', '/vendor/staff', { token: owner, body: { name: `Clerk ${phone}`, phone: `0786${String(phone).padStart(6, '0')}`, role_ids: [role.id] } }), 201);
  return tokenFor(shop, staff.id);
}

before(async () => {
  await h.start();
  models = require('../../src/models');
  ({ vendor: shop } = await h.createKitchen({ name: 'Nyamirambo Grocer', vendor_type: 'grocery_shop' }));
  ({ vendor: other } = await h.createKitchen({ name: 'Kacyiru Grocer', vendor_type: 'grocery_shop' }));
  for (const v of [shop, other]) await models.KitchenModuleState.create({ vendor_id: v._id, enabled: ['store'] });
  owner = tokenFor(shop);
  otherOwner = tokenFor(other);
});
after(h.stop);

test('a promotional price is what customers see, are charged, and what the order remembers', async () => {
  const now = Date.now();
  const juice = ok(await product({ name: 'Passion juice 1 l', price_rwf: 1000, cost_price_rwf: 600, tax_rate_percent: 18, promo_price_rwf: 800, promo_starts_at: new Date(now - HOUR).toISOString(), promo_ends_at: new Date(now + 24 * HOUR).toISOString(), stock: 10 }), 201);
  assert.deepEqual([juice.price_rwf, juice.regular_price_rwf, juice.on_promotion], [800, 1000, true]);
  const later = ok(await product({ name: 'Mango juice 1 l', price_rwf: 1000, promo_price_rwf: 700, promo_starts_at: new Date(now + 24 * HOUR).toISOString(), stock: 10 }), 201);
  assert.deepEqual([later.price_rwf, later.on_promotion], [1000, false], 'not started yet');
  assert.equal((await product({ name: 'Bad promo', price_rwf: 1000, promo_price_rwf: 1000 })).status, 400, 'a promotion must be cheaper');
  assert.equal((await product({ name: 'Bad dates', price_rwf: 1000, promo_price_rwf: 500, promo_starts_at: new Date(now).toISOString(), promo_ends_at: new Date(now - HOUR).toISOString() })).status, 400);
  const soap = ok(await product({ name: 'Soap', variants: [{ name: 'Bar', price_rwf: 500, promo_price_rwf: 400, stock: 5 }, { name: 'Liquid', price_rwf: 2000, stock: 5 }] }), 201);
  assert.deepEqual(soap.price_range, { from: 400, to: 2000 });
  assert.equal(soap.on_promotion, true);

  const front = ok(await h.api('GET', `/vendors/${shop._id}/store`));
  const listed = front.products.find((p) => p.id === juice.id);
  assert.deepEqual([listed.price_rwf, listed.regular_price_rwf], [800, 1000]);
  assert.equal(listed.cost_price_rwf, undefined, 'customers never see the cost');
  assert.equal(ok(await h.api('GET', '/grocery/products?q=passion')).products[0].price_rwf, 800, 'search shows the promotion too');

  const customer = await h.createCustomer('Juice Lover');
  const cart = ok(await h.api('POST', '/cart', { token: customer.token, body: { product_id: juice.id, quantity: 2 } }));
  assert.deepEqual([cart.items[0].price_rwf, cart.items[0].regular_price_rwf, cart.items[0].on_promotion], [800, 1000, true]);
  const order = ok(await h.api('POST', '/orders/checkout', { token: customer.token, body: { service: 'grocery', fulfillment: 'pickup', ...h.MOBILE_MONEY } }));
  assert.equal(order.items[0].subtotal_rwf, 1600);
  const line = (await models.Order.findById(order.id).lean()).items[0];
  assert.deepEqual([line.price_rwf, line.regular_price_rwf, line.cost_price_rwf, line.tax_rate_percent], [800, 1000, 600, 18]);

  // The promotion ends: back to the regular price.
  ok(await h.api('PATCH', `/vendor/store/products/${juice.id}`, { token: owner, body: { promo_ends_at: new Date(now - 1000).toISOString(), promo_starts_at: new Date(now - 2 * HOUR).toISOString() } }));
  assert.equal(ok(await h.api('GET', `/vendors/${shop._id}/store`)).products.find((p) => p.id === juice.id).price_rwf, 1000);
});

test('cost, barcodes, VAT and promotions each need their own permission; costs stay hidden otherwise', async () => {
  const rice = ok(await product({ name: 'Rice 5 kg', price_rwf: 7000, cost_price_rwf: 5200, barcode: '6001234500011', stock: 4 }), 201);
  const clerk = await employee(['products.view', 'products.create', 'products.update', 'stock.view']);
  const seen = ok(await h.api('GET', `/vendor/store/products/${rice.id}`, { token: clerk }));
  assert.equal('cost_price_rwf' in seen, false, 'no cost without products.view_cost_price');
  ok(await h.api('PATCH', `/vendor/store/products/${rice.id}`, { token: clerk, body: { description: 'Long grain' } }));
  denied(await h.api('PATCH', `/vendor/store/products/${rice.id}`, { token: clerk, body: { cost_price_rwf: 5000 } }));
  denied(await h.api('PATCH', `/vendor/store/products/${rice.id}`, { token: clerk, body: { barcode: '6001234500028' } }));
  denied(await h.api('PATCH', `/vendor/store/products/${rice.id}`, { token: clerk, body: { tax_rate_percent: 18 } }));
  denied(await h.api('PATCH', `/vendor/store/products/${rice.id}`, { token: clerk, body: { promo_price_rwf: 6500 } }));
  denied(await product({ name: 'Beans', price_rwf: 1500, cost_price_rwf: 1100 }, clerk));
  ok(await product({ name: 'Beans', price_rwf: 1500 }, clerk), 201);
  // Sending the same values back (a form that sends everything) is not a change.
  ok(await h.api('PATCH', `/vendor/store/products/${rice.id}`, { token: clerk, body: { barcode: '6001234500011', tax_rate_percent: 0 } }));

  const buyer = await employee(['products.view', 'products.view_cost_price', 'products.manage_cost_price']);
  assert.equal(ok(await h.api('GET', `/vendor/store/products/${rice.id}`, { token: buyer })).cost_price_rwf, 5200);
  assert.equal(ok(await h.api('PATCH', `/vendor/store/products/${rice.id}`, { token: buyer, body: { cost_price_rwf: 5000 } })).cost_price_rwf, 5000);
});

test('a barcode belongs to one product per shop and finds it', async () => {
  const milk = ok(await product({ name: 'Milk 500 ml', price_rwf: 600, barcode: '6009876500017', stock: 10 }), 201);
  assert.equal((await product({ name: 'Other milk', price_rwf: 600, barcode: '6009876500017' })).body.error.code, 'BARCODE_TAKEN');
  assert.equal((await product({ name: 'Soap again', variants: [{ name: 'A', price_rwf: 1, barcode: '6009876500017' }] })).body.error.code, 'BARCODE_TAKEN', 'not on an option either');
  ok(await product({ name: 'Milk 500 ml', price_rwf: 650, barcode: '6009876500017' }, otherOwner), 201);
  const found = ok(await h.api('GET', '/vendor/store/products?barcode=6009876500017', { token: owner }));
  assert.deepEqual(found.products.map((p) => p.id), [milk.id], 'only this shop’s product');
});

test('stock held by open orders shows as reserved until the order is done or cancelled', async () => {
  const flour = ok(await product({ name: 'Flour 2 kg', price_rwf: 2400, stock: 10 }), 201);
  const customer = await h.createCustomer('Baker at home');
  ok(await h.api('POST', '/cart', { token: customer.token, body: { product_id: flour.id, quantity: 3 } }));
  const order = ok(await h.api('POST', '/orders/checkout', { token: customer.token, body: { service: 'grocery', fulfillment: 'pickup', ...h.MOBILE_MONEY } }));
  let p = ok(await h.api('GET', `/vendor/store/products/${flour.id}`, { token: owner }));
  assert.deepEqual([p.stock, p.reserved, p.on_hand], [7, 3, 10], 'available 7, 3 set aside for the order, 10 on the shelf');
  ok(await h.api('PATCH', `/vendor/orders/${order.id}/status`, { token: owner, body: { status: 'cancelled', reason: 'Shop closing' } }));
  await new Promise((r) => setTimeout(r, 300));
  p = ok(await h.api('GET', `/vendor/store/products/${flour.id}`, { token: owner }));
  assert.deepEqual([p.stock, p.reserved, p.on_hand], [10, 0, 10]);
});

test('batches with expiry dates: received, listed when expiring, written off', async () => {
  const yogurt = ok(await product({ name: 'Yogurt 500 ml', price_rwf: 900, stock: 0 }), 201);
  const soon = new Date(Date.now() + 5 * 24 * HOUR).toISOString();
  const far = new Date(Date.now() + 60 * 24 * HOUR).toISOString();
  ok(await h.api('POST', `/vendor/store/products/${yogurt.id}/stock`, { token: owner, body: { delta: 12, reason: 'received', batch_number: 'L2412-A', expiry_date: soon } }));
  ok(await h.api('POST', `/vendor/store/products/${yogurt.id}/stock`, { token: owner, body: { delta: 20, reason: 'received', batch_number: 'L2501-B', expiry_date: far } }));
  const p = ok(await h.api('GET', `/vendor/store/products/${yogurt.id}`, { token: owner }));
  assert.deepEqual(p.batches.map((b) => [b.batch_number, b.quantity]), [['L2412-A', 12], ['L2501-B', 20]], 'soonest first');
  assert.equal(p.next_expiry, p.batches[0].expiry_date);
  assert.equal(p.batches[0].days_to_expiry, 4);

  let list = ok(await h.api('GET', '/vendor/store/expiring?days=7', { token: owner }));
  assert.deepEqual(list.batches.map((b) => b.batch_number), ['L2412-A']);
  assert.equal(list.batches[0].not_written_off, 12);
  assert.equal(ok(await h.api('GET', '/vendor/store/products?expiring=7', { token: owner })).products.length, 1);

  const batchId = p.batches[0].id;
  assert.equal((await h.api('POST', `/vendor/store/products/${yogurt.id}/stock`, { token: owner, body: { delta: -13, reason: 'damaged', batch_id: batchId } })).status, 400, 'more than the batch');
  assert.equal((await h.api('POST', `/vendor/store/products/${yogurt.id}/stock`, { token: owner, body: { delta: 2, reason: 'received', batch_id: batchId } })).status, 400, 'batches are named on write-offs');
  ok(await h.api('POST', `/vendor/store/products/${yogurt.id}/stock`, { token: owner, body: { delta: -12, reason: 'damaged', batch_id: batchId, note: 'Expired' } }));
  list = ok(await h.api('GET', '/vendor/store/expiring?days=7', { token: owner }));
  assert.equal(list.batches.length, 0, 'all of it thrown away');
  assert.equal(ok(await h.api('GET', `/vendor/store/products/${yogurt.id}`, { token: owner })).stock, 20);

  // A purchase order received with a batch and expiry date.
  const po = ok(await h.api('POST', '/vendor/purchase-orders', { token: owner, body: { lines: [{ product_id: yogurt.id, quantity: 6, unit_cost_rwf: 600 }] } }), 201);
  ok(await h.api('POST', `/vendor/purchase-orders/${po.id}/receive`, { token: owner, body: { lines: [{ line_id: po.lines[0].id, quantity: 6, batch_number: 'PO-B', expiry_date: soon }] } }));
  list = ok(await h.api('GET', '/vendor/store/expiring?days=7', { token: owner }));
  assert.deepEqual(list.batches.map((b) => [b.batch_number, b.received]), [['PO-B', 6]]);
});
