// GROCERY PICKING: "ask me first" replacements the customer answers (yes or
// no), products weighed while picking (the customer pays for what was
// weighed, never more), and stock that goes back on the shelf exactly once.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let shop;
let owner;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const product = (body) => h.api('POST', '/vendor/store/products', { token: owner, body: { status: 'published', ...body } });
const stock = async (p) => (await models.Product.findById(p.id).lean()).stock;
const refunds = async (orderId) => (await models.Refund.find({ order_id: orderId, kind: 'item_unavailable' }).lean()).reduce((s, r) => s + r.amount_rwf, 0);

/** A paid pickup order of these { product, quantity, substitution } lines. */
async function order(lines, name = 'Picky Customer') {
  const customer = await h.createCustomer(name);
  for (const l of lines) ok(await h.api('POST', '/cart', { token: customer.token, body: { product_id: l.product.id, quantity: l.quantity, ...(l.substitution ? { substitution: l.substitution } : {}) } }));
  const placed = ok(await h.api('POST', '/orders/checkout', { token: customer.token, body: { service: 'grocery', fulfillment: 'pickup', ...h.MOBILE_MONEY } }));
  assert.equal(placed.payment_status, 'paid');
  const line = (p) => placed.items.find((i) => i.name === p.name);
  return { ...placed, token: customer.token, line };
}

before(async () => {
  await h.start();
  models = require('../../src/models');
  const { signToken } = require('../../src/utils/jwt');
  ({ vendor: shop } = await h.createKitchen({ name: 'Gisozi Market', vendor_type: 'supermarket' }));
  await models.KitchenModuleState.create({ vendor_id: shop._id, enabled: ['store'] });
  owner = signToken({ sub: String(shop._id), role: 'vendor' });
});
after(h.stop);

test('"ask me first": the shop offers, the order waits, the customer says yes', async () => {
  const yogurt = ok(await product({ name: 'Strawberry yogurt', price_rwf: 1200, stock: 5 }), 201);
  const vanilla = ok(await product({ name: 'Vanilla yogurt', price_rwf: 1000, stock: 5 }), 201);
  const bread = ok(await product({ name: 'Bread', price_rwf: 1500, stock: 5 }), 201);
  const o = await order([{ product: yogurt, quantity: 2, substitution: 'ask' }, { product: bread, quantity: 1 }]);
  assert.equal(o.line(yogurt).substitution, 'ask');
  const item = o.line(yogurt);

  const offered = ok(await h.api('POST', `/vendor/store/orders/${o.id}/items/${item.id}/unavailable`, { token: owner, body: { substitute_product_id: vanilla.id } }));
  assert.equal(offered.proposed, true);
  assert.equal(offered.refund_rwf, 0, 'nothing changes until the customer answers');
  assert.equal(await stock(vanilla), 3, 'the offered yogurt is set aside');
  assert.equal(await stock(yogurt), 3, 'the ordered one is still taken');
  const view = ok(await h.api('GET', `/orders/${o.id}`, { token: o.token }));
  const asked = view.items.find((i) => i.id === item.id);
  assert.equal(asked.proposed_substitute.name, 'Vanilla yogurt');
  assert.equal(asked.proposed_substitute.subtotal_rwf, 2000);
  const note = await models.Notification.findOne({ order_id: o.id, title: 'Can we replace an item?' }).lean();
  assert.ok(note, 'the customer is asked');

  // Packing waits for the answer; a second offer is refused.
  ok(await h.api('PATCH', `/vendor/store/orders/${o.id}/status`, { token: owner, body: { status: 'accepted' } }));
  assert.equal((await h.api('PATCH', `/vendor/store/orders/${o.id}/status`, { token: owner, body: { status: 'ready' } })).body.error.code, 'WAITING_FOR_CUSTOMER');
  assert.equal((await h.api('POST', `/vendor/store/orders/${o.id}/items/${item.id}/unavailable`, { token: owner, body: { substitute_product_id: bread.id } })).body.error.code, 'SUBSTITUTE_PENDING');
  // Someone else's customer can't answer.
  const stranger = await h.createCustomer('Stranger');
  assert.equal((await h.api('POST', `/orders/${o.id}/items/${item.id}/substitution`, { token: stranger.token, body: { accept: true } })).status, 404);

  const yes = ok(await h.api('POST', `/orders/${o.id}/items/${item.id}/substitution`, { token: o.token, body: { accept: true } }));
  assert.equal(yes.refund_rwf, 400, 'cheaper: the difference comes back');
  const saved = await models.Order.findById(o.id).lean();
  const replaced = saved.items.find((i) => String(i._id) === item.id);
  assert.deepEqual([replaced.name, replaced.substituted_for, replaced.subtotal_rwf, replaced.proposed_substitute], ['Vanilla yogurt', 'Strawberry yogurt', 2000, null]);
  assert.equal(saved.total_rwf, o.total_rwf - 400);
  assert.equal(await refunds(o.id), 400);
  assert.deepEqual([await stock(yogurt), await stock(vanilla)], [5, 3], 'strawberry back on the shelf, vanilla sold');
  assert.equal((await h.api('POST', `/orders/${o.id}/items/${item.id}/substitution`, { token: o.token, body: { accept: true } })).body.error.code, 'NO_SUBSTITUTE_PENDING', 'answered once');
  ok(await h.api('PATCH', `/vendor/store/orders/${o.id}/status`, { token: owner, body: { status: 'ready' } }));
});

