// Marketplace catalogue: one global category tree for every shop's products.
// - The starting categories and attributes load once into an empty database.
// - Administrators add, move, reorder and switch off categories (any depth),
//   manage reusable attributes and give a category its template, which its
//   subcategories inherit, override or switch off.
// - Customers browse the active tree and see each category's filters.
// - Shops read the tree and a category's fields, and ask for a missing category.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let catalog;
let adminToken;
let vendorToken;
let vendorId;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const as = (token) => (method, path, body) => h.api(method, path, { token, body });

before(async () => {
  await h.start();
  models = require('../../src/models');
  catalog = require('../../src/services/marketCatalogService');
  const { hashPassword } = require('../../src/utils/password');
  const { signToken } = require('../../src/utils/jwt');
  const email = `cat-admin-${process.pid}@kitchenlink.test`;
  await models.Admin.create({ name: 'Cat Admin', email, password_hash: await hashPassword('Admin-Password-2026!'), role: 'super_admin', status: 'active', is_active: true, two_factor_enabled: false, uses_default_password: false });
  adminToken = ok(await h.api('POST', '/admin/auth/login', { body: { email, password: 'Admin-Password-2026!' } })).token;
  require('../../src/services/approvalSettingsService').setForTests(false);
  const created = ok(await h.api('POST', '/vendor/auth/register', { body: {
    service: 'shop', name: 'Kimironko Gadgets', vendor_type: 'electronics', owner_name: 'Aline U', phone: `+25073${String(process.pid % 10000).padStart(4, '0')}001`,
    description: 'Phones and accessories.', location: { address: 'KG 11 Ave', neighborhood: 'Kimironko', latitude: -1.95, longitude: 30.12 },
    operating_hours: [{ day: 'monday', open_time: '08:00', close_time: '20:00' }],
    payment_information: { payout_method: 'bank_transfer', account_name: 'Aline', account_number: '000111222', bank_name: 'BK' },
    verification_documents: [{ label: 'ID', url: 'https://example.com/id.pdf' }],
  } }), 201);
  vendorId = created.vendor.id;
  vendorToken = signToken({ sub: vendorId, role: 'vendor' });
});

after(async () => {
  require('../../src/services/approvalSettingsService').setForTests(true);
  await h.stop();
});

test('the starting catalogue loads once, and only into an empty database', async () => {
  const first = await catalog.ensureSeed();
  assert.ok(first.attributes >= 40 && first.categories > 150, JSON.stringify(first));
  const again = await catalog.ensureSeed();
  assert.deepEqual(again, { attributes: 0, categories: 0 }, 'never loads twice');

  const tree = ok(await h.api('GET', '/marketplace/categories')).categories;
  assert.equal(tree.length, 18);
  const electronics = tree.find((c) => c.slug === 'electronics-and-technology');
  assert.ok(electronics.children.some((c) => c.name === 'Phones and Accessories'));
  assert.ok(tree.some((c) => c.name === 'Food, Groceries & Beverages'), 'groceries use the same tree');
  assert.equal(electronics.product_count, 0);
});

test('a subcategory inherits its parent template and adds its own', async () => {
  const phones = ok(await h.api('GET', '/marketplace/categories/phones-and-accessories'));
  assert.deepEqual(phones.breadcrumb.map((b) => b.slug), ['electronics-and-technology']);
  const slugs = phones.specifications.map((s) => s.attribute.slug);
  assert.ok(slugs.includes('brand'), 'brand comes from Electronics');
  assert.ok(slugs.includes('storage') && slugs.includes('operating-system'));
  const filterSlugs = phones.filters.map((f) => f.slug);
  assert.ok(filterSlugs.includes('brand') && filterSlugs.includes('storage'), JSON.stringify(filterSlugs));

  const template = ok(await as(vendorToken)('GET', `/vendor/store/market-categories/${phones.category.id}/template`));
  const brand = template.attributes.find((e) => e.attribute.slug === 'brand');
  assert.equal(brand.required, true);
  assert.equal(brand.inherited, true);
  assert.equal(template.attributes.find((e) => e.attribute.slug === 'storage').role, 'variation');
});

