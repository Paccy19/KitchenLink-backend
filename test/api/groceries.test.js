// GROCERIES (stage 4): products sold by weight in steps, substitution
// choices, a shop replacing or removing an item that ran out (never charging
// more, refunding the difference), stock history, grocery search, reviews
// and admin product moderation.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let signToken;
let shop;
let owner;
let adminToken;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const product = (body) => h.api('POST', '/vendor/store/products', { token: owner, body: { status: 'published', ...body } });

before(async () => {
  await h.start();
  models = require('../../src/models');
  ({ signToken } = require('../../src/utils/jwt'));
  ({ vendor: shop } = await h.createKitchen({ name: 'Kimironko Fresh', vendor_type: 'fresh_produce' }));
  await models.KitchenModuleState.create({ vendor_id: shop._id, enabled: ['store'] });
  owner = signToken({ sub: String(shop._id), role: 'vendor' });
  const { hashPassword } = require('../../src/utils/password');
  const email = `grocery-admin-${process.pid}@kitchenlink.test`;
  await models.Admin.create({ name: 'Grocery Admin', email, password_hash: await hashPassword('Admin-Password-2026!'), role: 'super_admin', status: 'active', is_active: true, two_factor_enabled: false, uses_default_password: false });
  adminToken = ok(await h.api('POST', '/admin/auth/login', { body: { email, password: 'Admin-Password-2026!' } })).token;
});
after(h.stop);

test('a product sold by the half kilo: price per kg, stock in steps, labels', async () => {
  const tomatoes = ok(await product({ name: 'Tomatoes', unit: 'kg', unit_amount: 0.5, unit_price_rwf: 1200, stock: 20 }), 201);
  assert.equal(tomatoes.price_rwf, 600, 'one step (0.5 kg) costs half the kilo price');
  assert.equal(tomatoes.unit_price_rwf, 1200);
  assert.equal(tomatoes.step_label, '0.5 kg');
  assert.equal(tomatoes.stock_label, '10 kg');
  assert.equal((await product({ name: 'Bad', unit: 'ton', price_rwf: 100 })).status, 400);
  const front = ok(await h.api('GET', `/vendors/${shop._id}/store`));
  assert.equal(front.vendor.service, 'grocery', 'the storefront says it is a grocery shop');

  const history = ok(await h.api('GET', `/vendor/store/products/${tomatoes.id}/stock-history`, { token: owner }));
  assert.equal(history.movements[0].reason, 'initial');
  ok(await h.api('POST', `/vendor/store/products/${tomatoes.id}/stock`, { token: owner, body: { delta: 4, reason: 'received', note: 'Market delivery' } }));
  const after = ok(await h.api('GET', `/vendor/store/products/${tomatoes.id}/stock-history`, { token: owner }));
  assert.equal(after.movements[0].delta_label, '+2 kg');
  assert.equal(after.movements[0].reason_label, 'Received');
});

