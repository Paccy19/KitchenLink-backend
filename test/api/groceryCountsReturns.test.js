// STOCKTAKES and RETURNS for grocery shops.
// Stocktakes: a snapshot (sellable stock + what open orders hold), counts,
// submit, and someone else approves; the difference is applied to the stock
// as it is then (sales during the count are not lost); one open at a time.
// Returns: from a finished order, at most what was bought, approved by
// someone else; resellable stock goes back; app-paid orders are refunded
// out of the shop's balance with the commission returned, and the books balance.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let shop;
let owner;
let phone = 0;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const tokenFor = (vendor, staffId) => require('../../src/utils/jwt').signToken({ sub: String(vendor._id), role: 'vendor', ...(staffId ? { staff_id: String(staffId) } : {}) });
const product = (body) => h.api('POST', '/vendor/store/products', { token: owner, body: { status: 'published', ...body } });
const stock = async (id, variantName) => {
  const p = await models.Product.findById(id).lean();
  return variantName ? p.variants.find((v) => v.name === variantName).stock : p.stock;
};
async function employee(permissions) {
  phone += 1;
  const role = ok(await h.api('POST', '/vendor/roles', { token: owner, body: { name: `Counter ${phone}`, permissions } }), 201);
  const staff = ok(await h.api('POST', '/vendor/staff', { token: owner, body: { name: `Staff ${phone}`, phone: `0785${String(phone).padStart(6, '0')}`, role_ids: [role.id] } }), 201);
  return tokenFor(shop, staff.id);
}
async function buy(lines, name = 'Shopper') {
  const c = await h.createCustomer(`${name} ${++phone}`);
  for (const l of lines) ok(await h.api('POST', '/cart', { token: c.token, body: { product_id: l.product.id, quantity: l.quantity, ...(l.variant_id ? { variant_id: l.variant_id } : {}) } }));
  const order = ok(await h.api('POST', '/orders/checkout', { token: c.token, body: { service: 'grocery', fulfillment: 'pickup', ...h.MOBILE_MONEY } }));
  return { ...order, token: c.token };
}
async function finish(order) {
  ok(await h.api('PATCH', `/vendor/store/orders/${order.id}/status`, { token: owner, body: { status: 'ready' } }));
  const code = (await models.Order.findById(order.id).select('+pickup_code').lean()).pickup_code;
  ok(await h.api('POST', `/vendor/orders/${order.id}/collect`, { token: owner, body: { pickup_code: code } }));
  assert.equal((await models.Order.findById(order.id).lean()).status, 'delivered');
}

before(async () => {
  await h.start();
  models = require('../../src/models');
  ({ vendor: shop } = await h.createKitchen({ name: 'Kicukiro Supermarket', vendor_type: 'supermarket' }));
  await models.KitchenModuleState.create({ vendor_id: shop._id, enabled: ['store'] });
  owner = tokenFor(shop);
});
after(h.stop);

