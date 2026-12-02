// Every way a customer gets what they ordered, end to end through the API, as
// people use it: the customer orders and pays, kitchen staff cook or pack,
// a delivery worker delivers (or the customer collects, or a server serves),
// and the money lands in one place. Each journey ends with a completed order
// (or a paid bill), one invoice, and the kitchen's report counting it once.
//
//   1. Delivery of dishes            5. Store products only, collected
//   2. Pickup of dishes              6. A programme: application fee, then the
//   3. Dine-in from the table QR        programme fee, both paid at the till
//   4. Dishes + store products       7. A cancelled order: stock back, nothing
//      in one order, delivered          counted
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let config;
let signToken;
let setTestTransport;
const outbox = [];

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const settle = () => new Promise((r) => setTimeout(r, 200));
const key = (label) => `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`.padEnd(16, 'x');

let K; // a coffee shop that cooks, sells products and runs training
let owner;
const staff = {};
let rider;
let latte;
let sandwich;
let grinder;
let beans;
let phone = 788650000;
let emailSeq = 0;

async function employee(name, permissions) {
  phone += 1;
  const role = ok(await h.api('POST', '/vendor/roles', { token: owner, body: { name: `${name} role`, permissions } }), 201);
  const s = ok(await h.api('POST', '/vendor/staff', { token: owner, body: { name, phone: `0${phone}`, role_ids: [role.id] } }), 201);
  return signToken({ sub: String(K.vendor._id), role: 'vendor', staff_id: s.id });
}

/** A customer with a verified email (where the delivery code is sent). */
async function customer(name) {
  const c = await h.createCustomer(name);
  emailSeq += 1;
  c.email = `journey${emailSeq}.${process.pid}@kitchenlink.test`;
  await models.Customer.updateOne({ _id: c.customer.id }, { $set: { email: c.email, email_verified_at: new Date() } });
  return c;
}

const pay = { payment_method: 'mobile_money', payment_details: { phone: '0788123456' } };

/** The chef cooks every kitchen ticket; the packer packs the store ticket. */
async function prepare(orderId) {
  const order = await models.Order.findById(orderId).lean();
  for (const t of order.tickets) {
    if (t.kind === 'store') ok(await h.api('PATCH', `/vendor/store/orders/${orderId}/status`, { token: staff.packer, body: { status: 'ready' } }));
    else ok(await h.api('PATCH', `/vendor/kitchen/orders/${orderId}/tickets/${t._id}`, { token: staff.chef, body: { status: 'ready' } }));
  }
  await settle();
}

/** The rider takes the delivery, collects it, and confirms with the customer's code. */
async function deliver(orderId, buyer) {
  const delivery = await models.Delivery.findOne({ order_id: orderId }).lean();
  assert.ok(delivery, 'a delivery was created');
  const available = ok(await h.api('GET', '/driver/deliveries/available', { token: rider.token }));
  assert.ok(JSON.stringify(available).includes(String(delivery._id)), 'offered to the nearby rider');
  ok(await h.api('POST', `/driver/deliveries/${delivery._id}/accept`, { token: rider.token }));
  for (const status of ['picked_up', 'out_for_delivery']) {
    ok(await h.api('PATCH', `/driver/deliveries/${delivery._id}/status`, { token: rider.token, body: { status } }));
  }
  const mail = outbox.filter((m) => m.to === buyer.email).reverse().find((m) => / is (\d{6})\b/.test(m.text));
  assert.ok(mail, 'the customer got their delivery code');
  const code = mail.text.match(/ is (\d{6})\b/)[1];
  ok(await h.api('POST', `/driver/deliveries/${delivery._id}/confirm-delivery`, { token: rider.token, body: { otp_code: code } }));
  await settle();
}

/** The customer reads their pickup code from their order; the kitchen hands over with it. */
async function collect(orderId, buyer) {
  const mine = ok(await h.api('GET', `/orders/${orderId}`, { token: buyer.token }));
  assert.ok(mine.pickup?.code, 'the customer sees their pickup code');
  ok(await h.api('POST', `/vendor/orders/${orderId}/collect`, { token: staff.cashier, body: { pickup_code: mine.pickup.code } }));
  await settle();
}