test('substitution: replaced by something similar, never for more; or taken off with a refund', async () => {
  const mango = ok(await product({ name: 'Mangoes', unit: 'kg', unit_amount: 1, price_rwf: 2000, stock: 10 }), 201);
  const apples = ok(await product({ name: 'Apples', unit: 'kg', unit_amount: 1, price_rwf: 3000, stock: 10 }), 201);
  const bananas = ok(await product({ name: 'Bananas', unit: 'bunch', unit_amount: 1, price_rwf: 1500, stock: 10 }), 201);
  const passion = ok(await product({ name: 'Passion fruit', unit: 'kg', unit_amount: 1, price_rwf: 2500, stock: 10 }), 201);
  const { token } = await h.createCustomer('Grocery Buyer');
  const cart1 = ok(await h.api('POST', '/cart', { token, body: { product_id: mango.id, quantity: 2 } }));
  assert.equal(cart1.service, 'grocery');
  assert.equal(cart1.items[0].quantity_label, '2 kg');
  assert.equal(cart1.items[0].substitution, 'similar', 'the default: the shop may replace it');
  const withBananas = ok(await h.api('POST', '/cart', { token, body: { product_id: bananas.id, quantity: 1, substitution: 'none' } }));
  assert.equal(withBananas.items.find((i) => i.name === 'Bananas').substitution, 'none');
  ok(await h.api('POST', '/cart', { token, body: { product_id: passion.id, quantity: 1 } }));

  const order = ok(await h.api('POST', '/orders/checkout', { token, body: { service: 'grocery', fulfillment: 'pickup', ...h.MOBILE_MONEY } }));
  assert.equal(order.service, 'grocery');
  assert.equal(order.payment_status, 'paid');
  const line = (name) => order.items.find((i) => i.name === name);
  assert.equal(line('Mangoes').substitution, 'similar');
  assert.equal(line('Bananas').substitution, 'none');
  assert.equal((await models.Product.findById(mango.id).lean()).stock, 8, 'stock taken at checkout');

  // Bananas: the customer said no replacement.
  const refused = await h.api('POST', `/vendor/store/orders/${order.id}/items/${line('Bananas').id}/unavailable`, { token: owner, body: { substitute_product_id: apples.id } });
  assert.equal(refused.body.error.code, 'SUBSTITUTION_NOT_ALLOWED');
  const removed = ok(await h.api('POST', `/vendor/store/orders/${order.id}/items/${line('Bananas').id}/unavailable`, { token: owner, body: {} }));
  assert.equal(removed.refund_rwf, 1500);

  // Mangoes (2 kg, 4,000) replaced by apples (2 kg would be 6,000): still 4,000.
  const swapped = ok(await h.api('POST', `/vendor/store/orders/${order.id}/items/${line('Mangoes').id}/unavailable`, { token: owner, body: { substitute_product_id: apples.id } }));
  assert.equal(swapped.refund_rwf, 0, 'never more than ordered, nothing to refund');
  const saved = await models.Order.findById(order.id).lean();
  const replaced = saved.items.find((i) => i.substituted_for === 'Mangoes');
  assert.equal(replaced.name, 'Apples');
  assert.equal(replaced.subtotal_rwf, 4000);
  assert.equal(saved.total_rwf, order.total_rwf - 1500);
  assert.equal((await models.Product.findById(mango.id).lean()).stock, 10, 'the mangoes went back on the shelf');
  assert.equal((await models.Product.findById(apples.id).lean()).stock, 8, 'the apples left it');
  const refund = await models.Refund.findOne({ order_id: order.id, kind: 'item_unavailable' }).lean();
  assert.equal(refund.amount_rwf, 1500);
  const customerView = ok(await h.api('GET', `/orders/${order.id}`, { token }));
  assert.equal(customerView.items.find((i) => i.name === 'Apples').substituted_for, 'Mangoes');
  assert.equal(customerView.status_label, 'Sent to the shop');

  // A cheaper substitute: the difference is refunded.
  const cheap = ok(await product({ name: 'Small passion fruit', unit: 'kg', unit_amount: 1, price_rwf: 1800, stock: 5 }), 201);
  const third = ok(await h.api('POST', `/vendor/store/orders/${order.id}/items/${line('Passion fruit').id}/unavailable`, { token: owner, body: { substitute_product_id: cheap.id } }));
  assert.equal(third.refund_rwf, 700);
  assert.equal((await models.Refund.findOne({ order_id: order.id, kind: 'item_unavailable' }).lean()).amount_rwf, 2200, 'the item refund grows');

  const history = ok(await h.api('GET', `/vendor/store/products/${apples.id}/stock-history`, { token: owner }));
  assert.equal(history.movements[0].reason, 'substitution');
  const ledger = require('../../src/services/platformLedgerService');
  assert.equal((await ledger.snapshot()).unreconciled_rwf, 0, 'the books still balance');
});

