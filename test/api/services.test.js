// Food, Groceries and Taxi: separate services. Grocery shops are listed only
// under Groceries, and the cart keeps one basket per service.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { start, stop, api, createCustomer, createKitchen, MOBILE_MONEY } = require('../helpers/testServer');
const { Product, KitchenModuleState, Order } = require('../../src/models');

let kitchen;
let shop;
let otherShop;
let rice;
let milk;

const createShop = async (name, vendorType = 'supermarket') => {
  const { vendor } = await createKitchen({ name, vendor_type: vendorType });
  await KitchenModuleState.create({ vendor_id: vendor._id, enabled: ['store'] });
  return vendor;
};

before(async () => {
  await start();
  kitchen = await createKitchen({ name: 'Mazette', dishes: [{ name: 'Chicken Pilawu', price_rwf: 9000 }] });
  shop = await createShop('Kigali Fresh Market');
  otherShop = await createShop('Corner Shop', 'grocery_shop');
  rice = await Product.create({ vendor_id: shop._id, name: 'Rice 5 kg', price_rwf: 8000, stock: 10, status: 'published' });
  milk = await Product.create({ vendor_id: otherShop._id, name: 'Milk 1 L', price_rwf: 1000, stock: 10, status: 'published' });
});
after(stop);

const names = (res) => (res.body.vendors || res.body.items || []).map((v) => v.name);

test('kitchen lists show only food; ?service=grocery shows only grocery shops', async () => {
  const food = await api('GET', '/home/vendors');
  assert.equal(food.status, 200);
  assert.ok(names(food).includes('Mazette'));
  assert.ok(!names(food).includes('Kigali Fresh Market'), 'no grocery shop among kitchens');

  const grocery = await api('GET', '/home/vendors?service=grocery');
  assert.equal(grocery.status, 200);
  assert.deepEqual(names(grocery).sort(), ['Corner Shop', 'Kigali Fresh Market']);
  assert.ok(grocery.body.vendors.every((v) => v.service === 'grocery'));

  assert.equal((await api('GET', '/home/vendors?service=taxi')).status, 400);
  assert.equal((await api('GET', '/home/vendors?service=food&vendor_type=butchery')).status, 400);
});

test('business types: food by default, grocery or all on request', async () => {
  const food = (await api('GET', '/vendors/types')).body.vendor_types;
  assert.ok(food.every((t) => t.service === 'food'));
  const grocery = (await api('GET', '/vendors/types?service=grocery')).body.vendor_types;
  assert.ok(grocery.length >= 5 && grocery.every((t) => t.service === 'grocery'));
  const all = (await api('GET', '/vendors/types?service=all')).body;
  assert.equal(all.vendor_types.length, food.length + grocery.length);
  assert.deepEqual(all.services.map((s) => s.code), ['food', 'grocery', 'taxi']);
});

test('home services: four (marketplace the fourth), taxi not open yet', async () => {
  const res = await api('GET', '/home/services');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.services.map((s) => s.code), ['food', 'grocery', 'taxi', 'marketplace']);
  assert.equal(res.body.services.find((s) => s.code === 'marketplace').available, true);
  const taxi = res.body.services.find((s) => s.code === 'taxi');
  assert.equal(taxi.available, false);
  assert.equal(taxi.status, 'coming_soon');
  assert.equal(res.body.services.find((s) => s.code === 'grocery').seller_count, 2);
});

test('one cart, one basket per service, checked out separately', async () => {
  const { token } = await createCustomer();
  const food = await api('POST', '/cart', { token, body: { menu_item_id: String(kitchen.items[0]._id), quantity: 1 } });
  assert.equal(food.status, 200);
  assert.equal(food.body.service, 'food');

  // A grocery product does not clash with the kitchen: it has its own basket.
  const grocery = await api('POST', '/cart', { token, body: { product_id: String(rice._id), quantity: 2 } });
  assert.equal(grocery.status, 200);
  assert.equal(grocery.body.service, 'grocery');
  assert.equal(grocery.body.vendor.name, 'Kigali Fresh Market');
  assert.equal(grocery.body.subtotal_rwf, 16000);
  const counts = Object.fromEntries(grocery.body.services.map((s) => [s.service, s.item_count]));
  assert.deepEqual(counts, { food: 1, grocery: 2 });

  // Older apps: GET /cart is the food basket only.
  const plain = await api('GET', '/cart', { token });
  assert.deepEqual(plain.body.items.map((i) => i.name), ['Chicken Pilawu']);

  // A second grocery shop is refused, with the basket named.
  const second = await api('POST', '/cart', { token, body: { product_id: String(milk._id) } });
  assert.equal(second.status, 409);
  assert.equal(second.body.error.code, 'CART_VENDOR_CONFLICT');
  assert.equal(second.body.error.details.service, 'grocery');

  // Checking out groceries leaves the food basket.
  const placed = await api('POST', '/orders/checkout', { token, body: { service: 'grocery', fulfillment: 'pickup', ...MOBILE_MONEY } });
  assert.equal(placed.status, 200, JSON.stringify(placed.body));
  assert.equal(placed.body.service, 'grocery');
  assert.equal((await Order.findById(placed.body.id).lean()).service, 'grocery');
  assert.equal((await Product.findById(rice._id).lean()).stock, 8, 'stock taken');
  assert.equal((await api('GET', '/cart?service=grocery', { token })).body.items.length, 0);
  assert.equal((await api('GET', '/cart', { token })).body.items.length, 1, 'food basket kept');

  // Order history can be narrowed to one service.
  const groceryOrders = await api('GET', '/orders?service=grocery', { token });
  assert.equal(groceryOrders.body.orders.length, 1);
  assert.equal((await api('GET', '/orders?service=food', { token })).body.orders.length, 0);
});

test('clearing one basket keeps the other', async () => {
  const { token } = await createCustomer();
  await api('POST', '/cart', { token, body: { menu_item_id: String(kitchen.items[0]._id) } });
  await api('POST', '/cart', { token, body: { product_id: String(rice._id) } });
  const cleared = await api('DELETE', '/cart?service=grocery', { token });
  assert.equal(cleared.body.items.length, 0);
  assert.equal((await api('GET', '/cart', { token })).body.items.length, 1);
});

test('a kitchen cannot become a grocery shop, nor the reverse', async () => {
  const { serviceOf, assertSameService } = require('../../src/config/vendorTypes');
  assert.equal(serviceOf('butchery'), 'grocery');
  assert.throws(() => assertSameService('restaurant', 'supermarket'), /can't change/);
  assert.doesNotThrow(() => assertSameService('supermarket', 'butchery'));
});
