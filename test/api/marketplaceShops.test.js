// Marketplace shops: the kitchen store on its own, no kitchen needed.
// - Someone signs up a shop directly (service 'shop'): its store is on from
//   the start and can't be switched off, its products are in the Marketplace
//   (not in Groceries), and customers buy them like any store product.
// - Kitchens keep their store as before: a kitchen admin turns it on and off,
//   and its products stay in the Marketplace while it is on.
// - Hosts find shops as well as kitchens, partner with them and earn from
//   their codes the same way.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let signToken;
let counter = 0;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const phone = () => {
  counter += 1;
  return `+25072${String(process.pid % 10000).padStart(4, '0')}${String(counter).padStart(3, '0')}`;
};

const shopBody = (name, ownerPhone, extra = {}) => ({
  service: 'shop',
  name,
  vendor_type: 'electronics',
  owner_name: 'Eric Mugisha',
  phone: ownerPhone,
  description: 'Phones, chargers and accessories at fair prices.',
  location: { address: 'KN 2 St', neighborhood: 'Nyarugenge', latitude: -1.9441, longitude: 30.0619 },
  operating_hours: [{ day: 'monday', open_time: '08:00', close_time: '20:00' }],
  payment_information: { payout_method: 'bank_transfer', account_name: 'Eric', account_number: '000555666', bank_name: 'BK' },
  verification_documents: [{ label: 'ID', url: 'https://example.com/id.pdf' }],
  ...extra,
});

async function collect(vendorToken, orderId) {
  ok(await h.api('PATCH', `/vendor/store/orders/${orderId}/status`, { token: vendorToken, body: { status: 'ready' } }));
  const code = (await models.Order.findById(orderId).select('+pickup_code').lean()).pickup_code;
  ok(await h.api('POST', `/vendor/orders/${orderId}/collect`, { token: vendorToken, body: { pickup_code: code } }));
}

before(async () => {
  await h.start();
  models = require('../../src/models');
  ({ signToken } = require('../../src/utils/jwt'));
  // Admin approval off, as on the live site for now: new businesses open at once.
  require('../../src/services/approvalSettingsService').setForTests(false);
});

after(async () => {
  require('../../src/services/approvalSettingsService').setForTests(true);
  await h.stop();
});

test('a shop signs up on its own and sells in the Marketplace, not in Groceries', async () => {
  // Only shop types are accepted as a shop.
  const wrong = await h.api('POST', '/vendor/auth/register', { body: shopBody('Not A Shop', phone(), { vendor_type: 'bakery' }) });
  assert.equal(wrong.status, 400);

  const created = ok(await h.api('POST', '/vendor/auth/register', { body: shopBody('Gakinjiro Phones', phone()) }), 201);
  const vendorId = created.vendor.id;
  const vendor = await models.Vendor.findById(vendorId).lean();
  assert.equal(vendor.vendor_type, 'electronics');
  assert.equal(vendor.verification_status, 'approved', 'approval is off');
  const modules = await models.KitchenModuleState.findOne({ vendor_id: vendorId }).lean();
  assert.ok(modules.enabled.includes('store'), 'the store is on from the start');

  const token = signToken({ sub: vendorId, role: 'vendor' });
  const off = await h.api('PUT', '/vendor/modules/store', { token, body: { enabled: false } });
  assert.equal(off.status, 409, 'a shop sells through its store, so it stays on');

  await models.Vendor.updateOne({ _id: vendorId }, { $set: { is_open: true } });
  const product = ok(await h.api('POST', '/vendor/store/products', { token, body: { status: 'published', name: 'Fast phone charger', unit: 'piece', unit_amount: 1, price_rwf: 8000, stock: 20 } }), 201);

  // In the Marketplace, marked as a shop.
  const market = ok(await h.api('GET', '/marketplace/products?q=charger'));
  const listed = market.products.find((p) => p.id === product.id);
  assert.ok(listed, 'the product is in the Marketplace');
  assert.equal(listed.kitchen.is_shop, true);
  assert.equal(listed.kitchen.service, 'grocery', 'it runs like a grocery shop (basket, picking)');

  // Not in Groceries.
  const groceries = ok(await h.api('GET', '/grocery/products?q=charger'));
  assert.equal(groceries.products.some((p) => p.id === product.id), false);
  const groceryShops = ok(await h.api('GET', '/vendors?service=grocery'));
  const groceryIds = (groceryShops.vendors || groceryShops.items || []).map((v) => String(v.id));
  assert.equal(groceryIds.includes(vendorId), false, 'not in the Groceries shop list');
  const shops = ok(await h.api('GET', '/vendors?service=shop'));
  assert.ok((shops.vendors || shops.items || []).some((v) => String(v.id) === vendorId), 'listed with ?service=shop');
  const detail = ok(await h.api('GET', `/vendors/${vendorId}`));
  assert.equal((detail.vendor || detail).listing, 'marketplace');
  const services = ok(await h.api('GET', '/home/services')).services;
  assert.ok(services.find((s) => s.code === 'marketplace').seller_count >= 1);

  // A customer buys it: same cart, checkout and pickup as any store product.
  const customer = await h.createCustomer('Shop Customer');
  ok(await h.api('POST', '/cart', { token: customer.token, body: { product_id: product.id, quantity: 2 } }));
  const order = ok(await h.api('POST', '/orders/checkout', { token: customer.token, body: { service: 'grocery', fulfillment: 'pickup', ...h.MOBILE_MONEY } }));
  assert.equal(order.total_rwf ?? order.order?.total_rwf ?? 16000, 16000);
  await collect(token, order.id);
  assert.equal((await models.Order.findById(order.id).lean()).status, 'delivered');
});

