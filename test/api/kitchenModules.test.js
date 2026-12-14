// Optional kitchen modules end to end (KITCHEN_MODULES.md): turning modules
// on and off (and what that never deletes), the platform's controls, the
// product store (stock never oversold or taken twice), programmes and cohorts
// (capacity under concurrent approvals), and the preview-first reports
// (exports match the preview; kitchens never see each other's numbers).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const { start, stop, api, createKitchen, createCustomer, baseUrl } = require('../helpers/testServer');
const { signToken } = require('../../src/utils/jwt');
const config = require('../../src/config');
const models = require('../../src/models');
const moduleService = require('../../src/services/kitchen/moduleService');

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const code = (res) => res.body?.error?.code;
const key = (label) => `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`.padEnd(16, 'x');
const tokenFor = (vendor, staffId) => signToken({ sub: String(vendor._id), role: 'vendor', ...(staffId ? { staff_id: String(staffId) } : {}) });

let A; // the coffee shop
let B; // a plain restaurant
let ownerA;
let ownerB;
let admin;
let phone = 788700000;

async function employee(K, owner, permissions, name) {
  phone += 1;
  const role = ok(await api('POST', '/vendor/roles', { token: owner, body: { name: `${name} ${phone}`, permissions } }), 201);
  const staff = ok(await api('POST', '/vendor/staff', { token: owner, body: { name, phone: `0${phone}`, role_ids: [role.id] } }), 201);
  return tokenFor(K.vendor, staff.id);
}