async function oneInvoice(orderId) {
  const bills = await models.Invoice.find({ order_ids: orderId }).lean();
  assert.equal(bills.length, 1, 'exactly one invoice for the order');
  return bills[0];
}

before(async () => {
  await h.start();
  models = require('../../src/models');
  config = require('../../src/config');
  ({ signToken } = require('../../src/utils/jwt'));
  ({ setTestTransport } = require('../../src/utils/email'));
  setTestTransport((message) => {
    outbox.push(message);
    return { status: 'sent' };
  });

  K = await h.createKitchen({ name: 'Journey Coffee', dishes: [{ name: 'Latte', price_rwf: 2500 }, { name: 'Club sandwich', price_rwf: 6000 }] });
  [latte, sandwich] = K.items.map((i) => String(i._id));
  owner = signToken({ sub: String(K.vendor._id), role: 'vendor' });
  ok(await h.api('PUT', '/vendor/modules/store', { token: owner, body: { enabled: true } }));
  ok(await h.api('PUT', '/vendor/modules/programmes', { token: owner, body: { enabled: true } }));

  staff.chef = await employee('Chef', ['kitchen.view_queue', 'kitchen.accept_tasks', 'kitchen.start_preparation', 'kitchen.mark_ready']);
  staff.packer = await employee('Packer', ['store.view', 'store.orders']);
  staff.cashier = await employee('Cashier', ['invoices.view', 'invoices.process_payment', 'orders.view', 'orders.handover', 'tables.close_sessions', 'tables.sessions_view']);
  staff.server = await employee('Server', ['service.view_assigned', 'service.serve', 'service.view_ready']);

  const cat = ok(await h.api('POST', '/vendor/store/categories', { token: owner, body: { name: 'Equipment' } }), 201);
  grinder = ok(await h.api('POST', '/vendor/store/products', { token: owner, body: { name: 'Hand grinder', category_id: cat.id, price_rwf: 45000, stock: 5, status: 'published' } }), 201);
  beans = ok(await h.api('POST', '/vendor/store/products', { token: owner, body: { name: 'Coffee beans 250g', category_id: cat.id, price_rwf: 8000, stock: 10, status: 'published' } }), 201);

  // A delivery worker, online, a few hundred metres from the kitchen.
  const doc = await models.Driver.create({ name: 'Rider', phone: `+25073${String(process.pid % 10000).padStart(4, '0')}001`, verification_status: 'approved' });
  rider = { id: String(doc._id), token: signToken({ sub: String(doc._id), role: config.delivery.jwtRole }) };
  ok(await h.api('PATCH', '/driver/location', { token: rider.token, body: { latitude: -1.945, longitude: 30.062 } }));
  ok(await h.api('PATCH', '/driver/availability', { token: rider.token, body: { is_online: true } }));
});
after(async () => {
  setTestTransport(null);
  await h.stop();
});

test('1. delivery: order dishes, pay, kitchen cooks, rider delivers with the customer’s code', async () => {
  const buyer = await customer('Delivery Buyer');
  ok(await h.api('POST', '/cart', { token: buyer.token, body: { menu_item_id: latte, quantity: 2 } }));
  const placed = ok(await h.api('POST', '/orders/checkout', { token: buyer.token, body: { delivery_location: h.NEARBY_ADDRESS, ...pay } }));
  assert.equal(placed.payment_status, 'paid');
  assert.ok(placed.delivery_fee_rwf > 0, 'the server set the delivery fee');

  ok(await h.api('PATCH', `/vendor/orders/${placed.id}/status`, { token: owner, body: { status: 'accepted' } }));
  await prepare(placed.id);
  assert.equal((await models.Order.findById(placed.id).lean()).status, 'ready');
  await deliver(placed.id, buyer);

  const done = ok(await h.api('GET', `/orders/${placed.id}`, { token: buyer.token }));
  assert.equal(done.status, 'delivered');
  const bill = await oneInvoice(placed.id);
  assert.equal(bill.status, 'paid');
  const vendor = await models.Vendor.findById(K.vendor._id).lean();
  assert.ok(vendor.available_balance > 0, 'the kitchen was credited (net of commission)');
});