test('administrators build the tree: create, nest, move, reorder, switch off', async () => {
  const admin = as(adminToken);
  const root = ok(await admin('POST', '/admin/marketplace/categories', { name: 'Solar & Energy', description: 'Solar panels and batteries' }), 201).category;
  assert.equal(root.slug, 'solar-and-energy');
  assert.equal(root.depth, 0);
  const panels = ok(await admin('POST', '/admin/marketplace/categories', { name: 'Solar Panels', parent_id: root.id }), 201).category;
  const kits = ok(await admin('POST', '/admin/marketplace/categories', { name: 'Home Kits', parent_id: panels.id }), 201).category;
  assert.equal(kits.depth, 2, 'any depth');

  // No category inside itself or its own subcategory.
  const loop = await admin('PATCH', `/admin/marketplace/categories/${root.id}`, { parent_id: kits.id });
  assert.equal(loop.status, 400);

  // Moving one moves everything under it.
  const electronics = (await models.MarketCategory.findOne({ slug: 'electronics-and-technology' }).lean())._id;
  ok(await admin('PATCH', `/admin/marketplace/categories/${panels.id}`, { parent_id: String(electronics) }));
  const movedKits = await models.MarketCategory.findById(kits.id).lean();
  assert.deepEqual(movedKits.path.map(String), [String(electronics), panels.id]);
  assert.equal(movedKits.depth, 2);

  // Reorder siblings; a mixed list is refused.
  const other = ok(await admin('POST', '/admin/marketplace/categories', { name: 'Batteries', parent_id: String(electronics) }), 201).category;
  ok(await admin('PATCH', '/admin/marketplace/categories/reorder', { parent_id: String(electronics), ids: [other.id, panels.id] }));
  assert.equal((await models.MarketCategory.findById(other.id).lean()).sort_order, 0);
  assert.equal((await admin('PATCH', '/admin/marketplace/categories/reorder', { parent_id: String(electronics), ids: [other.id, kits.id] })).status, 400);

  // Switched off: gone for customers (with everything under it), still there for admins.
  ok(await admin('PATCH', `/admin/marketplace/categories/${panels.id}`, { status: 'inactive' }));
  assert.equal((await h.api('GET', '/marketplace/categories/home-kits')).status, 404);
  const pub = ok(await h.api('GET', '/marketplace/categories')).categories;
  const pubElectronics = pub.find((c) => c.slug === 'electronics-and-technology');
  assert.equal(pubElectronics.children.some((c) => c.id === panels.id), false);
  const all = ok(await admin('GET', '/admin/marketplace/categories')).categories;
  assert.ok(all.find((c) => c.slug === 'electronics-and-technology').children.some((c) => c.id === panels.id && c.status === 'inactive'));

  // Not for shops or customers.
  assert.equal((await as(vendorToken)('POST', '/admin/marketplace/categories', { name: 'X' })).status, 403);
  const logged = await models.AdminActionLog.countDocuments({ action: 'market_category.create' });
  assert.ok(logged >= 3, 'changes are in the admin log');
});

test('attributes: types are checked, values are validated, options in use are kept', async () => {
  const admin = as(adminToken);
  assert.equal((await admin('POST', '/admin/marketplace/attributes', { name: 'Panel type', type: 'select' })).status, 400, 'a list needs options');
  const wattage = ok(await admin('POST', '/admin/marketplace/attributes', { name: 'Wattage', type: 'measurement', units: ['W', 'kW'], filterable: true, variation_eligible: true }), 201).attribute;
  const panelType = ok(await admin('POST', '/admin/marketplace/attributes', { name: 'Panel type', type: 'select', options: ['Mono', 'Poly', 'Thin film'], filterable: true }), 201).attribute;
  assert.equal((await admin('PATCH', `/admin/marketplace/attributes/${panelType.id}`, { type: 'text' })).status, 409, 'type is fixed once made');
  const drop = await admin('PATCH', `/admin/marketplace/attributes/${panelType.id}`, { options: ['Mono', 'Poly'] });
  assert.equal(drop.status, 409);
  assert.equal(drop.body.error.code, 'OPTION_IN_USE');
  assert.deepEqual(drop.body.error.details, { removed: ['Thin film'] });
  ok(await admin('PATCH', `/admin/marketplace/attributes/${panelType.id}`, { options: ['Mono', 'Poly'], allow_removing_options: true }));

  const attr = await models.MarketAttribute.findById(wattage.id).lean();
  assert.deepEqual(catalog.checkValue(attr, { value: '300', unit: 'W' }), { value: 300, unit: 'W' });
  assert.throws(() => catalog.checkValue(attr, { value: 300, unit: 'volts' }), /unit/);
  assert.equal(catalog.displayValue(attr, { value: 300, unit: 'W' }), '300 W');
  const pt = await models.MarketAttribute.findById(panelType.id).lean();
  assert.equal(catalog.checkValue(pt, 'mono'), 'Mono', 'matches the list without caring about case');
  assert.throws(() => catalog.checkValue(pt, 'Thin film'));
  const colour = await models.MarketAttribute.findOne({ slug: 'colour' }).lean();
  assert.deepEqual(catalog.checkValue({ ...colour, type: 'multi_select' }, ['Black', 'white']), ['Black', 'White']);
});

