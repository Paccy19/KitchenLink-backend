// GET /search: the header's search (the whole site) and each service's own
// search (?service=food|grocery|marketplace|taxi|services). It reuses each
// service's search, so a service only ever finds its own things.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let signToken;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const kinds = (body, key) => (body.groups.find((g) => g.key === key)?.items || []).map((i) => `${i.kind}:${i.title}`).sort();

before(async () => {
  await h.start();
  models = require('../../src/models');
  ({ signToken } = require('../../src/utils/jwt'));

  // Food: a kitchen with a "Mango" dish. Groceries: a shop selling mango juice.
  // Marketplace: a shop selling a mango-print shirt.
  await h.createKitchen({ name: 'Mango Tree Kitchen', dishes: [{ name: 'Mango salad', price_rwf: 3000 }] });
  const { vendor: grocer } = await h.createKitchen({ name: 'Kacyiru Grocer', vendor_type: 'grocery_shop' });
  const { vendor: shop } = await h.createKitchen({ name: 'Remera Style House', vendor_type: 'fashion' });
  for (const v of [grocer, shop]) await models.KitchenModuleState.create({ vendor_id: v._id, enabled: ['store'] });
  const add = (v, name, price) => h.api('POST', '/vendor/store/products', { token: signToken({ sub: String(v._id), role: 'vendor' }), body: { status: 'published', name, unit: 'piece', unit_amount: 1, price_rwf: price, stock: 10 } });
  ok(await add(grocer, 'Mango juice 1 l', 1200), 201);
  ok(await add(shop, 'Mango print shirt', 15000), 201);
});

after(h.stop);

test('the whole site: every service that has a match, grouped, each item with its page', async () => {
  const all = ok(await h.api('GET', '/search?q=mango'));
  assert.equal(all.service, 'all');
  assert.deepEqual(all.groups.map((g) => g.key), ['food', 'grocery', 'marketplace']);
  assert.deepEqual(kinds(all, 'food'), ['dish:Mango salad', 'kitchen:Mango Tree Kitchen']);
  assert.deepEqual(kinds(all, 'grocery'), ['product:Mango juice 1 l']);
  assert.deepEqual(kinds(all, 'marketplace'), ['product:Mango print shirt']);

  const dish = all.groups[0].items.find((i) => i.kind === 'dish');
  assert.match(dish.link, /^\/vendor\/[a-f0-9]{24}\?dish=[a-f0-9]{24}$/);
  assert.equal(dish.price_rwf, 3000);
  assert.equal(dish.subtitle, 'Mango Tree Kitchen');
  const juice = all.groups[1].items[0];
  assert.match(juice.link, /^\/vendor\/[a-f0-9]{24}\/store$/);
  assert.equal(juice.subtitle, 'Kacyiru Grocer');
  assert.equal(all.groups[1].label, 'Groceries');
});

test('one service: only that service, never another one', async () => {
  const food = ok(await h.api('GET', '/search?q=mango&service=food'));
  assert.deepEqual(food.groups.map((g) => g.key), ['food']);
  const grocery = ok(await h.api('GET', '/search?q=mango&service=grocery'));
  assert.deepEqual(grocery.groups.map((g) => g.key), ['grocery']);
  assert.deepEqual(kinds(grocery, 'grocery'), ['product:Mango juice 1 l']);
  const market = ok(await h.api('GET', '/search?q=shirt&service=marketplace'));
  assert.deepEqual(kinds(market, 'marketplace'), ['product:Mango print shirt']);
  // A shop is found by its name in its own service.
  assert.deepEqual(kinds(ok(await h.api('GET', '/search?q=kacyiru&service=grocery')), 'grocery'), ['shop:Kacyiru Grocer']);
  assert.deepEqual(ok(await h.api('GET', '/search?q=kacyiru&service=food')).groups, [], 'a grocery shop is not in Food');
});

test('short, unknown or closed: nothing breaks', async () => {
  assert.deepEqual(ok(await h.api('GET', '/search?q=m')).groups, [], 'at least 2 letters');
  assert.equal((await h.api('GET', '/search?q=mango&service=boats')).status, 400);
  // Taxi is closed in tests and Nearby services need a signed-in customer: left out, not an error.
  assert.deepEqual(ok(await h.api('GET', '/search?q=mango&service=taxi')).groups, []);
  assert.deepEqual(ok(await h.api('GET', '/search?q=mango&service=services')).groups, []);
  // A kitchen's token is not a customer's: it searches as a guest.
  const kitchenToken = signToken({ sub: String((await models.Vendor.findOne({ name: 'Mango Tree Kitchen' }))._id), role: 'vendor' });
  assert.deepEqual(ok(await h.api('GET', '/search?q=mango&service=food', { token: kitchenToken })).groups.map((g) => g.key), ['food']);
});

test('a signed-in customer also finds Nearby services', async () => {
  const provider = await h.signInCustomer('Mango Barber');
  const created = await h.api('POST', '/neighbour/services', { token: provider.token, body: { category: 'other', category_name: 'Haircut', name: 'Mango haircut', price_rwf: 4000, duration_minutes: 30, description: 'A quick cut.', location: { label: 'Kimihurura', lat: -1.95, lng: 30.09 } } });
  ok(created, 201);
  if (created.body.service?.status !== 'active') {
    await models.NeighbourListing.updateOne({ _id: created.body.service.id }, { $set: { status: 'active' } });
  }
  const customer = await h.signInCustomer('Mango Seeker');
  const found = ok(await h.api('GET', '/search?q=mango&service=services', { token: customer.token }));
  assert.deepEqual(kinds(found, 'services'), ['service:Mango haircut']);
  assert.match(found.groups[0].items[0].link, /^\/neighbour\/services\?service=[a-f0-9]{24}$/);
  assert.deepEqual(ok(await h.api('GET', '/search?q=mango&service=services')).groups, [], 'a guest does not');
});