test('2. pickup: order dishes, kitchen cooks, the customer collects with their code', async () => {
  const buyer = await customer('Pickup Buyer');
  ok(await h.api('POST', '/cart', { token: buyer.token, body: { menu_item_id: sandwich, quantity: 1 } }));
  const placed = ok(await h.api('POST', '/orders/checkout', { token: buyer.token, body: { fulfillment: 'pickup', ...pay } }));
  assert.equal(placed.delivery_fee_rwf || 0, 0, 'no delivery fee for pickup');
  await prepare(placed.id);
  await collect(placed.id, buyer);
  assert.equal((await models.Order.findById(placed.id).lean()).status, 'delivered');
  assert.equal((await oneInvoice(placed.id)).status, 'paid');
});

test('3. dine-in: the guest orders from the table QR, the kitchen cooks, it is served, the bill is paid at the till', async () => {
  const table = ok(await h.api('POST', '/vendor/tables', { token: owner, body: { label: 'T1', capacity: 2 } }), 201);
  const seat = table.seats[0].token;
  const session = ok(await h.api('POST', `/tables/${seat}/session`, { body: {} }), 201);
  const placed = ok(await h.api('POST', `/tables/${seat}/orders`, {
    headers: { 'x-dining-session-key': session.session_key },
    body: { items: [{ menu_item_id: latte, quantity: 1 }, { menu_item_id: sandwich, quantity: 1 }] },
  }), 201);
  const orderId = placed.order.id;
  await prepare(orderId);
  ok(await h.api('POST', `/vendor/service/orders/${orderId}/serve`, { token: owner, body: {} }));
  assert.equal((await models.Order.findById(orderId).lean()).status, 'delivered', 'served = done');

  const bill = await oneInvoice(orderId);
  assert.equal(bill.total_rwf, 8500);
  ok(await h.api('POST', `/vendor/invoices/${bill._id}/payments`, { token: staff.cashier, body: { amount_rwf: 8500, method: 'cash', idempotency_key: key('table') } }));
  assert.equal((await models.Invoice.findById(bill._id).lean()).status, 'paid');
  const order = await models.Order.findById(orderId).lean();
  assert.equal(order.payment_status, 'paid', 'paying the bill pays the order');
  const closed = ok(await h.api('POST', `/vendor/table-sessions/${order.table_session_id}/close`, { token: staff.cashier, body: {} }));
  assert.equal(closed.status, 'closed');
});

test('4. one order with dishes and store products, delivered: one payment, one invoice, two tickets', async () => {
  const buyer = await customer('Mixed Buyer');
  ok(await h.api('POST', '/cart', { token: buyer.token, body: { menu_item_id: latte, quantity: 1 } }));
  ok(await h.api('POST', '/cart', { token: buyer.token, body: { product_id: grinder.id, quantity: 1 } }));
  const cart = ok(await h.api('POST', '/cart', { token: buyer.token, body: { product_id: beans.id, quantity: 2 } }));
  assert.equal(cart.subtotal_rwf, 2500 + 45000 + 16000);
  const placed = ok(await h.api('POST', '/orders/checkout', { token: buyer.token, body: { delivery_location: h.NEARBY_ADDRESS, ...pay } }));
  assert.equal(placed.payment_status, 'paid');
  assert.equal(placed.subtotal_rwf, 63500);

  const order = await models.Order.findById(placed.id).lean();
  assert.deepEqual(order.tickets.map((t) => t.kind).sort(), ['preparation', 'store']);
  assert.equal((await models.Product.findById(grinder.id).lean()).stock, 4, 'stock taken at checkout');
  assert.equal((await models.Product.findById(beans.id).lean()).stock, 8);

  ok(await h.api('PATCH', `/vendor/orders/${placed.id}/status`, { token: owner, body: { status: 'accepted' } }));
  await prepare(placed.id);
  assert.equal((await models.Order.findById(placed.id).lean()).status, 'ready', 'ready once kitchen and store are both ready');
  await deliver(placed.id, buyer);

  assert.equal((await models.Order.findById(placed.id).lean()).status, 'delivered');
  const bill = await oneInvoice(placed.id);
  assert.equal(bill.status, 'paid');
  assert.equal(bill.lines.length, 3, 'the dish and both products on one invoice');
});