test('templates: override and switch off what a parent gives; version goes up', async () => {
  const admin = as(adminToken);
  const fashion = await models.MarketCategory.findOne({ slug: 'shoes-and-footwear' }).lean();
  const shoes = await models.MarketCategory.findOne({ parent_id: fashion._id, name: 'Sneakers' }).lean();
  assert.ok(shoes, 'Shoes has a Sneakers subcategory');
  const before = ok(await admin('GET', `/admin/marketplace/categories/${shoes._id}/template`));
  const size = await models.MarketAttribute.findOne({ slug: 'size' }).lean();
  const gender = await models.MarketAttribute.findOne({ slug: 'gender' }).lean();
  const engraving = await models.MarketAttribute.findOne({ slug: 'engraving' }).lean();
  const brand = await models.MarketAttribute.findOne({ slug: 'brand' }).lean();
  assert.ok(before.attributes.some((e) => e.attribute.slug === 'gender' && e.inherited), 'gender comes from Shoes & Footwear');

  // A customisation attribute can only be used as customisation; a non-variation one never as an option.
  assert.equal((await admin('PUT', `/admin/marketplace/categories/${shoes._id}/template`, { attributes: [{ attribute_id: String(engraving._id), role: 'spec' }] })).status, 400);
  assert.equal((await admin('PUT', `/admin/marketplace/categories/${shoes._id}/template`, { attributes: [{ attribute_id: String(brand._id), role: 'variation' }] })).status, 400);

  const own = before.attributes.filter((e) => e.own).map((e) => ({ attribute_id: e.attribute.id, role: e.role, required: e.required }));
  const saved = ok(await admin('PUT', `/admin/marketplace/categories/${shoes._id}/template`, { attributes: [
    ...own.filter((e) => e.attribute_id !== String(gender._id)),
    { attribute_id: String(gender._id), disabled: true },
    { attribute_id: String(brand._id), required: false, default_value: 'Bata' },
  ] }));
  assert.equal(saved.category.template_version, before.category.template_version + 1);
  const vendorView = ok(await as(vendorToken)('GET', `/vendor/store/market-categories/${shoes._id}/template`)).attributes;
  assert.equal(vendorView.some((e) => e.attribute.slug === 'gender'), false, 'switched off here');
  const brandEntry = vendorView.find((e) => e.attribute.slug === 'brand');
  assert.equal(brandEntry.required, false, 'overridden here');
  assert.equal(brandEntry.default_value, 'Bata');
  // The parent is unchanged.
  const parentView = ok(await as(vendorToken)('GET', `/vendor/store/market-categories/${fashion._id}/template`)).attributes;
  assert.ok(parentView.some((e) => e.attribute.slug === 'gender'));
  assert.ok(size, 'size exists');
});

