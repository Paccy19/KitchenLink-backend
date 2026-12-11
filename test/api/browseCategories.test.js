// Browsing kitchens by category: a kitchen is in "Bakery" when its main
// business type is bakery OR it has an ACTIVE bakery department. Main-type
// matches come first; each kitchen appears once; counts and paging come from
// the database query.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { start, stop, api, createKitchen } = require('../helpers/testServer');
const { Department } = require('../../src/models');
const { offeringsFor, parseBrowseCategory } = require('../../src/config/browseCategories');

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const names = (body) => body.vendors.map((v) => v.name);

const K = {};
before(async () => {
  await start();
  // Main type bakery.
  K.bakery = await createKitchen({ name: 'Real Bakery', vendor_type: 'bakery', rating: 3 });
  // Restaurant with an active bakery department: in Bakery through the department.
  K.restoBakery = await createKitchen({ name: 'Resto With Bakery', vendor_type: 'restaurant', rating: 5 });
  await Department.create({ vendor_id: K.restoBakery.vendor._id, name: 'Pastry counter', category: 'bakery' });
  await Department.create({ vendor_id: K.restoBakery.vendor._id, name: 'Kitchen', category: 'restaurant' });
  // Restaurant whose bakery department is switched off (and one removed): not in Bakery.
  K.offBakery = await createKitchen({ name: 'Resto Bakery Off', vendor_type: 'restaurant' });
  await Department.create({ vendor_id: K.offBakery.vendor._id, name: 'Old bakery', category: 'bakery', is_active: false });
  await Department.create({ vendor_id: K.offBakery.vendor._id, name: 'Gone bakery', category: 'bakery', deleted_at: new Date() });
  // Bakery that also has a bakery department: listed once, as a main-type match.
  K.doubleBakery = await createKitchen({ name: 'Double Bakery', vendor_type: 'bakery', rating: 4 });
  await Department.create({ vendor_id: K.doubleBakery.vendor._id, name: 'Breads', category: 'bakery' });
  // Café ↔ coffee; a department-only category (bar).
  K.cafe = await createKitchen({ name: 'Corner Cafe', vendor_type: 'cafe' });
  await Department.create({ vendor_id: K.cafe.vendor._id, name: 'Bar', category: 'bar' });
  // A home cook: a business type only, no browse category.
  K.homeCook = await createKitchen({ name: 'Home Cook Kitchen', vendor_type: 'home_cook' });
});
after(stop);

test('the mapping: one category per business type / department kind, no duplicates', () => {
  assert.deepEqual(offeringsFor('cafe', ['coffee', 'bakery', 'bakery']), ['coffee', 'bakery']);
  assert.deepEqual(offeringsFor('restaurant', ['restaurant', 'bar']), ['restaurant', 'bar']);
  assert.deepEqual(offeringsFor('home_cook', ['fast_food', 'catering', 'custom']), []);
  assert.deepEqual(offeringsFor('juice_drinks', []), ['juice_bar']);
  assert.equal(parseBrowseCategory('cafe').code, 'coffee', 'a business-type code means its category');
  assert.equal(parseBrowseCategory(undefined), null);
  assert.throws(() => parseBrowseCategory('pizza'), /not a kitchen category/);
});

test('?category=bakery: by main type, by active department only, never an inactive one, never twice', async () => {
  const body = ok(await api('GET', '/vendors?category=bakery&limit=20'));
  const list = names(body);
  assert.deepEqual(list.slice().sort(), ['Double Bakery', 'Real Bakery', 'Resto With Bakery']);
  assert.equal(new Set(list).size, list.length, 'no kitchen listed twice');
  assert.ok(!list.includes('Resto Bakery Off'), 'an inactive or removed department does not count');
  assert.equal(body.meta.total, 3, 'the count comes from the same query');
  assert.equal(body.meta.category, 'bakery');

  // Main-type matches first (by rating among them), then the department match.
  assert.deepEqual(list, ['Double Bakery', 'Real Bakery', 'Resto With Bakery']);
  const byName = Object.fromEntries(body.vendors.map((v) => [v.name, v]));
  assert.equal(byName['Real Bakery'].matched_by_department, false);
  assert.equal(byName['Double Bakery'].matched_by_department, false, 'type and department both match: a type match');
  assert.equal(byName['Resto With Bakery'].matched_by_department, true);
  assert.equal(byName['Resto With Bakery'].vendor_type, 'restaurant', 'vendor_type is unchanged');
  assert.deepEqual(byName['Resto With Bakery'].offerings, ['restaurant', 'bakery']);
  assert.deepEqual(byName['Double Bakery'].offerings, ['bakery']);
});