test('a stocktake: counted, submitted, approved by someone else; differences applied once', async () => {
  const sugar = ok(await product({ name: 'Sugar 1 kg', price_rwf: 1400, cost_price_rwf: 1100, stock: 10 }), 201);
  const oil = ok(await product({ name: 'Cooking oil', variants: [{ name: '1 l', price_rwf: 2500, stock: 6 }, { name: '3 l', price_rwf: 7000, stock: 4 }] }), 201);
  const held = await buy([{ product: sugar, quantity: 2 }]); // 8 sellable + 2 in an open order

  const counter = await employee(['products.view', 'stock.view', 'stock.count']);
  const approver = await employee(['products.view', 'stock.view', 'stock.count', 'stock.approve_counts', 'products.view_cost_price']);
  const st = ok(await h.api('POST', '/vendor/store/stocktakes', { token: counter, body: { note: 'Month end' } }), 201);
  assert.match(st.number, /^ST-\d{4}$/);
  const line = (name) => st.lines.find((l) => l.name === name);
  assert.equal(line('Sugar 1 kg').expected, 10, 'sellable 8 + 2 held by an open order');
  assert.equal(line('Cooking oil (3 l)').expected, 4);
  assert.equal((await h.api('POST', '/vendor/store/stocktakes', { token: counter, body: {} })).body.error.code, 'STOCKTAKE_OPEN', 'one at a time');
  assert.equal('difference_value_rwf' in st.summary, false, 'no cost values without products.view_cost_price');

  ok(await h.api('PATCH', `/vendor/store/stocktakes/${st.id}/counts`, { token: counter, body: { counts: [{ line_id: line('Sugar 1 kg').id, counted: 7 }, { line_id: line('Cooking oil (3 l)').id, counted: 7 }] } }));
  assert.equal(await stock(sugar.id), 8, 'counting changes nothing yet');
  assert.equal((await h.api('PATCH', `/vendor/store/stocktakes/${st.id}/counts`, { token: counter, body: { counts: [{ line_id: line('Sugar 1 kg').id, counted: 1.5 }] } })).status, 400);
  ok(await h.api('POST', `/vendor/store/stocktakes/${st.id}/submit`, { token: counter }));
  assert.equal((await h.api('POST', `/vendor/store/stocktakes/${st.id}/approve`, { token: counter })).status, 403, 'counters do not approve');

  // Sent back once, recounted, submitted again by the approver: they can't approve their own.
  ok(await h.api('POST', `/vendor/store/stocktakes/${st.id}/send-back`, { token: approver, body: { note: 'Check the 3 l shelf again' } }));
  ok(await h.api('PATCH', `/vendor/store/stocktakes/${st.id}/counts`, { token: approver, body: { counts: [{ line_id: line('Cooking oil (3 l)').id, counted: 6 }] } }));
  ok(await h.api('POST', `/vendor/store/stocktakes/${st.id}/submit`, { token: approver }));
  assert.equal((await h.api('POST', `/vendor/store/stocktakes/${st.id}/approve`, { token: approver })).body.error.code, 'STOCKTAKE_SELF_APPROVAL');
  const view = ok(await h.api('GET', `/vendor/store/stocktakes/${st.id}`, { token: approver }));
  assert.equal(view.summary.difference_value_rwf, -3 * 1100, 'the sugar difference at cost (the oil has no cost price)');

  // A sale during the count: the customer's 2 sugar leave with the order before approval.
  await finish(held);
  const approved = ok(await h.api('POST', `/vendor/store/stocktakes/${st.id}/approve`, { token: owner }));
  assert.equal(approved.status, 'approved');
  assert.equal(await stock(sugar.id), 5, '8 sellable - 3 missing');
  assert.equal(await stock(oil.id, '3 l'), 6, '4 + 2 found');
  assert.equal(await stock(oil.id, '1 l'), 6, 'not counted: unchanged');
  const moves = await models.StockMovement.find({ stocktake_id: st.id }).lean();
  assert.deepEqual(moves.map((m) => m.delta).sort(), [-3, 2]);
  assert.equal((await h.api('POST', `/vendor/store/stocktakes/${st.id}/approve`, { token: owner })).status, 409, 'applied once');
  ok(await h.api('POST', '/vendor/store/stocktakes', { token: counter, body: {} }), 201);
});