test('a shop asks for a category; the admin approves, maps, asks or declines', async () => {
  const shop = as(vendorToken);
  const admin = as(adminToken);
  const electronics = await models.MarketCategory.findOne({ slug: 'electronics-and-technology' }).lean();
  const asked = ok(await shop('POST', '/vendor/store/category-requests', { name: 'Drones', parent_id: String(electronics._id), reason: 'We sell camera drones' }), 201).request;
  assert.equal(asked.status, 'pending');
  assert.equal((await shop('POST', '/vendor/store/category-requests', { name: 'drones' })).status, 409, 'no duplicate while waiting');
  const second = ok(await shop('POST', '/vendor/store/category-requests', { name: 'Phone cases' }), 201).request;
  const third = ok(await shop('POST', '/vendor/store/category-requests', { name: 'Gizmos' }), 201).request;
  const fourth = ok(await shop('POST', '/vendor/store/category-requests', { name: 'Odd things' }), 201).request;

  const list = ok(await admin('GET', '/admin/marketplace/category-requests?status=pending')).requests;
  assert.ok(list.some((r) => r.id === asked.id && r.shop.name === 'Kimironko Gadgets' && r.parent.name === electronics.name));

  const approved = ok(await admin('POST', `/admin/marketplace/category-requests/${asked.id}/review`, { action: 'approve' })).request;
  assert.equal(approved.status, 'approved');
  assert.equal(approved.category.name, 'Drones');
  const drones = await models.MarketCategory.findById(approved.category.id).lean();
  assert.equal(String(drones.parent_id), String(electronics._id));
  assert.equal((await admin('POST', `/admin/marketplace/category-requests/${asked.id}/review`, { action: 'reject', note: 'x' })).status, 409, 'answered once');

  const phones = await models.MarketCategory.findOne({ slug: 'phones-and-accessories' }).lean();
  const mapped = ok(await admin('POST', `/admin/marketplace/category-requests/${second.id}/review`, { action: 'map', category_id: String(phones._id) })).request;
  assert.equal(mapped.category.slug, 'phones-and-accessories');
  assert.equal((await admin('POST', `/admin/marketplace/category-requests/${third.id}/review`, { action: 'clarify' })).status, 400, 'a question needs words');
  ok(await admin('POST', `/admin/marketplace/category-requests/${third.id}/review`, { action: 'clarify', note: 'What are gizmos?' }));
  ok(await admin('POST', `/admin/marketplace/category-requests/${fourth.id}/review`, { action: 'reject', note: 'Too vague' }));

  const mine = ok(await shop('GET', '/vendor/store/category-requests')).requests;
  assert.deepEqual(Object.fromEntries(mine.map((r) => [r.name, r.status])), { Drones: 'approved', 'Phone cases': 'mapped', Gizmos: 'clarify', 'Odd things': 'rejected' });
  assert.equal(mine.find((r) => r.name === 'Gizmos').admin_note, 'What are gizmos?');
  await require('../../src/utils/background').drain();
  const note = await models.Notification.findOne({ vendor_id: vendorId, title: 'Category added' }).lean();
  assert.ok(note, 'the shop is told');
});