async function download(path, token) {
  const res = await fetch(`${baseUrl()}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, type: res.headers.get('content-type'), body: Buffer.from(await res.arrayBuffer()) };
}

before(async () => {
  await start();
  A = await createKitchen({ name: 'Bean Lab', dishes: [{ name: 'Latte', price_rwf: 2500 }] });
  B = await createKitchen({ name: 'Plain Grill', dishes: [{ name: 'Brochette', price_rwf: 3000 }] });
  ownerA = tokenFor(A.vendor);
  ownerB = tokenFor(B.vendor);
  const doc = await models.Admin.create({ name: 'Platform', email: `platform.${process.pid}@kitchenlink.test`, role: 'super_admin', status: 'active', is_active: true });
  admin = signToken({ sub: String(doc._id), role: config.admin.jwtRole });
});
after(stop);

/* ------------------------------------------------------------ modules */

test('new modules start off, existing features are untouched, and only administrators switch them', async () => {
  const list = ok(await api('GET', '/vendor/modules', { token: ownerA }));
  const byKey = Object.fromEntries(list.modules.map((m) => [m.key, m]));
  assert.equal(byKey.store.active, false);
  assert.equal(byKey.programmes.active, false);
  assert.equal(byKey.advanced_reports.active, true, 'advanced reports are on by default');
  assert.ok(list.core.includes('Reservations'), 'existing features are listed as part of every kitchen');

  // A disabled module refuses direct API calls (not just hidden buttons).
  const refused = await api('GET', '/vendor/store/products', { token: ownerA });
  assert.equal(refused.status, 403);
  assert.equal(code(refused), 'MODULE_DISABLED');
  assert.equal(code(await api('GET', `/vendors/${A.vendor._id}/store`)), 'MODULE_DISABLED');

  // Staff can read the modules (to build their menu) but not change them.
  const clerk = await employee(A, ownerA, ['store.view'], 'Clerk');
  ok(await api('GET', '/vendor/modules', { token: clerk }));
  assert.equal((await api('PUT', '/vendor/modules/store', { token: clerk, body: { enabled: true } })).status, 403);

  ok(await api('PUT', '/vendor/modules/store', { token: ownerA, body: { enabled: true } }));
  ok(await api('PUT', '/vendor/modules/programmes', { token: ownerA, body: { enabled: true } }));
  assert.equal(code(await api('PUT', '/vendor/modules/programmes', { token: ownerA, body: { settings: { one_active_cohort: 'yes' } } })), 'VALIDATION_ERROR');
  assert.equal((await api('PUT', '/vendor/modules/nope', { token: ownerA, body: { enabled: true } })).status, 404);

  // The other kitchen is independent.
  const other = ok(await api('GET', '/vendor/modules', { token: ownerB }));
  // Big events and advanced reports are on by default.
  assert.deepEqual(other.active, ['big_events', 'advanced_reports']);
  assert.equal(code(await api('GET', '/vendor/store/products', { token: ownerB })), 'MODULE_DISABLED');

  // Modules unlock nothing by themselves: the clerk still needs store permissions to add a product.
  assert.equal((await api('POST', '/vendor/store/products', { token: clerk, body: { name: 'X', price_rwf: 1 } })).status, 403);
  const audit = ok(await api('GET', '/vendor/activity', { token: ownerA }));
  assert.ok((audit.activity || audit.items || []).some((a) => a.action === 'module.on'), 'turning a module on is in the audit log');
});

test('module requirements are checked, never switched silently', () => {
  const modules = [
    { key: 'base', label: 'Base', requires: [], default_on: false },
    { key: 'extra', label: 'Extra', requires: ['base'], default_on: false },
  ];
  const off = { base: { available: true, active: false }, extra: { available: true, active: false } };
  assert.equal(moduleService.checkChange(off, 'extra', true, modules).code, 'MODULE_REQUIRES');
  const on = { base: { available: true, active: true }, extra: { available: true, active: true } };
  assert.equal(moduleService.checkChange(on, 'base', false, modules).code, 'MODULE_IN_USE');
  assert.equal(moduleService.checkChange(on, 'extra', false, modules), null);
  assert.equal(moduleService.checkChange({ base: { available: false, active: false } }, 'base', true, modules).code, 'MODULE_UNAVAILABLE');
});

test('the platform restricts a module for one kitchen or for everyone; kitchens see counts only', async () => {
  assert.equal((await api('GET', '/admin/modules', { token: ownerA })).status, 403, 'a kitchen is not a platform administrator');
  const overview = ok(await api('GET', '/admin/modules', { token: admin }));
  assert.ok(overview.modules.find((m) => m.key === 'store').kitchens_using >= 1);
  ok(await api('PUT', `/admin/modules/vendors/${B.vendor._id}/store`, { token: admin, body: { allowed: false } }));
  const refused = await api('PUT', '/vendor/modules/store', { token: ownerB, body: { enabled: true } });
  assert.equal(code(refused), 'MODULE_UNAVAILABLE');
  ok(await api('PUT', `/admin/modules/vendors/${B.vendor._id}/store`, { token: admin, body: { allowed: true } }));
  const view = ok(await api('GET', `/admin/modules/vendors/${B.vendor._id}`, { token: admin }));
  assert.deepEqual(view.history.map((h) => h.action), ['allowed', 'restricted']);
  // Off for the whole platform, then back.
  ok(await api('PUT', '/admin/modules/programmes', { token: admin, body: { available: false } }));
  assert.equal(code(await api('GET', '/vendor/programmes', { token: ownerA })), 'MODULE_DISABLED');
  ok(await api('PUT', '/admin/modules/programmes', { token: admin, body: { available: true } }));
  ok(await api('GET', '/vendor/programmes', { token: ownerA }));
});

/* ------------------------------------------------------------ store */

let machine; // a product with variants
let beans; // a simple product
let customer;

test('products: categories, variants, stock adjustments, storefront', async () => {
  const cat = ok(await api('POST', '/vendor/store/categories', { token: ownerA, body: { name: 'Coffee machines' } }), 201);
  assert.equal(code(await api('POST', '/vendor/store/categories', { token: ownerA, body: { name: 'coffee MACHINES' } })), 'CATEGORY_EXISTS');
  machine = ok(await api('POST', '/vendor/store/products', {
    token: ownerA,
    body: {
      name: 'Espresso Pro', category_id: cat.id, price_rwf: 900000, brand: 'Lelit', status: 'published', is_featured: true,
      variants: [{ name: 'Silver', sku: 'EP-S', price_rwf: 900000, stock: 2 }, { name: 'Black', sku: 'EP-B', price_rwf: 950000, stock: 1 }],
    },
  }), 201);
  assert.equal(machine.stock, 3);
  assert.deepEqual(machine.price_range, { from: 900000, to: 950000 });
  beans = ok(await api('POST', '/vendor/store/products', { token: ownerA, body: { name: 'House beans 1kg', price_rwf: 12000, stock: 1, status: 'published' } }), 201);
  const draft = ok(await api('POST', '/vendor/store/products', { token: ownerA, body: { name: 'Secret blend', price_rwf: 1, stock: 5 } }), 201);

  // Stock moves by audited adjustments and never below zero.
  assert.equal(code(await api('POST', `/vendor/store/products/${beans.id}/stock`, { token: ownerA, body: { delta: -5, reason: 'damaged' } })), 'NOT_ENOUGH_STOCK');
  beans = ok(await api('POST', `/vendor/store/products/${beans.id}/stock`, { token: ownerA, body: { delta: 1, reason: 'received' } }));
  assert.equal(beans.stock, 2);

  const front = ok(await api('GET', `/vendors/${A.vendor._id}/store`));
  assert.deepEqual(front.products.map((p) => p.name).sort(), ['Espresso Pro', 'House beans 1kg']);
  assert.ok(!front.products.some((p) => p.id === draft.id), 'drafts stay hidden');
  assert.equal(front.categories[0].name, 'Coffee machines');
  assert.ok(ok(await api('GET', `/vendors/${A.vendor._id}/store?search=beans`)).products.length === 1);

  // MARKETPLACE: every kitchen store's published products, each with its kitchen.
  const market = ok(await api('GET', '/marketplace/products'));
  assert.deepEqual(market.products.map((p) => p.name).sort(), ['Espresso Pro', 'House beans 1kg']);
  assert.ok(market.products.every((p) => p.kitchen.id === String(A.vendor._id) && p.kitchen.name === 'Bean Lab'));
  assert.equal(market.products.find((p) => p.name === 'Espresso Pro').has_variants, true);
  assert.equal(market.meta.total, 2);
  assert.deepEqual(ok(await api('GET', '/marketplace/products?q=beans')).products.map((p) => p.name), ['House beans 1kg']);
});

let mixed; // one order with a dish and two products

test('one cart, one checkout: dishes and products in one order, one payment and one bill', async () => {
  customer = await createCustomer('Store Buyer');
  const silver = machine.variants.find((v) => v.name === 'Silver');
  // The same cart as the food: a dish and two products from the same kitchen.
  ok(await api('POST', '/cart', { token: customer.token, body: { menu_item_id: String(A.items[0]._id), quantity: 2 } }));
  assert.equal(code(await api('POST', '/cart', { token: customer.token, body: { product_id: machine.id, quantity: 1 } })), 'VALIDATION_ERROR', 'an option must be picked');
  ok(await api('POST', '/cart', { token: customer.token, body: { product_id: machine.id, variant_id: silver.id, quantity: 1 } }));
  let cart = ok(await api('POST', '/cart', { token: customer.token, body: { product_id: beans.id, quantity: 1 } }));
  assert.deepEqual(cart.items.map((i) => i.item_type), ['menu', 'product', 'product']);
  assert.equal(cart.subtotal_rwf, 2 * 2500 + 900000 + 12000);
  // Product lines are changed by their line id (they have no dish id).
  const beanLine = cart.items.find((i) => i.product_id === beans.id);
  assert.equal(beanLine.menu_item_id, null);
  cart = ok(await api('PATCH', `/cart/${beanLine.id}`, { token: customer.token, body: { quantity: 3 } }));
  assert.equal(cart.items.find((i) => i.id === beanLine.id).is_available, false, 'only 2 bags left');
  cart = ok(await api('PATCH', `/cart/${beanLine.id}`, { token: customer.token, body: { quantity: 1 } }));
  // One kitchen per cart, products included.
  const otherKitchenDish = String(B.items[0]._id);
  assert.equal(code(await api('POST', '/cart', { token: customer.token, body: { menu_item_id: otherKitchenDish } })), 'CART_VENDOR_CONFLICT');

  mixed = ok(await api('POST', '/orders/checkout', { token: customer.token, body: { fulfillment: 'pickup', payment_method: 'mobile_money', payment_details: { phone: '0788123456' } } }));
  assert.equal(mixed.subtotal_rwf, 917000);
  assert.equal(mixed.items.length, 3);
  assert.deepEqual(mixed.items.map((i) => i.item_type).sort(), ['menu', 'product', 'product']);
  const order = await models.Order.findById(mixed.id).lean();
  assert.equal(order.payment_status, 'paid', 'one payment for everything');
  assert.deepEqual(order.tickets.map((t) => t.kind).sort(), ['preparation', 'store'], 'the dish to the kitchen, the products to the store');
  const storeTicket = order.tickets.find((t) => t.kind === 'store');
  assert.ok(storeTicket.code.startsWith('S'));
  assert.equal(order.items.filter((i) => String(i.ticket_id) === String(storeTicket._id)).length, 2);
  // Stock was taken once.
  assert.equal((await models.Product.findById(machine.id).lean()).variants.find((v) => v.name === 'Silver').stock, 1);
  assert.equal((await models.Product.findById(beans.id).lean()).stock, 1);
  // One bill with every line.
  // The bill is made in the background after payment: wait for it (up to 3 s) rather than a fixed pause.
  let bills = [];
  for (let i = 0; i < 30 && !bills.length; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
    bills = await models.Invoice.find({ order_ids: order._id }).lean();
  }
  assert.equal(bills.length, 1);
  assert.equal(bills[0].lines.length, 3);
  assert.equal((await api('GET', '/cart', { token: customer.token })).body.items.length, 0, 'the cart is empty after checkout');
});

test('the kitchen cooks the dish, the store packs the products, one pickup code hands over everything', async () => {
  // The chef's queue has the dish only.
  const queue = ok(await api('GET', '/vendor/kitchen/queue', { token: ownerA }));
  const mine = queue.tickets.filter((t) => t.order.id === mixed.id);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].kind, 'preparation');
  // The store sees the products, with the rest of the order for context.
  const packer = await employee(A, ownerA, ['store.orders'], 'Packer');
  const chef = await employee(A, ownerA, ['kitchen.view_queue', 'kitchen.mark_ready'], 'Cook');
  const storeView = ok(await api('GET', '/vendor/store/orders?status=open', { token: packer })).orders.find((o) => o.id === mixed.id);
  assert.equal(storeView.lines.length, 2);
  assert.equal(storeView.other_items[0].quantity, 2);
  assert.deepEqual(storeView.store_ticket.allowed_next_statuses.map((s) => s.label), ['Confirmed', 'Packing', 'Ready']);
  // A cook can't pack, a packer can't cook.
  const storeTicketId = storeView.store_ticket.id;
  assert.equal((await api('PATCH', `/vendor/kitchen/orders/${mixed.id}/tickets/${storeTicketId}`, { token: chef, body: { status: 'ready' } })).status, 403);
  assert.equal((await api('PATCH', `/vendor/kitchen/orders/${mixed.id}/tickets/${mine[0].id}`, { token: packer, body: { status: 'ready' } })).status, 403);
  ok(await api('PATCH', `/vendor/store/orders/${mixed.id}/status`, { token: packer, body: { status: 'ready' } }));
  let order = await models.Order.findById(mixed.id).lean();
  assert.notEqual(order.status, 'ready', 'the order waits for the dish too');
  ok(await api('PATCH', `/vendor/kitchen/orders/${mixed.id}/tickets/${mine[0].id}`, { token: chef, body: { status: 'ready' } }));
  order = await models.Order.findById(mixed.id).select('+pickup_code').lean();
  assert.equal(order.status, 'ready');
  ok(await api('POST', `/vendor/orders/${mixed.id}/collect`, { token: ownerA, body: { pickup_code: order.pickup_code } }));
  assert.equal((await models.Order.findById(mixed.id).lean()).status, 'delivered');
});

test('the last unit is never sold twice; a cancelled order puts its products back once', async () => {
  const buyers = await Promise.all([createCustomer('Buyer One'), createCustomer('Buyer Two')]);
  for (const b of buyers) ok(await api('POST', '/cart', { token: b.token, body: { product_id: beans.id, quantity: 1 } }));
  const results = await Promise.all(buyers.map((b) => api('POST', '/orders/checkout', { token: b.token, body: { fulfillment: 'pickup', payment_method: 'mobile_money', payment_details: { phone: '0788123456' } } })));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.equal(code(results.find((r) => r.status === 409)), 'OUT_OF_STOCK');
  assert.equal((await models.Product.findById(beans.id).lean()).stock, 0, 'never below zero');
  const loser = buyers[results.findIndex((r) => r.status === 409)];
  assert.equal((await api('GET', '/cart', { token: loser.token })).body.items.length, 1, 'their cart is kept to change');

  // The winner's order is cancelled by the kitchen: the bag goes back, once.
  const won = results.find((r) => r.status === 200).body;
  ok(await api('PATCH', `/vendor/orders/${won.id}/status`, { token: ownerA, body: { status: 'cancelled', reason: 'Bag damaged' } }));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await models.Product.findById(beans.id).lean()).stock, 1);
  await require('../../src/services/kitchen/storeStock').releaseForOrder(won.id);
  assert.equal((await models.Product.findById(beans.id).lean()).stock, 1, 'never twice');
});

test('a product that was ordered is archived, not deleted; turning the store off keeps everything', async () => {
  const removed = ok(await api('DELETE', `/vendor/store/products/${beans.id}`, { token: ownerA }));
  assert.equal(removed.archived, true);
  ok(await api('PUT', '/vendor/modules/store', { token: ownerA, body: { enabled: false } }));
  assert.equal(code(await api('POST', '/cart', { token: customer.token, body: { product_id: machine.id, variant_id: machine.variants[0].id } })), 'MODULE_DISABLED');
  assert.equal(code(await api('GET', '/vendor/store/orders', { token: ownerA })), 'MODULE_DISABLED');
  assert.ok((await models.Order.countDocuments({ vendor_id: A.vendor._id, 'items.item_type': 'product' })) >= 2, 'the orders stay');
  ok(await api('PUT', '/vendor/modules/store', { token: ownerA, body: { enabled: true } }));
  assert.ok(ok(await api('GET', '/vendor/store/orders', { token: ownerA })).orders.length >= 2, 'and show again');
});

/* ------------------------------------------------------------ programmes */

let programme;
let cohortSmall;

test('a programme has many cohorts, its own types and questions; the one-at-a-time option is enforced', async () => {
  programme = ok(await api('POST', '/vendor/programmes', {
    token: ownerA,
    body: { title: 'Barista Training', type: 'Barista training', price_rwf: 150000, status: 'published', questions: [{ id: 'exp', label: 'Have you worked in a café?', kind: 'yes_no', required: true }] },
  }), 201);
  cohortSmall = ok(await api('POST', '/vendor/cohorts', { token: ownerA, body: { programme_id: programme.id, title: 'January 2027', capacity: 2, start_date: '2027-01-10', end_date: '2027-02-10', status: 'applications_open' } }), 201);
  const second = ok(await api('POST', '/vendor/cohorts', { token: ownerA, body: { programme_id: programme.id, title: 'February 2027', capacity: 10, start_date: '2027-02-15', status: 'applications_open' } }), 201);
  assert.equal(code(await api('POST', '/vendor/cohorts', { token: ownerA, body: { programme_id: programme.id, title: 'Bad', capacity: 5, start_date: '2027-03-10', end_date: '2027-03-01' } })), 'VALIDATION_ERROR');
  assert.equal(ok(await api('GET', `/vendor/programmes/${programme.id}`, { token: ownerA })).cohorts.length, 2);
  // Only one running cohort per programme when the kitchen asks for that.
  ok(await api('PUT', '/vendor/modules/programmes', { token: ownerA, body: { settings: { one_active_cohort: true } } }));
  assert.equal(code(await api('POST', '/vendor/cohorts', { token: ownerA, body: { programme_id: programme.id, title: 'March', capacity: 5, status: 'applications_open' } })), 'COHORT_ALREADY_ACTIVE');
  ok(await api('PUT', '/vendor/modules/programmes', { token: ownerA, body: { settings: { one_active_cohort: false } } }));
  const pub = ok(await api('GET', `/vendors/${A.vendor._id}/programmes`));
  assert.equal(pub.programmes[0].cohorts.length, 2);
  assert.ok(pub.programmes[0].cohorts.every((c) => c.accepting_applications));
  assert.ok(second.id);
});

test('applications: capacity holds under concurrent approvals; rejected never becomes a participant', async () => {
  const applicant = await createCustomer('Applicant With Account');
  assert.equal(code(await api('POST', `/vendors/${A.vendor._id}/programme-applications`, { body: { cohort_id: cohortSmall.id, full_name: 'No Answer', phone: '0788111000' } })), 'VALIDATION_ERROR', 'required question');
  const apps = [];
  for (let i = 0; i < 4; i += 1) {
    apps.push(ok(await api('POST', `/vendors/${A.vendor._id}/programme-applications`, {
      token: i === 0 ? applicant.token : undefined,
      body: { cohort_id: cohortSmall.id, full_name: `Applicant ${i}`, phone: `07881110${10 + i}`, answers: { exp: 'yes' } },
    }), 201));
  }
  assert.equal(code(await api('POST', `/vendors/${A.vendor._id}/programme-applications`, { body: { cohort_id: cohortSmall.id, full_name: 'Again', phone: '0788111010', answers: { exp: 'no' } } })), 'ALREADY_APPLIED');
  const reviewer = await employee(A, ownerA, ['programmes.view'], 'Viewer');
  assert.equal((await api('POST', `/vendor/programme-applications/${apps[0].id}/decision`, { token: reviewer, body: { status: 'approved' } })).status, 403);

  // Reject one, then approve the other three at the same moment: capacity is 2.
  ok(await api('POST', `/vendor/programme-applications/${apps[3].id}/decision`, { token: ownerA, body: { status: 'rejected', note: 'Too young' } }));
  assert.equal(code(await api('POST', `/vendor/programme-applications/${apps[3].id}/decision`, { token: ownerA, body: { status: 'approved' } })), 'INVALID_APPLICATION_TRANSITION');
  const results = await Promise.all(apps.slice(0, 3).map((a) => api('POST', `/vendor/programme-applications/${a.id}/decision`, { token: ownerA, body: { status: 'approved' } })));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 409]);
  assert.equal(code(results.find((r) => r.status === 409)), 'COHORT_FULL');
  const cohort = await models.Cohort.findById(cohortSmall.id).lean();
  assert.equal(cohort.enrolled_count, 2);
  assert.equal(await models.Participant.countDocuments({ cohort_id: cohortSmall.id }), 2);
  assert.equal(await models.Participant.countDocuments({ application_id: apps[3].id }), 0);

  // A full cohort puts new applicants on the waiting list.
  const late = ok(await api('POST', `/vendors/${A.vendor._id}/programme-applications`, { body: { cohort_id: cohortSmall.id, full_name: 'Late Comer', email: 'late@example.com', answers: { exp: 'no' } } }), 201);
  assert.equal(late.status, 'waitlisted');
  // The applicant with an account sees their own application.
  const mine = ok(await api('GET', '/programme-applications', { token: applicant.token }));
  assert.equal(mine.applications.length, 1);
  assert.ok(!('staff_notes' in mine.applications[0]));
});

test('participants: attendance with an audit trail, fees, completion, a freed seat on withdrawal', async () => {
  const { participants } = ok(await api('GET', `/vendor/participants?cohort_id=${cohortSmall.id}`, { token: ownerA }));
  const [first, second] = participants;
  assert.equal(first.fee_rwf, 150000, 'the programme price when the cohort sets none');
  const today = new Date(Date.now() + 2 * 3600000).toISOString().slice(0, 10);
  ok(await api('POST', `/vendor/cohorts/${cohortSmall.id}/attendance`, { token: ownerA, body: { date: today, entries: [{ participant_id: first.id, status: 'present' }, { participant_id: second.id, status: 'absent' }] } }));
  assert.equal(code(await api('POST', `/vendor/cohorts/${cohortSmall.id}/attendance`, { token: ownerA, body: { date: today, entries: [{ participant_id: second.id, status: 'present' }] } })), 'VALIDATION_ERROR', 'a change needs a reason');
  ok(await api('POST', `/vendor/cohorts/${cohortSmall.id}/attendance`, { token: ownerA, body: { date: today, reason: 'Arrived after the register', entries: [{ participant_id: second.id, status: 'late' }] } }));
  assert.equal(code(await api('POST', `/vendor/cohorts/${cohortSmall.id}/attendance`, { token: ownerA, body: { date: '2999-01-01', entries: [{ participant_id: first.id, status: 'present' }] } })), 'VALIDATION_ERROR');
  const detail = ok(await api('GET', `/vendor/participants/${second.id}`, { token: ownerA }));
  assert.equal(detail.attendance[0].status, 'late');
  assert.equal(detail.attendance[0].edits[0].from, 'absent');
  assert.equal(detail.status, 'in_progress');

  // The fee is an ordinary bill at the till: paid there like any other.
  assert.ok(first.invoice_id, 'approving opened the fee bill');
  const bill = ok(await api('GET', `/vendor/invoices/${first.invoice_id}`, { token: ownerA }));
  assert.equal(bill.kind, 'programme');
  assert.equal(bill.total_rwf, 150000);
  assert.ok(bill.accepts_payments);
  const payKey = key('fee');
  ok(await api('POST', `/vendor/invoices/${first.invoice_id}/payments`, { token: ownerA, body: { amount_rwf: 100000, method: 'cash', idempotency_key: payKey } }));
  ok(await api('POST', `/vendor/invoices/${first.invoice_id}/payments`, { token: ownerA, body: { amount_rwf: 100000, method: 'cash', idempotency_key: payKey } }));
  assert.equal((await models.Participant.findById(first.id).lean()).amount_paid_rwf, 100000, 'the participant follows the bill (once)');
  const listed = ok(await api('GET', '/vendor/invoices?kind=programme', { token: ownerA }));
  assert.ok((listed.invoices || listed.items || []).some((i) => i.id === first.invoice_id), 'listed with the other bills');
  let p = ok(await api('PATCH', `/vendor/participants/${first.id}`, { token: ownerA, body: { status: 'completed', issue_certificate: true, certificate_title: 'Barista Level 1' } }));
  assert.equal(p.payment_status, 'partially_paid');
  assert.ok(p.certificate.number.startsWith('CERT-'));
  p = ok(await api('PATCH', `/vendor/participants/${second.id}`, { token: ownerA, body: { status: 'withdrawn', note: 'Moved away' } }));
  assert.equal(p.status, 'withdrawn');
  assert.equal((await models.Cohort.findById(cohortSmall.id).lean()).enrolled_count, 1, 'the seat is free again');
  assert.equal((await models.Invoice.findById(second.invoice_id).lean()).status, 'void', 'their unpaid fee bill is voided');
  assert.equal(code(await api('PATCH', `/vendor/participants/${second.id}`, { token: ownerA, body: { status: 'in_progress' } })), 'INVALID_PARTICIPANT_TRANSITION');
});

/* ------------------------------------------------------------ reports */

test('report preview: periods are checked, categories follow modules and roles', async () => {
  const catalogue = ok(await api('GET', '/vendor/reports/catalogue', { token: ownerA }));
  assert.ok(catalogue.categories.some((c) => c.key === 'products' && c.available));
  const plain = ok(await api('GET', '/vendor/reports/catalogue', { token: ownerB }));
  assert.ok(!plain.categories.some((c) => c.key === 'products'), 'no store, no store report');
  assert.equal(code(await api('GET', '/vendor/reports/preview?category=products&period=today', { token: ownerB })), 'MODULE_DISABLED');
  assert.equal(code(await api('GET', '/vendor/reports/preview?category=sales&period=date&date=2999-01-01', { token: ownerA })), 'VALIDATION_ERROR');
  assert.equal(code(await api('GET', '/vendor/reports/preview?category=sales&period=range&from=2026-05-02&to=2026-05-01', { token: ownerA })), 'VALIDATION_ERROR');
  assert.equal(code(await api('GET', '/vendor/reports/preview?category=sales&period=date&date=2026-02-30', { token: ownerA })), 'VALIDATION_ERROR');
  const waiter = await employee(A, ownerA, ['reports.orders'], 'Order Watcher');
  ok(await api('GET', '/vendor/reports/preview?category=orders&period=today', { token: waiter }));
  assert.equal((await api('GET', '/vendor/reports/preview?category=sales&period=today', { token: waiter })).status, 403);
});

test('sales: only paid, uncancelled sales count; refunds come off; exports match the preview', async () => {
  const preview = ok(await api('GET', '/vendor/reports/preview?category=sales&period=today', { token: ownerA }));
  const s = Object.fromEntries(preview.summary.map((x) => [x.key, x.value]));
  // The mixed order (5,000 food + 912,000 products, paid), a 12,000 order paid then cancelled (refunded,
  // not revenue), and a 100,000 programme fee paid at the till.
  assert.equal(s.gross, 917000 + 100000);
  assert.equal(s.refunds, 12000, 'the cancelled order\'s refund');
  assert.equal(s.net, s.gross - s.discounts - s.refunds);
  assert.equal(s.received, 917000 + 12000 + 100000, 'every payment received, refunded or not');
  assert.equal(s.outstanding, 50000, 'the rest of the programme fee');
  const areas = Object.fromEntries(preview.sections.find((x) => x.key === 'by_area').rows.map((r) => [r.label, r.value]));
  assert.deepEqual(areas, { 'Food & drinks': 5000, 'Store products': 912000, Programmes: 100000 });
  assert.equal(preview.records.total, 2);

  // The Excel file carries the same numbers.
  const xlsx = await download('/vendor/reports/export/excel?category=sales&period=today', ownerA);
  assert.equal(xlsx.status, 200);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(xlsx.body);
  const summary = wb.getWorksheet('Summary');
  const values = {};
  summary.eachRow((row) => { values[row.getCell(1).value] = row.getCell(2).value; });
  assert.equal(values['Gross sales'], s.gross);
  assert.equal(values['Net sales'], s.net);
  const records = wb.getWorksheet('Paid sales');
  assert.equal(records.rowCount, 1 + preview.records.total + 1, 'header, every record, totals');
  const pdf = await download('/vendor/reports/export/pdf?category=sales&period=today', ownerA);
  assert.equal(pdf.type, 'application/pdf');
  assert.equal(pdf.body.subarray(0, 4).toString(), '%PDF');

  // Search narrows the records (and the export says so), not the totals.
  const searched = ok(await api('GET', '/vendor/reports/preview?category=sales&period=today&search=Espresso', { token: ownerA }));
  assert.equal(searched.records.total, 1);
  assert.deepEqual(searched.summary, preview.summary);
});

test('orders, programmes, products, cashier, staff, bookings, customers, transactions and inventory all build', async () => {
  for (const category of ['orders', 'transactions', 'cashier', 'inventory', 'staff', 'bookings', 'programmes', 'products', 'customers']) {
    const r = ok(await api('GET', `/vendor/reports/preview?category=${category}&period=lifetime`, { token: ownerA }));
    assert.ok(Array.isArray(r.summary) && r.summary.length, category);
    assert.ok(Array.isArray(r.records.rows), category);
  }
  const products = ok(await api('GET', '/vendor/reports/preview?category=products&period=today', { token: ownerA }));
  const sp = Object.fromEntries(products.summary.map((x) => [x.key, x.value]));
  assert.equal(sp.revenue, 912000);
  assert.equal(sp.orders, 2);
  assert.equal(sp.cancelled, 1);
  const programmes = ok(await api('GET', '/vendor/reports/preview?category=programmes&period=today', { token: ownerA }));
  const pp = Object.fromEntries(programmes.summary.map((x) => [x.key, x.value]));
  assert.equal(pp.applications, 5);
  assert.equal(pp.approved, 2);
  assert.equal(pp.fees_paid, 100000);
});

test('saved reports never change and stay inside their kitchen', async () => {
  const saved = ok(await api('POST', '/vendor/reports/saved', { token: ownerA, body: { category: 'products', period: 'today' } }), 201);
  const before = ok(await api('GET', `/vendor/reports/saved/${saved.id}`, { token: ownerA })).report;
  // A new sale after saving.
  const late = await createCustomer('Late Buyer');
  ok(await api('POST', '/cart', { token: late.token, body: { product_id: machine.id, variant_id: machine.variants[1].id, quantity: 1 } }));
  ok(await api('POST', '/orders/checkout', { token: late.token, body: { fulfillment: 'pickup', payment_method: 'mobile_money', payment_details: { phone: '0788123456' } } }));
  const live = ok(await api('GET', '/vendor/reports/preview?category=products&period=today', { token: ownerA }));
  assert.notEqual(live.records.total, before.records.total);
  const after2 = ok(await api('GET', `/vendor/reports/saved/${saved.id}`, { token: ownerA })).report;
  assert.deepEqual(after2.summary, before.summary, 'the snapshot is unchanged');
  assert.equal((await api('GET', `/vendor/reports/saved/${saved.id}`, { token: ownerB })).status, 404, 'another kitchen cannot open it');
  assert.equal(ok(await api('GET', '/vendor/reports/saved', { token: ownerB })).reports.length, 0);
  const pdf = await download(`/vendor/reports/saved/${saved.id}/pdf`, ownerA);
  assert.equal(pdf.status, 200);

  // Kitchen B's sales report shows none of A's money.
  const bSales = ok(await api('GET', '/vendor/reports/preview?category=sales&period=lifetime', { token: ownerB }));
  assert.equal(bSales.summary.find((x) => x.key === 'gross').value, 0);
  // Turning advanced reports off keeps the saved report but closes Excel and saving.
  ok(await api('PUT', '/vendor/modules/advanced_reports', { token: ownerA, body: { enabled: false } }));
  assert.equal(code(await api('GET', '/vendor/reports/saved', { token: ownerA })), 'MODULE_DISABLED');
  assert.equal((await download('/vendor/reports/export/excel?category=sales&period=today', ownerA)).status, 403);
  ok(await api('GET', '/vendor/reports/preview?category=sales&period=today', { token: ownerA }));
  ok(await api('PUT', '/vendor/modules/advanced_reports', { token: ownerA, body: { enabled: true } }));
  assert.equal(ok(await api('GET', '/vendor/reports/saved', { token: ownerA })).reports.length, 1);
});

test('food ordering is unchanged with modules on', async () => {
  const buyer = await createCustomer('Food Buyer');
  ok(await api('POST', '/cart', { token: buyer.token, body: { menu_item_id: String(A.items[0]._id), quantity: 1 } }));
  const order = ok(await api('POST', '/orders/checkout', { token: buyer.token, body: { fulfillment: 'pickup', payment_method: 'mobile_money', payment_details: { phone: '0788123456' } } }));
  assert.equal(order.items.length, 1);
  assert.ok(order.items.every((i) => i.item_type === 'menu'));
});