test('"ask me first": the customer says no; "none" is never replaced', async () => {
  const juice = ok(await product({ name: 'Mango juice', price_rwf: 2500, stock: 4 }), 201);
  const other = ok(await product({ name: 'Orange juice', price_rwf: 2600, stock: 4 }), 201);
  const water = ok(await product({ name: 'Water', price_rwf: 500, stock: 9 }), 201);
  const o = await order([{ product: juice, quantity: 1, substitution: 'ask' }, { product: water, quantity: 2, substitution: 'none' }]);
  assert.equal((await h.api('POST', `/vendor/store/orders/${o.id}/items/${o.line(water).id}/unavailable`, { token: owner, body: { substitute_product_id: juice.id } })).body.error.code, 'SUBSTITUTION_NOT_ALLOWED');

  ok(await h.api('POST', `/vendor/store/orders/${o.id}/items/${o.line(juice).id}/unavailable`, { token: owner, body: { substitute_product_id: other.id } }));
  assert.equal(await stock(other), 3);
  const no = ok(await h.api('POST', `/orders/${o.id}/items/${o.line(juice).id}/substitution`, { token: o.token, body: { accept: false } }));
  assert.equal(no.refund_rwf, 2500, 'taken off and refunded');
  assert.deepEqual([await stock(juice), await stock(other)], [4, 4], 'both back on the shelf');
  const line = (await models.Order.findById(o.id).lean()).items.find((i) => i.name === 'Mango juice');
  assert.equal(line.service_status, 'cancelled');
  assert.equal(line.stock_reserved, false);
});

test('stock goes back exactly once: an item taken off, an offer pending, then the order is cancelled', async () => {
  const tea = ok(await product({ name: 'Tea', price_rwf: 900, stock: 10 }), 201);
  const coffee = ok(await product({ name: 'Coffee', price_rwf: 4000, stock: 10 }), 201);
  const cocoa = ok(await product({ name: 'Cocoa', price_rwf: 3500, stock: 10 }), 201);
  const sugar = ok(await product({ name: 'Sugar', price_rwf: 1300, stock: 10 }), 201);
  const o = await order([{ product: tea, quantity: 3 }, { product: coffee, quantity: 2, substitution: 'ask' }, { product: sugar, quantity: 1 }]);
  ok(await h.api('POST', `/vendor/store/orders/${o.id}/items/${o.line(tea).id}/unavailable`, { token: owner, body: {} }));
  assert.equal(await stock(tea), 10, 'taken off: back on the shelf');
  ok(await h.api('POST', `/vendor/store/orders/${o.id}/items/${o.line(coffee).id}/unavailable`, { token: owner, body: { substitute_product_id: cocoa.id } }));
  assert.deepEqual([await stock(coffee), await stock(cocoa)], [8, 8]);

  ok(await h.api('PATCH', `/vendor/orders/${o.id}/status`, { token: owner, body: { status: 'cancelled', reason: 'Closing early' } }));
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual([await stock(tea), await stock(coffee), await stock(cocoa), await stock(sugar)], [10, 10, 10, 10], 'everything back, nothing twice');
});

test('weighed while picking: pays for what was weighed, never more; unused steps go back on the shelf', async () => {
  const beef = ok(await product({ name: 'Beef', unit: 'kg', unit_amount: 0.5, unit_price_rwf: 8000, stock: 20 }), 201);
  const eggs = ok(await product({ name: 'Eggs', unit: 'tray', price_rwf: 5500, stock: 5 }), 201);
  const o = await order([{ product: beef, quantity: 3 }, { product: eggs, quantity: 1 }]); // 1.5 kg of beef: 12,000
  assert.equal(o.line(beef).subtotal_rwf, 12000);
  const weigh = (item, amount) => h.api('POST', `/vendor/store/orders/${o.id}/items/${item.id}/weight`, { token: owner, body: { actual_amount: amount } });

  assert.equal((await weigh(o.line(eggs), 1)).status, 400, 'trays are not weighed');
  assert.equal((await weigh(o.line(beef), 0)).status, 400);
  assert.equal((await weigh(o.line(beef), 4)).status, 400, 'far more than ordered: a typo');

  const weighed = ok(await weigh(o.line(beef), 0.93));
  assert.equal(weighed.actual_label, '0.93 kg');
  assert.equal(weighed.refund_rwf, 12000 - 7440, '0.93 kg at 8,000 per kg');
  assert.equal(await stock(beef), 18, 'one whole half-kilo step went back (1.5 - 0.93 = 0.57 kg)');
  const view = ok(await h.api('GET', `/orders/${o.id}`, { token: o.token }));
  const line = view.items.find((i) => i.name === 'Beef');
  assert.deepEqual([line.weighed, line.actual_label, line.subtotal_rwf], [true, '0.93 kg', 7440]);
  assert.equal(view.total_rwf, o.total_rwf - 4560);
  assert.equal((await weigh(o.line(beef), 1)).body.error.code, 'ALREADY_WEIGHED');

  // Cancelled afterwards: only what the order still holds goes back (2 steps, not 3).
  ok(await h.api('PATCH', `/vendor/orders/${o.id}/status`, { token: owner, body: { status: 'cancelled', reason: 'Customer did not come' } }));
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(await stock(beef), 20, 'back to where it started, not 21');
});

test('weighed heavier than ordered: the price stays what the customer agreed to', async () => {
  const apples = ok(await product({ name: 'Apples', unit: 'kg', unit_amount: 1, price_rwf: 3000, stock: 10 }), 201);
  const o = await order([{ product: apples, quantity: 2 }], 'Apple Buyer');
  const heavy = ok(await h.api('POST', `/vendor/store/orders/${o.id}/items/${o.line(apples).id}/weight`, { token: owner, body: { actual_amount: 2.2 } }));
  assert.equal(heavy.refund_rwf, 0);
  assert.equal((await models.Order.findById(o.id).lean()).total_rwf, o.total_rwf);
  const ledger = require('../../src/services/platformLedgerService');
  assert.equal((await ledger.snapshot()).unreconciled_rwf, 0, 'the books still balance');
});