test('a shop puts a product in a category: specs, real option combinations, customer fields', async () => {
  const shop = as(vendorToken);
  await models.Vendor.updateOne({ _id: vendorId }, { $set: { is_open: true } });
  const phones = await models.MarketCategory.findOne({ slug: 'phones-and-accessories' }).lean();
  const base = { name: 'Galaxy A15', unit: 'piece', unit_amount: 1, market_category_id: String(phones._id) };

  // Unknown fields and values off the list are refused; required ones before publishing.
  assert.equal((await shop('POST', '/vendor/store/products', { ...base, specs: { horsepower: 5 } })).status, 400);
  assert.equal((await shop('POST', '/vendor/store/products', { ...base, specs: { 'operating-system': 'Symbian' } })).status, 400);
  const noBrand = await shop('POST', '/vendor/store/products', { ...base, status: 'published', price_rwf: 150000 });
  assert.equal(noBrand.status, 400);
  assert.ok(noBrand.body.error.details['specs.brand']);
  // Without a category nothing changes (and specs need one).
  assert.equal((await shop('POST', '/vendor/store/products', { name: 'Cable', price_rwf: 2000, specs: { brand: 'Anker' } })).status, 400);
  const plainProduct = ok(await shop('POST', '/vendor/store/products', { name: 'Cable', price_rwf: 2000 }), 201);
  assert.equal('market_category_id' in plainProduct, false, 'older-style products have no catalogue keys');
  assert.equal('specs' in (await models.Product.findById(plainProduct.id).lean()), false);

  // Options: only the template's buying options, the same choices on each, no repeats.
  const variant = (name, attributes, price_rwf, stock = 3) => ({ name, attributes, price_rwf, stock });
  const wrongKey = await shop('POST', '/vendor/store/products', { ...base, specs: { brand: 'Samsung' }, variants: [variant('Big', { size: 'L' }, 1000)] });
  assert.equal(wrongKey.status, 400);
  const uneven = await shop('POST', '/vendor/store/products', { ...base, specs: { brand: 'Samsung' }, variants: [variant('128', { storage: '128GB', colour: 'Black' }, 150000), variant('256', { storage: '256GB' }, 180000)] });
  assert.equal(uneven.status, 400);
  const twice = await shop('POST', '/vendor/store/products', { ...base, specs: { brand: 'Samsung' }, variants: [variant('a', { storage: '128GB', colour: 'Black' }, 150000), variant('b', { storage: '128gb', colour: 'black' }, 150000)] });
  assert.equal(twice.status, 400);

  const created = ok(await shop('POST', '/vendor/store/products', {
    ...base,
    status: 'published',
    specs: { brand: 'Samsung', 'operating-system': 'android', 'screen-size': { value: 6.5, unit: 'inches' }, model: '' },
    variants: [
      variant('128GB / Black', { storage: '128gb', colour: 'black' }, 150000),
      variant('256GB / Black', { storage: '256GB', colour: 'Black' }, 180000, 0),
      { ...variant('128GB / Blue', { storage: '128GB', colour: 'Blue' }, 152000), image_url: 'https://example.com/blue.jpg' },
    ],
  }), 201);
  assert.equal(created.market_category_id, String(phones._id));
  assert.deepEqual(created.specs, { brand: 'Samsung', 'operating-system': 'Android', 'screen-size': { value: 6.5, unit: 'inches' } });
  assert.deepEqual(created.variants[0].attributes, { storage: '128GB', colour: 'Black' }, 'stored as the list spells them');
  assert.equal(created.variants[2].image_url, 'https://example.com/blue.jpg');
  assert.equal('image_url' in created.variants[0], false);

  // The product page: breadcrumb, readable specs, options in list order.
  const page = ok(await h.api('GET', `/vendors/${vendorId}/store/products/${created.id}`));
  assert.deepEqual(page.catalog.breadcrumb.map((b) => b.slug), ['electronics-and-technology', 'phones-and-accessories']);
  assert.ok(page.catalog.specifications.some((s) => s.slug === 'screen-size' && s.display === '6.5 inches'));
  const storage = page.catalog.options.find((o) => o.slug === 'storage');
  assert.deepEqual(storage.values.map((v) => v.value), ['128GB', '256GB']);
  assert.deepEqual(page.catalog.options.find((o) => o.slug === 'colour').values.map((v) => v.value), ['Black', 'Blue']);
  assert.equal(page.variants.find((v) => v.name === '256GB / Black').in_stock, false, 'a sold-out combination is shown as such');
  assert.equal(page.variants.some((v) => v.attributes.storage === '256GB' && v.attributes.colour === 'Blue'), false, 'no made-up combinations');

  // Counts show in the tree.
  const tree = ok(await h.api('GET', '/marketplace/categories')).categories;
  assert.equal(tree.find((c) => c.slug === 'electronics-and-technology').product_count, 1);

  // A field the template adds later does not block other edits.
  const admin = as(adminToken);
  const own = ok(await admin('GET', `/admin/marketplace/categories/${phones._id}/template`)).attributes.filter((e) => e.own).map((e) => ({ attribute_id: e.attribute.id, role: e.role, required: e.required }));
  const battery = await models.MarketAttribute.findOne({ slug: 'battery' }).lean();
  ok(await admin('PUT', `/admin/marketplace/categories/${phones._id}/template`, { attributes: [...own.filter((e) => e.attribute_id !== String(battery._id)), { attribute_id: String(battery._id), role: 'spec', required: true }] }));
  ok(await shop('PATCH', `/vendor/store/products/${created.id}`, { price_rwf: 149000 }));
  assert.equal((await shop('PATCH', `/vendor/store/products/${created.id}`, { specs: { brand: 'Samsung' } })).status, 400, 'asked once its specs are edited');

  // Customer fields: only ones the category allows.
  const jewelry = await models.MarketCategory.findOne({ slug: 'jewelry' }).lean();
  assert.equal((await shop('POST', '/vendor/store/products', { name: 'Ring', price_rwf: 30000, market_category_id: String(jewelry._id), customizations: ['gift-message'] })).status, 400);
  const ring = ok(await shop('POST', '/vendor/store/products', { name: 'Silver ring', price_rwf: 30000, status: 'published', market_category_id: String(jewelry._id), specs: { brand: 'Inzozi' }, customizations: ['engraving'] }), 201);
  const ringPage = ok(await h.api('GET', `/vendors/${vendorId}/store/products/${ring.id}`));
  assert.deepEqual(ringPage.catalog.customizations.map((c) => [c.slug, c.max_length]), [['engraving', 40]]);
  const stored = await models.Product.findById(ring.id).lean();
  assert.deepEqual(await catalog.checkCustomization(stored, { engraving: '  Aline & Eric ' }), { engraving: 'Aline & Eric' });
  await assert.rejects(catalog.checkCustomization(stored, { engraving: 'x'.repeat(41) }), /at most 40/);
  await assert.rejects(catalog.checkCustomization(stored, { colour: 'Red' }), /not asked/);
  await assert.rejects(catalog.checkCustomization(await models.Product.findById(plainProduct.id).lean(), { engraving: 'x' }), /nothing to fill in/);

  // Moving it out of the catalogue clears its catalogue fields.
  const cleared = ok(await shop('PATCH', `/vendor/store/products/${ring.id}`, { market_category_id: null }));
  assert.equal('market_category_id' in cleared, false);
});

