const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');
const { signToken } = require('../../src/utils/jwt');

let models;
let config;
let popularityService;

before(async () => {
  await h.start();
  models = require('../../src/models');
  config = require('../../src/config');
  popularityService = require('../../src/services/popularityService');
});

after(() => h.stop());

const DAY = 24 * 60 * 60 * 1000;
const ago = (days) => new Date(Date.now() - days * DAY);
let orderSeq = 0;

/**
 * A delivered order straight into the collection (the scoring job only reads
 * these fields; going through checkout for dozens of orders would be slow).
 */
const deliveredOrder = (vendor, dish, customerId, days, fields = {}) => {
  orderSeq += 1;
  return {
    order_number: `POP-${process.pid}-${orderSeq}`,
    customer_id: customerId,
    vendor_id: vendor._id,
    status: 'delivered',
    payment_status: 'paid',
    delivered_at: ago(days),
    items: [{ _id: new models.Order.base.Types.ObjectId(), item_type: 'menu', menu_item_id: dish._id, name: dish.name, quantity: 1 }],
    ...fields,
  };
};

const customers = async (count, prefix) =>
  models.Customer.insertMany(
    Array.from({ length: count }, (_, i) => ({ name: `${prefix} ${i}`, phone_number: `+25073${String(process.pid % 1000).padStart(3, '0')}${prefix.length}${String(i).padStart(2, '0')}` }))
  );