test('grocery product search across shops, cheapest per unit first', async () => {
  const { vendor: other } = await h.createKitchen({ name: 'Remera Market', vendor_type: 'supermarket' });
  await models.KitchenModuleState.create({ vendor_id: other._id, enabled: ['store'] });
  await models.Product.create({ vendor_id: other._id, name: 'Rice 5 kg', unit: 'pack', price_rwf: 8500, stock: 5, status: 'published' });
  await models.Product.create({ vendor_id: shop._id, name: 'Rice (loose)', unit: 'kg', unit_amount: 1, price_rwf: 1500, stock: 50, status: 'published' });
  const res = ok(await h.api('GET', '/grocery/products?q=rice'));
  assert.equal(res.products.length, 2);
  assert.equal(res.products[0].name, 'Rice (loose)');
  assert.equal(res.products[0].shop.name, 'Kimironko Fresh');
  assert.deepEqual(ok(await h.api('GET', '/grocery/products?q=r')).products, [], 'too short');
  // A kitchen's store products are not groceries.
  const { vendor: kitchen } = await h.createKitchen({ name: 'Rice Kitchen' });
  await models.Product.create({ vendor_id: kitchen._id, name: 'Rice cooker', price_rwf: 30000, stock: 1, status: 'published' });
  assert.ok(ok(await h.api('GET', '/grocery/products?q=rice')).products.every((p) => p.name !== 'Rice cooker'));
});

test('reviews after delivery, and admin product moderation', async () => {
  const { token } = await h.createCustomer('Reviewer');
  const eggs = ok(await product({ name: 'Eggs', unit: 'tray', price_rwf: 5500, stock: 5 }), 201);
  ok(await h.api('POST', '/cart', { token, body: { product_id: eggs.id, quantity: 1 } }));
  const order = ok(await h.api('POST', '/orders/checkout', { token, body: { service: 'grocery', fulfillment: 'pickup', ...h.MOBILE_MONEY } }));
  assert.equal((await h.api('POST', `/orders/${order.id}/review`, { token, body: { rating: 5 } })).body.error.code, 'ORDER_NOT_FINISHED');
  await models.Order.updateOne({ _id: order.id }, { $set: { status: 'delivered' } });
  ok(await h.api('POST', `/orders/${order.id}/review`, { token, body: { rating: 4, comment: 'Fresh eggs' } }), 201);
  assert.equal((await h.api('POST', `/orders/${order.id}/review`, { token, body: { rating: 5 } })).body.error.code, 'FEEDBACK_EXISTS');
  assert.equal((await models.Vendor.findById(shop._id).lean()).rating, 4);
  assert.deepEqual(ok(await h.api('GET', `/orders/${order.id}`, { token })).my_review, { rating: 4, comment: 'Fresh eggs' });
  assert.deepEqual(ok(await h.api('GET', '/orders', { token })).orders.find((o) => o.id === order.id).my_review, { rating: 4, comment: 'Fresh eggs' }, 'the list has it too');

  const list = ok(await h.api('GET', '/admin/grocery/products?search=eggs', { token: adminToken }));
  assert.equal(list.items[0].stock_label, '4 trays');
  assert.equal((await h.api('PATCH', `/admin/grocery/products/${eggs.id}`, { token: adminToken, body: { status: 'archived' } })).status, 400, 'a reason is required');
  ok(await h.api('PATCH', `/admin/grocery/products/${eggs.id}`, { token: adminToken, body: { status: 'archived', reason: 'Wrong price' } }));
  assert.equal((await h.api('GET', `/vendors/${shop._id}/store/products/${eggs.id}`)).status, 404, 'hidden from customers');
});