test('customers buy a chosen combination with what they typed in; the order keeps it', async () => {
  const shop = as(vendorToken);
  await models.Vendor.updateOne({ _id: vendorId }, { $set: { is_open: true } });
  const jewelry = await models.MarketCategory.findOne({ slug: 'jewelry' }).lean();
  const ring = ok(await shop('POST', '/vendor/store/products', {
    name: 'Gold band', status: 'published', market_category_id: String(jewelry._id), specs: { brand: 'Inzozi' }, customizations: ['engraving'],
    variants: [{ name: 'Gold', attributes: { colour: 'Gold' }, price_rwf: 45000, stock: 2 }, { name: 'Silver', attributes: { colour: 'Silver' }, price_rwf: 30000, stock: 0 }],
  }), 201);
  const gold = ring.variants.find((v) => v.name === 'Gold');
  const customer = await h.createCustomer('Ring Buyer');
  const cart = (body) => h.api('POST', '/cart', { token: customer.token, body });

  assert.equal((await cart({ product_id: ring.id, variant_id: gold.id, customization: { engraving: 'x'.repeat(41) } })).status, 400);
  assert.equal((await cart({ product_id: ring.id, variant_id: gold.id, customization: { 'gift-message': 'hi' } })).status, 400);
  const silver = ring.variants.find((v) => v.name === 'Silver');
  assert.equal((await cart({ product_id: ring.id, variant_id: silver.id })).status, 409, 'a sold-out combination cannot go in the cart');
  const inCart = ok(await cart({ product_id: ring.id, variant_id: gold.id, quantity: 1, customization: { engraving: 'A & E 2026' } }));
  const line = (inCart.items || inCart.cart?.items || []).find((i) => i.product_id === ring.id);
  assert.deepEqual(line.customization, { engraving: 'A & E 2026' });
  assert.equal(line.price_rwf, 45000, 'the server prices the chosen option');

  const order = ok(await h.api('POST', '/orders/checkout', { token: customer.token, body: { service: 'grocery', fulfillment: 'pickup', ...h.MOBILE_MONEY } }));
  const stored = await models.Order.findById(order.id).lean();
  const item = stored.items.find((i) => String(i.product_id) === ring.id);
  assert.equal(item.variant_name, 'Gold');
  assert.deepEqual(item.customization, { engraving: 'A & E 2026' });
  assert.match(item.name, /Gold band \(Gold\) — "A & E 2026"/);
  assert.equal((await models.Product.findById(ring.id).lean()).variants.find((v) => v.name === 'Gold').stock, 1, 'stock taken for that combination only');
  const seen = ok(await h.api('GET', `/orders/${order.id}`, { token: customer.token }));
  const seenItem = (seen.order || seen).items.find((i) => i.product_id === ring.id);
  assert.deepEqual(seenItem.customization, { engraving: 'A & E 2026' });

  // An ordinary store product line has no customization key.
  const plain = ok(await shop('POST', '/vendor/store/products', { name: 'Ring box', price_rwf: 3000, stock: 5, status: 'published' }), 201);
  const again = ok(await cart({ product_id: plain.id, quantity: 1 }));
  assert.equal('customization' in (again.items || again.cart?.items).find((i) => i.product_id === plain.id), false);
});