test('5. store products only, collected: no kitchen ticket, the store packs, the pickup code hands over', async () => {
  const buyer = await customer('Store Buyer');
  ok(await h.api('POST', '/cart', { token: buyer.token, body: { product_id: beans.id, quantity: 1 } }));
  const placed = ok(await h.api('POST', '/orders/checkout', { token: buyer.token, body: { fulfillment: 'pickup', ...pay } }));
  const order = await models.Order.findById(placed.id).lean();
  assert.deepEqual(order.tickets.map((t) => t.kind), ['store']);
  const queue = ok(await h.api('GET', '/vendor/kitchen/queue', { token: staff.chef }));
  assert.equal(queue.tickets.filter((t) => t.order.id === placed.id).length, 0, 'nothing for the chef');
  // The kitchen's badges and new-work alert don't count the store ticket as cooking.
  const counts = ok(await h.api('GET', '/vendor/workspace', { token: owner })).counts;
  assert.equal(counts.queue, queue.tickets.length, 'the Preparation badge matches the queue');
  await prepare(placed.id);
  await collect(placed.id, buyer);
  assert.equal((await models.Order.findById(placed.id).lean()).status, 'delivered');
  assert.equal((await oneInvoice(placed.id)).status, 'paid');
});

let programmeFees = 0;
test('a programme saved with a cover photo (a multipart form) keeps its questions', async () => {
  const form = new FormData();
  form.append('title', 'Photo programme');
  form.append('type', 'Class');
  form.append('questions', JSON.stringify([{ label: 'Have you worked in a café?', kind: 'yes_no', required: true }]));
  form.append('image', new Blob([Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex')], { type: 'image/png' }), 'cover.png');
  const res = await fetch(`${h.baseUrl()}/vendor/programmes`, { method: 'POST', headers: { Authorization: `Bearer ${owner}` }, body: form });
  const body = await res.json();
  // The tiny image may be refused as unreadable, but never because of the questions.
  assert.notEqual(body?.error?.details?.questions, 'expected a list', JSON.stringify(body));
  if (res.status === 201) assert.equal(body.questions.length, 1);
  const noPhoto = ok(await h.api('POST', '/vendor/programmes', { token: owner, body: { title: 'Text form', type: 'Class', questions: JSON.stringify([{ label: 'Why?', kind: 'text' }]) } }), 201);
  assert.equal(noPhoto.questions.length, 1, 'questions sent as JSON text are read as a list');
});

test('only the name is required: blank question and option rows are ignored, a cohort needs no name or places, and categories can be added on the fly', async () => {
  const p = ok(await h.api('POST', '/vendor/programmes', { token: owner, body: { title: 'Bare programme', questions: [{ label: '', kind: 'text' }, { label: '  ', kind: 'choice' }] } }), 201);
  assert.equal(p.questions.length, 0, 'empty question rows are not asked');
  const noTitle = await h.api('POST', '/vendor/programmes', { token: owner, body: { title: '' } });
  assert.equal(noTitle.status, 400);
  assert.equal(noTitle.body.error.message, 'Give the programme a title.');
  const edited = ok(await h.api('PATCH', `/vendor/programmes/${p.id}`, { token: owner, body: { price_rwf: '' } }));
  assert.equal(edited.price_rwf, null, 'an emptied price clears');

  const c = ok(await h.api('POST', '/vendor/cohorts', { token: owner, body: { programme_id: p.id, status: 'applications_open' } }), 201);
  assert.equal(c.title, 'Cohort 1');
  assert.equal(c.capacity, null);
  assert.equal(c.seats_left, null, 'no limit on places');
  const named = ok(await h.api('POST', '/vendor/cohorts', { token: owner, body: { programme_id: p.id, start_date: '2027-03-01', capacity: '' } }), 201);
  assert.equal(named.title, 'Starting 2027-03-01');

  // Unlimited cohort: an applicant is pending (not waitlisted) and can be approved.
  ok(await h.api('PATCH', `/vendor/programmes/${p.id}`, { token: owner, body: { status: 'published' } }));
  const student = await customer('Open cohort');
  const app = ok(await h.api('POST', `/vendors/${K.vendor._id}/programme-applications`, { token: student.token, body: { cohort_id: c.id, full_name: 'Open', phone: '0788111333' } }), 201);
  assert.equal(app.status, 'pending');
  const decided = ok(await h.api('POST', `/vendor/programme-applications/${app.id}/decision`, { token: owner, body: { status: 'approved' } }));
  assert.equal(decided.status, 'approved');

  const draft = ok(await h.api('POST', '/vendor/store/products', { token: owner, body: { name: 'Unpriced mug', variants: [{ name: '', price_rwf: '' }] } }), 201);
  assert.equal(draft.status, 'draft');
  assert.equal(draft.variants.length, 0, 'an option row with no name is dropped');
  const publish = await h.api('PATCH', `/vendor/store/products/${draft.id}`, { token: owner, body: { status: 'published' } });
  assert.equal(publish.status, 400, 'a product needs a price before it shows in the store');
  const cat = ok(await h.api('POST', '/vendor/store/categories', { token: owner, body: { name: 'Mugs' } }), 201);
  const filed = ok(await h.api('PATCH', `/vendor/store/products/${draft.id}`, { token: owner, body: { category_id: cat.id, price_rwf: 3000, status: 'published' } }));
  assert.equal(filed.category_name, 'Mugs');
  ok(await h.api('DELETE', `/vendor/store/products/${draft.id}`, { token: owner }));
});

test('a published programme with no cohort yet: people apply, to a "Next intake" the kitchen dates later', async () => {
  const p = ok(await h.api('POST', '/vendor/programmes', { token: owner, body: { title: 'Cold brew workshop', status: 'published' } }), 201);
  const listed = ok(await h.api('GET', `/vendors/${K.vendor._id}/programmes`)).programmes.find((x) => x.id === p.id);
  assert.equal(listed.open_intake, true, 'the public page offers Apply');
  const a1 = ok(await h.api('POST', `/vendors/${K.vendor._id}/programme-applications`, { body: { programme_id: p.id, full_name: 'Walk-in one', phone: '0788222001' } }), 201);
  const a2 = ok(await h.api('POST', `/vendors/${K.vendor._id}/programme-applications`, { body: { programme_id: p.id, full_name: 'Walk-in two', phone: '0788222002' } }), 201);
  assert.equal(a1.cohort_id, a2.cohort_id, 'one intake, opened once');
  assert.equal(a1.cohort_title, 'Next intake');
  assert.equal(a1.status, 'pending');
  const hidden = ok(await h.api('POST', '/vendor/programmes', { token: owner, body: { title: 'Secret draft' } }), 201);
  const refused = await h.api('POST', `/vendors/${K.vendor._id}/programme-applications`, { body: { programme_id: hidden.id, full_name: 'X', phone: '0788222003' } });
  assert.equal(refused.status, 404, 'a draft takes no applications');
});

test('6. programme: apply with a fee, pay it at the till, get approved, pay the programme fee', async () => {
  const programme = ok(await h.api('POST', '/vendor/programmes', { token: owner, body: { title: 'Barista basics', type: 'Course', status: 'published', price_rwf: 120000, application_fee_rwf: 5000 } }), 201);
  const start = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  const end = new Date(Date.now() + 21 * 86400000).toISOString().slice(0, 10);
  const cohort = ok(await h.api('POST', '/vendor/cohorts', { token: owner, body: { programme_id: programme.id, title: 'January', start_date: start, end_date: end, capacity: 10, status: 'applications_open' } }), 201);

  const student = await customer('Student');
  const app = ok(await h.api('POST', `/vendors/${K.vendor._id}/programme-applications`, { token: student.token, body: { cohort_id: cohort.id, full_name: 'Student', phone: '0788111222' } }), 201);
  const appFeeBill = await models.Invoice.findOne({ programme_application_id: app.id }).lean();
  assert.ok(appFeeBill, 'the application fee is a bill');
  ok(await h.api('POST', `/vendor/invoices/${appFeeBill._id}/payments`, { token: staff.cashier, body: { amount_rwf: 5000, method: 'cash', idempotency_key: key('appfee') } }));

  ok(await h.api('POST', `/vendor/programme-applications/${app.id}/decision`, { token: owner, body: { status: 'approved' } }));
  const { participants } = ok(await h.api('GET', `/vendor/participants?cohort_id=${cohort.id}`, { token: owner }));
  assert.equal(participants.length, 1);
  const fee = ok(await h.api('GET', `/vendor/invoices/${participants[0].invoice_id}`, { token: staff.cashier }));
  assert.equal(fee.kind, 'programme');
  assert.equal(fee.total_rwf, 120000);
  ok(await h.api('POST', `/vendor/invoices/${fee.id}/payments`, { token: staff.cashier, body: { amount_rwf: 120000, method: 'cash', idempotency_key: key('fee') } }));
  await settle();
  const p = await models.Participant.findById(participants[0].id).lean();
  assert.equal(p.amount_paid_rwf, 120000, 'the participant follows their bill');
  const mine = ok(await h.api('GET', '/programme-applications', { token: student.token }));
  assert.equal((mine.applications || mine.items)[0].status, 'approved', 'the student sees it');
  programmeFees = 125000;
});

test('7. a cancelled order: the customer is refunded in full, the stock goes back, nothing counts as revenue', async () => {
  const buyer = await customer('Changed Mind');
  ok(await h.api('POST', '/cart', { token: buyer.token, body: { product_id: grinder.id, quantity: 1 } }));
  const placed = ok(await h.api('POST', '/orders/checkout', { token: buyer.token, body: { fulfillment: 'pickup', ...pay } }));
  assert.equal((await models.Product.findById(grinder.id).lean()).stock, 3);
  ok(await h.api('PATCH', `/vendor/orders/${placed.id}/status`, { token: owner, body: { status: 'cancelled', reason: 'Out of boxes' } }));
  await settle();
  assert.equal((await models.Product.findById(grinder.id).lean()).stock, 4, 'back on the shelf');
  const order = ok(await h.api('GET', `/orders/${placed.id}`, { token: buyer.token }));
  assert.equal(order.status, 'cancelled');
});

test('the kitchen’s report counts every completed journey once, and nothing cancelled', async () => {
  const report = ok(await h.api('GET', '/vendor/reports/preview?category=sales&period=today', { token: owner }));
  const s = Object.fromEntries(report.summary.map((x) => [x.key, x.value]));
  const areas = Object.fromEntries(report.sections.find((x) => x.key === 'by_area').rows.map((r) => [r.label, r.value]));
  // Food: 2×2,500 (1) + 6,000 (2) + 8,500 (3) + 2,500 (4). Products: 45,000 + 16,000 (4) + 8,000 (5).
  // Programmes: 5,000 application fee + 120,000 programme fee. Delivery fees are the rider's, never sales.
  assert.deepEqual(areas, { 'Food & drinks': 22000, 'Store products': 69000, Programmes: 125000 });
  assert.equal(s.gross, 22000 + 69000 + programmeFees);
  assert.equal(s.refunds, 45000, 'the cancelled grinder was refunded, not counted');
  assert.equal(s.outstanding, 0, 'everything owed was paid');
});