test('the website list (GET /home/vendors) filters by category the same way', async () => {
  const body = ok(await api('GET', '/home/vendors?category=bakery&limit=20'));
  assert.deepEqual(names(body), ['Double Bakery', 'Real Bakery', 'Resto With Bakery']);
  assert.equal(body.vendors[2].matched_by_department, true);
  assert.equal(body.meta.total, 3);
});

test('paging stays correct with department matches', async () => {
  const first = ok(await api('GET', '/vendors?category=bakery&limit=2&page=1'));
  const second = ok(await api('GET', '/vendors?category=bakery&limit=2&page=2'));
  assert.equal(first.meta.total, 3);
  assert.equal(second.meta.total, 3);
  assert.deepEqual([...names(first), ...names(second)], ['Double Bakery', 'Real Bakery', 'Resto With Bakery']);
});

test('cafe and coffee are one category; bar is department-only; unknown categories are refused', async () => {
  assert.deepEqual(names(ok(await api('GET', '/vendors?category=coffee'))), ['Corner Cafe']);
  assert.deepEqual(names(ok(await api('GET', '/vendors?category=cafe'))), ['Corner Cafe']);
  const bar = ok(await api('GET', '/vendors?category=bar'));
  assert.deepEqual(names(bar), ['Corner Cafe']);
  assert.equal(bar.vendors[0].matched_by_department, true);
  const bad = await api('GET', '/vendors?category=pizza');
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, 'VALIDATION_ERROR');
});

test('without ?category the list is unchanged (every kitchen), with offerings added', async () => {
  const body = ok(await api('GET', '/vendors?limit=20'));
  assert.equal(body.meta.total, 6);
  assert.equal(body.meta.category, null);
  assert.ok(body.vendors.every((v) => v.matched_by_department === false));
  const homeCook = body.vendors.find((v) => v.name === 'Home Cook Kitchen');
  assert.deepEqual(homeCook.offerings, [], 'home cook is a business type only');
  assert.equal(homeCook.vendor_type, 'home_cook');
  // Same order as before the change: live first, then rating, then name.
  const byRating = ok(await api('GET', '/vendors?limit=20&sort=rating'));
  assert.equal(byRating.vendors[0].name, 'Resto With Bakery');
});

test('the vendor page carries offerings from its active departments', async () => {
  const resto = ok(await api('GET', `/vendors/${K.restoBakery.vendor._id}`));
  assert.deepEqual(resto.offerings, ['restaurant', 'bakery']);
  assert.equal(resto.vendor_type, 'restaurant');
  const off = ok(await api('GET', `/vendors/${K.offBakery.vendor._id}`));
  assert.deepEqual(off.offerings, ['restaurant'], 'an inactive department is not an offering');
});

test('GET /vendors/categories: counts per category, each kitchen once, empty ones left out', async () => {
  const { categories } = ok(await api('GET', '/vendors/categories'));
  const counts = Object.fromEntries(categories.map((c) => [c.code, c.vendor_count]));
  assert.deepEqual(counts, { restaurant: 2, coffee: 1, bakery: 3, bar: 1 });
  assert.ok(!('juice_bar' in counts) && !('desserts' in counts), 'categories with no kitchen are left out');
  assert.equal(categories.find((c) => c.code === 'bar').label, 'Bar');
});