test('a grocery order delivered: the shop packs, a delivery worker brings it with the customer\'s code, the shop is paid', async () => {
  const config = require('../../src/config');
  const outbox = [];
  const { setTestTransport } = require('../../src/utils/email');
  setTestTransport((message) => {
    outbox.push(message);
    return { messageId: String(outbox.length) };
  });
  try {
    const { vendor: market } = await h.createKitchen({ name: 'Delivery Market', vendor_type: 'supermarket' });
    await models.KitchenModuleState.create({ vendor_id: market._id, enabled: ['store'] });
    const marketOwner = signToken({ sub: String(market._id), role: 'vendor' });
    const onions = ok(await h.api('POST', '/vendor/store/products', { token: marketOwner, body: { name: 'Onions', unit: 'kg', unit_amount: 1, price_rwf: 900, stock: 30, status: 'published' } }), 201);
    const buyer = await h.createCustomer('Delivery Buyer');
    const email = `grocery-delivery.${process.pid}@kitchenlink.test`;
    await models.Customer.updateOne({ _id: buyer.customer.id }, { $set: { email, email_verified_at: new Date() } });
    ok(await h.api('POST', '/cart', { token: buyer.token, body: { product_id: onions.id, quantity: 2 } }));
    const order = ok(await h.api('POST', '/orders/checkout', { token: buyer.token, body: { service: 'grocery', delivery_location: h.NEARBY_ADDRESS, ...h.MOBILE_MONEY } }));
    assert.equal(order.fulfillment, 'delivery');
    assert.ok(order.delivery_fee_rwf > 0, 'a delivery fee, priced by the server');
    assert.equal(order.total_rwf, 1800 + order.delivery_fee_rwf);

    // The shop packs it: ready sends it to nearby delivery workers.
    const doc = await models.Driver.create({ name: 'Grocery Rider', phone: `+25073${String(process.pid % 10000).padStart(4, '0')}777`, verification_status: 'approved' });
    const rider = signToken({ sub: String(doc._id), role: config.delivery.jwtRole });
    ok(await h.api('PATCH', '/driver/location', { token: rider, body: { latitude: -1.945, longitude: 30.062 } }));
    ok(await h.api('PATCH', '/driver/availability', { token: rider, body: { is_online: true } }));
    ok(await h.api('PATCH', `/vendor/store/orders/${order.id}/status`, { token: marketOwner, body: { status: 'ready' } }));
    await new Promise((r) => setTimeout(r, 200));
    const delivery = await models.Delivery.findOne({ order_id: order.id }).lean();
    assert.ok(delivery, 'packing it created a delivery');
    ok(await h.api('POST', `/driver/deliveries/${delivery._id}/accept`, { token: rider }));
    for (const status of ['picked_up', 'out_for_delivery']) ok(await h.api('PATCH', `/driver/deliveries/${delivery._id}/status`, { token: rider, body: { status } }));
    // Grocery: no email. The code is on the customer's own order page (SMS too when connected).
    assert.equal(outbox.filter((m) => m.to === email && / is (\d{6})\b/.test(m.text)).length, 0, 'no delivery code by email for groceries');
    const tracked = ok(await h.api('GET', `/orders/${order.id}`, { token: buyer.token }));
    assert.match(String(tracked.delivery.code), /^\d{6}$/, 'the code is on the order page');
    assert.equal(tracked.delivery.code_sent_via, 'in_app');
    assert.equal(tracked.delivery.code_needs_channel, false, 'no verified email needed');
    const workerView = ok(await h.api('GET', '/driver/deliveries/active', { token: rider }));
    assert.ok(!JSON.stringify(workerView).includes(tracked.delivery.code), 'the delivery worker never sees the code');
    ok(await h.api('POST', `/driver/deliveries/${delivery._id}/confirm-delivery`, { token: rider, body: { otp_code: tracked.delivery.code } }));
    await new Promise((r) => setTimeout(r, 200));

    const done = ok(await h.api('GET', `/orders/${order.id}`, { token: buyer.token }));
    assert.equal(done.status, 'delivered');
    assert.equal(done.delivery.code, null, 'the code is gone once used');
    assert.equal(done.service, 'grocery');
    const wallet = ok(await h.api('GET', '/vendor/wallet', { token: marketOwner }));
    assert.ok(wallet.available_balance_rwf > 0 && wallet.available_balance_rwf < 1800, 'the shop is paid for the groceries, less commission');
    const ledger = require('../../src/services/platformLedgerService');
    assert.equal((await ledger.snapshot()).unreconciled_rwf, 0, 'the books balance');
  } finally {
    setTestTransport(null);
  }
});