test('customers filter a category by its attributes and search by model and SKU', async () => {
  const shop = as(vendorToken);
  const laptops = await models.MarketCategory.findOne({ slug: 'laptops-and-computers' }).lean();
  const mk = (name, brand, variants, extra = {}) => shop('POST', '/vendor/store/products', { name, status: 'published', market_category_id: String(laptops._id), specs: { brand, ...extra }, variants });
  ok(await mk('ThinkPad E14', 'Lenovo', [{ name: '8GB', attributes: { ram: '8GB' }, price_rwf: 700000, stock: 2, sku: 'TP-E14-8' }, { name: '16GB', attributes: { ram: '16GB' }, price_rwf: 820000, stock: 1 }], { model: 'E14 Gen 5' }), 201);
  ok(await mk('IdeaPad 3', 'Lenovo', [{ name: '8GB', attributes: { ram: '8GB' }, price_rwf: 450000, stock: 2 }]), 201);
  ok(await mk('MacBook Air', 'Apple', [{ name: '16GB', attributes: { ram: '16GB' }, price_rwf: 1500000, stock: 2 }], { 'screen-size': { value: 13.6, unit: 'inches' } }), 201);

  const list = async (qs) => ok(await h.api('GET', `/marketplace/products?${qs}`));
  const names = (r) => r.products.map((p) => p.name).sort();

  // The whole branch: a parent category includes its subcategories.
  const electronics = await list('market_category=electronics-and-technology&limit=60');
  assert.ok(['ThinkPad E14', 'IdeaPad 3', 'MacBook Air', 'Galaxy A15'].every((n) => names(electronics).includes(n)), JSON.stringify(names(electronics)));

  const lenovo = await list('market_category=laptops-and-computers&filter_brand=lenovo');
  assert.deepEqual(names(lenovo), ['IdeaPad 3', 'ThinkPad E14']);
  assert.equal(lenovo.category.slug, 'laptops-and-computers');
  const ram = lenovo.filters.find((f) => f.slug === 'ram');
  assert.deepEqual(ram.options.filter((o) => o.count).map((o) => [o.value, o.count]), [['8GB', 2], ['16GB', 1]]);

  // An option filter matches products that have that option available.
  assert.deepEqual(names(await list('market_category=laptops-and-computers&filter_ram=16GB')), ['MacBook Air', 'ThinkPad E14']);
  assert.deepEqual(names(await list('market_category=laptops-and-computers&filter_ram=16GB&filter_brand=Apple')), ['MacBook Air']);
  assert.deepEqual(names(await list('market_category=laptops-and-computers&filter_screen-size_min=13&filter_screen-size_max=14')), ['MacBook Air']);
  assert.equal((await h.api('GET', '/marketplace/products?filter_horsepower=5')).status, 400);
  assert.equal((await h.api('GET', '/marketplace/products?market_category=nowhere')).status, 404);

  // Search: model and SKU too.
  assert.deepEqual(names(await list('q=Gen 5')), ['ThinkPad E14']);
  assert.deepEqual(names(await list('q=TP-E14')), ['ThinkPad E14']);
  // Without any of this the list answers as before (no category or filters keys).
  const plain = await list('q=thinkpad');
  assert.equal('filters' in plain, false);
  assert.deepEqual(names(await list('q=thinkpad&sort=popular')), ['ThinkPad E14']);
  assert.equal((await h.api('GET', '/marketplace/products?sort=cheapest')).status, 400);
});