test('returns: at most what was bought; someone else approves; stock and money come back; books balance', async () => {
  await models.Stocktake.updateMany({ vendor_id: shop._id, is_open: true }, { $set: { status: 'cancelled', is_open: false } });
  const milk = ok(await product({ name: 'Milk 1 l', price_rwf: 1000, stock: 20 }), 201);
  const eggs = ok(await product({ name: 'Eggs tray', price_rwf: 5000, stock: 10 }), 201);
  const order = await buy([{ product: milk, quantity: 4 }, { product: eggs, quantity: 1 }], 'Returner');
  const item = (name) => order.items.find((i) => i.name === name);
  assert.equal((await h.api('POST', '/vendor/store/returns', { token: owner, body: { order_id: order.id, reason: 'Sour', lines: [{ item_id: item('Milk 1 l').id, quantity: 1, condition: 'damaged' }] } })).body.error.code, 'ORDER_NOT_FINISHED');
  await finish(order);
  const balanceBefore = (await models.Vendor.findById(shop._id).lean()).available_balance;
  const commissionPercent = (await models.Order.findById(order.id).lean()).commission_percent || 0;
  assert.ok(commissionPercent > 0, 'the commission path is exercised');

  const clerk = await employee(['orders.view', 'products.view', 'returns.view', 'returns.create']);
  const returnable = ok(await h.api('GET', `/vendor/store/orders/${order.id}/returnable`, { token: clerk }));
  assert.equal(returnable.refund_via, 'app');
  assert.equal(returnable.lines.find((l) => l.name === 'Milk 1 l').returnable, 4);
  const bad = (lines) => h.api('POST', '/vendor/store/returns', { token: clerk, body: { order_id: order.id, reason: 'x', lines } });
  assert.equal((await bad([{ item_id: item('Milk 1 l').id, quantity: 5, condition: 'damaged' }])).status, 400, 'more than bought');
  assert.equal((await bad([{ item_id: item('Milk 1 l').id, quantity: 1, condition: 'damaged', refund_rwf: 1001 }])).status, 400, 'more than it cost');
  assert.equal((await bad([{ item_id: item('Milk 1 l').id, quantity: 1, condition: 'new' }])).status, 400);

  const rt = ok(await h.api('POST', '/vendor/store/returns', { token: clerk, body: { order_id: order.id, reason: 'Two sour, eggs unopened', lines: [{ item_id: item('Milk 1 l').id, quantity: 2, condition: 'damaged' }, { item_id: item('Eggs tray').id, quantity: 1, condition: 'resellable' }] } }), 201);
  assert.deepEqual([rt.status, rt.refund_rwf, rt.refund_via], ['pending', 7000, 'app']);
  assert.equal(ok(await h.api('GET', `/vendor/store/orders/${order.id}/returnable`, { token: clerk })).lines.find((l) => l.name === 'Milk 1 l').returnable, 2, 'a pending return holds its quantity');
  assert.equal((await h.api('POST', `/vendor/store/returns/${rt.id}/approve`, { token: clerk })).status, 403, 'the clerk records, does not approve');
  assert.equal(await stock(eggs.id), 9, 'nothing moves before approval');

  const approved = ok(await h.api('POST', `/vendor/store/returns/${rt.id}/approve`, { token: owner }));
  assert.equal(approved.status, 'approved');
  assert.equal(await stock(eggs.id), 10, 'the unopened tray is back on the shelf');
  assert.equal(await stock(milk.id), 16, 'sour milk is not');
  const commission = Math.round((7000 * commissionPercent) / 100);
  assert.equal((await models.Vendor.findById(shop._id).lean()).available_balance, balanceBefore - (7000 - commission), 'the shop gives back its share');
  const refund = await models.Refund.findOne({ order_id: order.id, kind: 'return' }).lean();
  assert.equal(refund.amount_rwf, 7000);
  const saved = await models.Order.findById(order.id).lean();
  assert.equal(saved.items.find((i) => i.name === 'Milk 1 l').returned_quantity, 2);
  assert.equal((await h.api('POST', `/vendor/store/returns/${rt.id}/approve`, { token: owner })).status, 409, 'approved once');
  const ledger = require('../../src/services/platformLedgerService');
  assert.equal((await ledger.snapshot()).unreconciled_rwf, 0, 'the books balance');

  // A second return on the same order while the refund waits: it adds to it; a refused one moves nothing.
  const second = ok(await h.api('POST', '/vendor/store/returns', { token: clerk, body: { order_id: order.id, reason: 'One more sour', lines: [{ item_id: item('Milk 1 l').id, quantity: 1, condition: 'damaged', refund_rwf: 500 }] } }), 201);
  ok(await h.api('POST', `/vendor/store/returns/${second.id}/approve`, { token: owner }));
  assert.equal((await models.Refund.findOne({ order_id: order.id, kind: 'return' }).lean()).amount_rwf, 7500);
  const third = ok(await h.api('POST', '/vendor/store/returns', { token: clerk, body: { order_id: order.id, reason: 'Last one', lines: [{ item_id: item('Milk 1 l').id, quantity: 1, condition: 'damaged' }] } }), 201);
  assert.equal((await h.api('POST', `/vendor/store/returns/${third.id}/reject`, { token: owner, body: {} })).status, 400, 'a reason is needed');
  assert.equal(ok(await h.api('POST', `/vendor/store/returns/${third.id}/reject`, { token: owner, body: { reason: 'Opened a week ago' } })).status, 'rejected');
  assert.equal((await models.Refund.findOne({ order_id: order.id, kind: 'return' }).lean()).amount_rwf, 7500);
  assert.equal((await ledger.snapshot()).unreconciled_rwf, 0);

  // Once the refund was sent, a further return on this order goes to KitchenLink.
  await models.Refund.updateOne({ order_id: order.id, kind: 'return' }, { $set: { status: 'completed' } });
  assert.equal((await h.api('POST', '/vendor/store/returns', { token: clerk, body: { order_id: order.id, reason: 'Late', lines: [{ item_id: item('Milk 1 l').id, quantity: 1, condition: 'damaged' }] } })).body.error.code, 'RETURN_REFUND_SENT');
  const list = ok(await h.api('GET', '/vendor/store/returns', { token: clerk }));
  assert.deepEqual(list.returns.map((r) => r.status).sort(), ['approved', 'approved', 'rejected']);
});
