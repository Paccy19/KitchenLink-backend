// SELLING AT THE TILL: a shop sells products in person with the systems that
// exist: stock taken like checkout (promotions included), an ordinary order
// (source 'counter', handed over), a counter bill paid with the till's payments
// (so closing the till counts the cash), one sale per idempotency key, and
// returns of till sales refunded at the till (the till counts that too).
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
const stock = async (id) => (await models.Product.findById(id).lean()).stock;
async function employee(permissions) {
  phone += 1;
  const role = ok(await h.api('POST', '/vendor/roles', { token: owner, body: { name: `Till ${phone}`, permissions } }), 201);
  const staff = ok(await h.api('POST', '/vendor/staff', { token: owner, body: { name: `Cashier ${phone}`, phone: `0784${String(phone).padStart(6, '0')}`, role_ids: [role.id] } }), 201);
  return tokenFor(shop, staff.id);
}

before(async () => {
  await h.start();
  models = require('../../src/models');
  ({ vendor: shop } = await h.createKitchen({ name: 'Gikondo Mini Market', vendor_type: 'grocery_shop' }));
  await models.KitchenModuleState.create({ vendor_id: shop._id, enabled: ['store'] });
  owner = tokenFor(shop);
});
after(h.stop);

test('a till sale: scanned, priced like checkout, paid in two ways, counted by the till, sold once', async () => {
  const soda = ok(await h.api('POST', '/vendor/store/products', { token: owner, body: { name: 'Soda 50 cl', price_rwf: 1000, promo_price_rwf: 800, barcode: '6001000000011', stock: 24, status: 'published' } }), 201);
  const bread = ok(await h.api('POST', '/vendor/store/products', { token: owner, body: { name: 'Bread', price_rwf: 1500, stock: 10, status: 'published' } }), 201);
  const key = `sale-${Date.now()}`;
  const sale = (body, token = owner) => h.api('POST', '/vendor/store/till/sales', { token, body: { idempotency_key: key, ...body } });
  const lines = [{ product_id: soda.id, quantity: 2 }, { product_id: bread.id, quantity: 1 }];

  assert.equal((await sale({ lines, payments: [{ method: 'cash', amount_rwf: 3100 }] })).body.error.code, 'TILL_CLOSED', 'no till open');
  const session = ok(await h.api('POST', '/vendor/cashier/sessions', { token: owner, body: { opening_float_rwf: 10000 } }), 201);

  const found = ok(await h.api('GET', '/vendor/store/till/lookup?code=6001000000011', { token: owner }));
  assert.deepEqual([found.name, found.price_rwf, found.on_promotion], ['Soda 50 cl', 800, true]);
  assert.equal((await h.api('GET', '/vendor/store/till/lookup?code=000', { token: owner })).status, 404);

  // Payments must add up to what the server prices (2 × 800 + 1,500 = 3,100); nothing is taken otherwise.
  assert.equal((await sale({ lines, payments: [{ method: 'cash', amount_rwf: 3500 }] })).status, 400);
  assert.equal(await stock(soda.id), 24);

  const done = ok(await sale({ lines, payments: [{ method: 'cash', amount_rwf: 2000 }, { method: 'mobile_money', amount_rwf: 1100, reference: 'MP123' }], cash_tendered_rwf: 5000 }), 201);
  assert.equal(done.total_rwf, 3100);
  assert.equal(done.change_rwf, 3000, '5,000 handed over for 2,000 in cash');
  assert.equal(done.payment_status, 'paid');
  assert.equal(done.invoice_status, 'paid');
  assert.deepEqual(done.lines.map((l) => [l.name, l.subtotal_rwf, l.regular_price_rwf]), [['Soda 50 cl', 1600, 1000], ['Bread', 1500, null]]);
  assert.deepEqual([await stock(soda.id), await stock(bread.id)], [22, 9]);
  const order = await models.Order.findById(done.order_id).lean();
  assert.deepEqual([order.source, order.status, order.payment_method, order.settlement_status], ['counter', 'delivered', 'in_person', 'unpaid'], 'no money passes through KitchenLink');

  // The same sale sent again (a double tap) is the same sale.
  const again = ok(await sale({ lines, payments: [{ method: 'cash', amount_rwf: 3100 }] }), 201);
  assert.equal(again.order_id, done.order_id);
  assert.equal(await stock(soda.id), 22);

  // Someone who may take cash only can't take mobile money (refused before stock moves).
  const cashOnly = await employee(['products.view', 'invoices.cash', 'invoices.view']);
  ok(await h.api('POST', '/vendor/cashier/sessions', { token: cashOnly, body: { opening_float_rwf: 0 } }), 201);
  const refused = await sale({ idempotency_key: `${key}-b`, lines: [{ product_id: bread.id, quantity: 1 }], payments: [{ method: 'mobile_money', amount_rwf: 1500 }] }, cashOnly);
  assert.equal(refused.status, 403);
  assert.equal(await stock(bread.id), 9);

  // A till sale can come back: refunded at the till, and the till counts it.
  const rt = ok(await h.api('POST', '/vendor/store/returns', { token: cashOnly === owner ? owner : await employee(['returns.view', 'returns.create', 'orders.view']), body: { order_id: done.order_id, reason: 'Wrong bread', lines: [{ item_id: order.items.find((i) => i.name === 'Bread')._id, quantity: 1, condition: 'resellable' }] } }), 201);
  assert.equal(rt.refund_via, 'till');
  ok(await h.api('POST', `/vendor/store/returns/${rt.id}/approve`, { token: owner }));
  assert.equal(await stock(bread.id), 10);

  const closed = ok(await h.api('POST', `/vendor/cashier/sessions/${session.id}/close`, { token: owner, body: { counted_cash_rwf: 10500 } }));
  assert.equal(closed.expected_cash_rwf, 10000 + 2000 - 1500, 'float + cash taken - cash given back');
  assert.equal(closed.difference_rwf, 0);
  assert.equal(closed.totals_by_method.mobile_money, 1100);
  const ledger = require('../../src/services/platformLedgerService');
  assert.equal((await ledger.snapshot()).unreconciled_rwf, 0, 'the platform books are untouched');
});