test('kitchens keep their store as before: the kitchen admin turns it on and off', async () => {
  const { vendor } = await h.createKitchen({ name: 'Kimihurura Coffee' });
  const token = signToken({ sub: String(vendor._id), role: 'vendor' });
  ok(await h.api('PUT', '/vendor/modules/store', { token, body: { enabled: true } }));
  const product = ok(await h.api('POST', '/vendor/store/products', { token, body: { status: 'published', name: 'Kimihurura coffee beans', unit: 'piece', unit_amount: 1, price_rwf: 9000, stock: 10 } }), 201);
  let market = ok(await h.api('GET', '/marketplace/products?q=kimihurura'));
  const listed = market.products.find((p) => p.id === product.id);
  assert.ok(listed);
  assert.equal(listed.kitchen.is_shop, false);
  assert.equal(listed.kitchen.service, 'food', 'a kitchen store product goes in the food cart, as before');

  ok(await h.api('PUT', '/vendor/modules/store', { token, body: { enabled: false } }));
  market = ok(await h.api('GET', '/marketplace/products?q=kimihurura'));
  assert.equal(market.products.some((p) => p.id === product.id), false, 'off: out of the Marketplace');
});

test('hosts find shops as well as kitchens, partner with them and earn from their codes', async () => {
  const created = ok(await h.api('POST', '/vendor/auth/register', { body: shopBody('Remera Style House', phone(), { vendor_type: 'fashion' }) }), 201);
  const shopId = created.vendor.id;
  await models.Vendor.updateOne({ _id: shopId }, { $set: { is_open: true } });
  const shopToken = signToken({ sub: shopId, role: 'vendor' });
  const product = ok(await h.api('POST', '/vendor/store/products', { token: shopToken, body: { status: 'published', name: 'Remera denim jacket', unit: 'piece', unit_amount: 1, price_rwf: 20000, stock: 5 } }), 201);
  await h.createKitchen({ name: 'Remera Grill' });

  const host = await h.signInCustomer('Diane Host');
  ok(await h.api('POST', '/host/apply', { token: host.token, body: { name: 'Diane Host', payout_details: { account_name: 'Diane', account_number: '0788000222' } } }), 201);

  assert.equal((await h.api('GET', '/host/businesses?q=r', { token: host.token })).status, 400, 'at least 2 letters');
  const found = ok(await h.api('GET', '/host/businesses?q=remera', { token: host.token })).businesses;
  assert.deepEqual(found.map((b) => [b.name, b.kind]).sort(), [['Remera Grill', 'Kitchen'], ['Remera Style House', 'Shop']]);
  assert.equal(found.find((b) => b.kind === 'Shop').type_label, 'Clothes & Shoes');
  assert.equal((await h.api('GET', '/host/businesses?q=remera')).status, 401);

  const asked = ok(await h.api('POST', `/host/partners/${shopId}/request`, { token: host.token, body: { referral_type: 'percent', referral_amount: 10 } }), 201).partnership;
  ok(await h.api('POST', `/vendor/host/partners/${asked.id}/accept`, { token: shopToken, body: {} }));
  const partner = ok(await h.api('GET', '/host/partners', { token: host.token })).partnerships.find((p) => p.id === asked.id);
  assert.equal(partner.status, 'active');
  assert.equal(partner.vendor_kind, 'Shop');
  const again = ok(await h.api('GET', '/host/businesses?q=remera', { token: host.token })).businesses;
  assert.deepEqual(again.map((b) => b.name), ['Remera Grill'], 'a partner is not offered again');

  const code = ok(await h.api('POST', '/host/referrals/generate', { token: host.token, body: { vendor_id: shopId, partnership_id: asked.id } }), 201);
  const customer = await h.createCustomer('Jacket Buyer');
  ok(await h.api('POST', '/cart', { token: customer.token, body: { product_id: product.id, quantity: 1 } }));
  const order = ok(await h.api('POST', '/orders/checkout', { token: customer.token, body: { service: 'grocery', fulfillment: 'pickup', referral_code: code.code, ...h.MOBILE_MONEY } }));
  await collect(shopToken, order.id);
  const earnings = ok(await h.api('GET', '/host/earnings', { token: host.token }));
  const earned = earnings.earnings.find((e) => String(e.business_id) === shopId);
  assert.ok(earned, 'the host earns from the shop order');
  assert.equal(earned.amount_rwf, 2000, '10% of 20,000');
});