test('vendors cannot set popularity_score, is_popular or is_best_seller through the API', async () => {
  const { vendor } = await h.createKitchen({ name: 'Self Promoter' });
  const owner = signToken({ sub: String(vendor._id), role: 'vendor' });
  const sneaky = {
    popularity_score: 9999,
    is_popular: true,
    is_best_seller: true,
    is_kitchen_best_seller: true,
    popularity_updated_at: new Date().toISOString(),
    orders_count: 500,
  };

  const created = await h.api('POST', '/vendor/menu', { token: owner, body: { name: 'Plain rice', price_rwf: 2000, ...sneaky } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id ?? created.body.item?.id;
  let stored = await models.MenuItem.findById(id).lean();
  assert.equal(stored.popularity_score, 0);
  assert.equal(stored.is_popular, false);
  assert.equal(stored.is_best_seller, false);
  assert.equal(stored.is_kitchen_best_seller, false);
  assert.equal(stored.popularity_updated_at, null);
  assert.equal(stored.orders_count, 0);

  const updated = await h.api('PUT', `/vendor/menu/${id}`, { token: owner, body: { name: 'Plain rice (large)', ...sneaky } });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  stored = await models.MenuItem.findById(id).lean();
  assert.equal(stored.name, 'Plain rice (large)', 'the rest of the update still applies');
  assert.equal(stored.popularity_score, 0);
  assert.equal(stored.is_popular, false);
  assert.equal(stored.is_best_seller, false);
  assert.equal(stored.orders_count, 0);

  // A request with only system fields changes nothing (and needs no extra permission).
  const only = await h.api('PUT', `/vendor/menu/${id}`, { token: owner, body: { is_popular: true } });
  assert.equal(only.status, 200);
  assert.equal((await models.MenuItem.findById(id).lean()).is_popular, false);
});

test('the job scores real activity, ignores self-orders, sets badges and the New slot, and resets stale ones', async () => {
  await models.MenuItem.updateMany({}, { $set: { deleted_at: new Date() } }); // start from a clean feed
  const { vendor: k1, items: [star, steady, stale, fresh] } = await h.createKitchen({
    name: 'Popular Place',
    phone: `+25078${String(process.pid % 10000).padStart(4, '0')}999`,
    email: `popular-${process.pid}@kitchenlink.test`,
    estimated_prep_time: 20,
    dishes: [
      { name: 'Star dish', price_rwf: 4000, preparation_time_minutes: 25, image_url: '/uploads/star.jpg' },
      { name: 'Steady dish', price_rwf: 3000, image_url: '/uploads/steady.jpg' },
      // Was marked popular by its vendor before: the first run must clear it.
      { name: 'Stale dish', price_rwf: 2500, is_popular: true, is_best_seller: true, image_url: '/uploads/stale.jpg' },
      { name: 'Zebra new dish', price_rwf: 3500, image_url: '/uploads/new.jpg' },
    ],
  });
  const { vendor: k2, items: [other] } = await h.createKitchen({
    name: 'Second Place',
    dishes: [{ name: 'Other dish', price_rwf: 2000, image_url: '/uploads/other.jpg' }],
  });
  // Older dishes (the New slot is for dishes added in the last 14 days).
  // (Raw collection update: Mongoose never lets an update change created_at.)
  await models.MenuItem.collection.updateMany({ _id: { $in: [star._id, steady._id, stale._id, other._id] } }, { $set: { created_at: ago(60) } });

  const buyers = await customers(6, 'Buyer');
  // The kitchen owner's own customer account (same phone as the kitchen) and a staff member's (same email).
  const [selfAccount] = await models.Customer.insertMany([{ name: 'Owner as customer', phone_number: k1.phone.replace('+250', '+250') }]);
  await models.KitchenStaff.create({ vendor_id: k1._id, name: 'Cashier', phone: '+250788000111', email: `cashier-${process.pid}@kitchenlink.test`, is_current: true });
  const [staffAccount] = await models.Customer.insertMany([{ name: 'Cashier as customer', email: `cashier-${process.pid}@kitchenlink.test` }]);

  const orders = [];
  // Star: 6 customers, recent → meets the minimum.
  for (const c of buyers) orders.push(deliveredOrder(k1, star, c._id, 1));
  // Steady: 4 customers, older → below the minimum (only 4 orders).
  for (const c of buyers.slice(0, 4)) orders.push(deliveredOrder(k1, steady, c._id, 12));
  // Self-orders on Steady: many, but ignored.
  for (let d = 1; d <= 10; d += 1) orders.push(deliveredOrder(k1, steady, selfAccount._id, d));
  for (let d = 1; d <= 10; d += 1) orders.push(deliveredOrder(k1, steady, staffAccount._id, d));
  // Not counted: cancelled, refunded, walk-in (no customer account), too old.
  orders.push(deliveredOrder(k1, stale, buyers[0]._id, 1, { status: 'cancelled' }));
  orders.push(deliveredOrder(k1, stale, buyers[1]._id, 1, { payment_status: 'refunded' }));
  orders.push(deliveredOrder(k1, stale, null, 1));
  orders.push(deliveredOrder(k1, stale, buyers[2]._id, 45));
  // Other kitchen: 2 customers.
  orders.push(deliveredOrder(k2, other, buyers[0]._id, 2), deliveredOrder(k2, other, buyers[1]._id, 2));
  await models.Order.collection.insertMany(orders);

  // Hearts: from a buyer (counts), from a customer who never ordered (doesn't).
  const [lurker] = await customers(1, 'Lurker');
  await models.WishlistItem.insertMany([
    { customer_id: buyers[0]._id, menu_item_id: steady._id },
    { customer_id: lurker._id, menu_item_id: other._id },
  ]);

  const result = await popularityService.recalculate({ source: 'test' });
  assert.equal(result.skipped, false);
  assert.equal(result.cart_adds_counted, false);
  assert.equal(result.best_seller_id, String(star._id));

  const get = async (dish) => models.MenuItem.findById(dish._id).lean();
  const s = await get(star);
  assert.equal(s.popularity_score, 6 * 5);
  assert.equal(s.is_popular, true);
  assert.equal(s.is_best_seller, true);
  assert.equal(s.is_kitchen_best_seller, true);
  assert.ok(s.popularity_updated_at);

  const st = await get(steady);
  // 4 older orders (x0.5 x5) + one heart from a buyer, older weights don't apply to a fresh heart (x1 x2).
  assert.equal(st.popularity_score, 4 * 0.5 * 5 + 2);
  assert.equal(st.is_popular, false, 'self-orders do not lift it over the minimum');

  const sl = await get(stale);
  assert.equal(sl.popularity_score, 0);
  assert.equal(sl.is_popular, false, 'the vendor-set flag is cleared');
  assert.equal(sl.is_best_seller, false);

  const o = await get(other);
  assert.equal(o.popularity_score, 2 * 5, 'the heart of a customer who never ordered is ignored');
  assert.equal(o.is_kitchen_best_seller, true);
  assert.equal(o.is_best_seller, false);

  // Popular dishes on the home feed: by score, flags, prep time, and the New dish 4th.
  // Four places: by score Star, Steady, Other, Stale; the New dish (score 0,
  // so not in the top 4 by itself) takes the 4th place.
  const feedLimit = config.limits.feedDishes;
  config.limits.feedDishes = 4;
  let feed;
  try {
    feed = await h.api('GET', '/home/feed');
  } finally {
    config.limits.feedDishes = feedLimit;
  }
  assert.equal(feed.status, 200);
  const list = feed.body.popular_dishes;
  assert.deepEqual(list.map((d) => d.name), ['Star dish', 'Steady dish', 'Other dish', 'Zebra new dish']);
  assert.equal(list[0].is_best_seller, true);
  assert.equal(list[0].is_popular, true);
  assert.equal(list[0].estimated_prep_time, 25);
  assert.equal(list[1].estimated_prep_time, 20, "the kitchen's usual prep time when the dish has none");
  assert.equal(list[3].is_new, true);
  assert.equal(list.filter((d) => d.is_new).length, 1);
  // The kitchen page shows the same flags.
  const storefront = await h.api('GET', `/vendors/${k1._id}`);
  const starOnMenu = JSON.stringify(storefront.body).includes('"is_kitchen_best_seller":true');
  assert.ok(starOnMenu, 'the storefront menu carries the kitchen best seller flag');

  // Next run: Star's orders become cancelled → its badges go away.
  await models.Order.updateMany({ 'items.menu_item_id': star._id }, { $set: { status: 'cancelled' } });
  await popularityService.recalculate({ source: 'test' });
  const after = await get(star);
  assert.equal(after.popularity_score, 0);
  assert.equal(after.is_popular, false);
  assert.equal(after.is_best_seller, false);
  assert.equal(after.is_kitchen_best_seller, false);
});

test('the New dish is not added twice (marked new where it is), and needs a photo', async () => {
  await models.MenuItem.updateMany({}, { $set: { deleted_at: new Date() } });
  const { items: [newcomer] } = await h.createKitchen({
    name: 'New Kitchen',
    dishes: [
      { name: 'New and ranked', price_rwf: 1000, image_url: '/uploads/n.jpg', popularity_score: 50 },
      { name: 'New, no photo', price_rwf: 1000 },
    ],
  });
  const list = (await h.api('GET', '/home/feed')).body.popular_dishes;
  // Already in the list by score: shown once, marked new, no extra card.
  assert.equal(list.filter((d) => d.id === String(newcomer._id)).length, 1);
  assert.deepEqual(list.filter((d) => d.is_new).map((d) => d.id), [String(newcomer._id)]);
  // The dish without a photo is listed (it's available) but never as the New dish.
  assert.equal(list.length, 2);
});

test('only one recalculation runs at a time (a lock document), and an expired lock is taken over', async () => {
  const now = new Date();
  await models.JobLock.deleteMany({});
  await models.JobLock.create({ _id: popularityService.LOCK_NAME, holder: 'other-server', acquired_at: now, expires_at: new Date(now.getTime() + 5 * 60 * 1000) });
  assert.deepEqual(await popularityService.recalculate({ source: 'test' }), { skipped: true });

  await models.JobLock.updateOne({ _id: popularityService.LOCK_NAME }, { $set: { expires_at: new Date(now.getTime() - 1000) } });
  const result = await popularityService.recalculate({ source: 'test' });
  assert.equal(result.skipped, false);
  assert.equal(await models.JobLock.countDocuments({ _id: popularityService.LOCK_NAME }), 0, 'released after the run');

  // Two runs started together: one runs, the other is skipped.
  const both = await Promise.all([popularityService.recalculate({ source: 'a' }), popularityService.recalculate({ source: 'b' })]);
  assert.equal(both.filter((r) => r.skipped).length, 1);
});

test('POST /admin/popularity/recalculate is for the super admin only', async () => {
  const admin = (role) =>
    models.Admin.create({
      name: `Pop ${role}`,
      email: `pop-${role}-${process.pid}@kitchenlink.test`,
      role,
      status: 'active',
      is_active: true,
    });
  const owner = await admin('super_admin');
  const analyst = await admin('analyst');
  const tokenFor = (a) => signToken({ sub: String(a._id), role: config.admin.jwtRole });

  assert.equal((await h.api('POST', '/admin/popularity/recalculate')).status, 401);
  assert.equal((await h.api('POST', '/admin/popularity/recalculate', { token: tokenFor(analyst) })).status, 403);
  const { vendor } = await h.createKitchen({ name: 'Not an admin' });
  assert.equal((await h.api('POST', '/admin/popularity/recalculate', { token: signToken({ sub: String(vendor._id), role: 'vendor' }) })).status, 403);

  const ok = await h.api('POST', '/admin/popularity/recalculate', { token: tokenFor(owner) });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.popularity.skipped, false);
  assert.equal(await models.AdminActionLog.countDocuments({ action: 'popularity.recalculate' }), 1);
});
