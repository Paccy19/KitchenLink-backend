// The kitchen's own couriers and nearby delivery orders: "our couriers first,
// KitchenLink workers if none of ours takes it", the kitchen taking or
// sending back an order, alerts and counts, and who keeps the delivery fee.
// Also the store and programmes modules' starting roles and alerts.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let config;
let signToken;
let courierOffers;
let K;
let latte;
let owner;
const staff = {};
let rider;
let phone = 788660000;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const settle = () => new Promise((r) => setTimeout(r, 250));
const pay = { payment_method: 'mobile_money', payment_details: { phone: '0788123456' } };

async function employee(name, permissions) {
  phone += 1;
  const role = ok(await h.api('POST', '/vendor/roles', { token: owner, body: { name: `${name} role`, permissions } }), 201);
  const s = ok(await h.api('POST', '/vendor/staff', { token: owner, body: { name, phone: `0${phone}`, role_ids: [role.id] } }), 201);
  return { id: s.id, token: signToken({ sub: String(K.vendor._id), role: 'vendor', staff_id: s.id }) };
}

/** A customer orders a latte for delivery nearby and pays. */
async function deliveryOrder() {
  const buyer = await h.createCustomer('Courier buyer');
  ok(await h.api('POST', '/cart', { token: buyer.token, body: { menu_item_id: latte, quantity: 2 } }));
  const placed = ok(await h.api('POST', '/orders/checkout', { token: buyer.token, body: { delivery_location: h.NEARBY_ADDRESS, ...pay } }));
  assert.equal(placed.payment_status, 'paid');
  await settle();
  return { buyer, id: placed.id, fee: placed.delivery_fee_rwf };
}

async function cookIt(orderId) {
  const before = await models.Order.findById(orderId).lean();
  if (before.status === 'placed') ok(await h.api('PATCH', `/vendor/orders/${orderId}/status`, { token: owner, body: { status: 'accepted' } }));
  const order = await models.Order.findById(orderId).lean();
  for (const t of order.tickets) ok(await h.api('PATCH', `/vendor/kitchen/orders/${orderId}/tickets/${t._id}`, { token: owner, body: { status: 'ready' } }));
  await settle();
}

const offeredToRider = async (orderId) => JSON.stringify(ok(await h.api('GET', '/driver/deliveries/available', { token: rider.token }))).includes(String(orderId));
const setFirst = async (on) => ok(await h.api('PUT', '/vendor/operations', { token: owner, body: { delivery: { own_couriers_first: on, courier_window_minutes: 5 } } }));

before(async () => {
  await h.start();
  models = require('../../src/models');
  config = require('../../src/config');
  ({ signToken } = require('../../src/utils/jwt'));
  courierOffers = require('../../src/services/kitchen/courierOfferService');
  K = await h.createKitchen({ name: 'Courier Cafe', dishes: [{ name: 'Latte', price_rwf: 2500 }] });
  latte = String(K.items[0]._id);
  owner = signToken({ sub: String(K.vendor._id), role: 'vendor' });
  staff.courier = await employee('Courier', ['delivery.drive']);
  staff.courier2 = await employee('Second courier', ['delivery.drive']);
  staff.coordinator = await employee('Coordinator', ['delivery.view_orders', 'delivery.assign_workers', 'delivery.create_assignments', 'delivery.change_assignments', 'delivery.cancel_assignments']);
  const doc = await models.Driver.create({ name: 'Rider', phone: `+25073${String(process.pid % 10000).padStart(4, '0')}002`, verification_status: 'approved' });
  rider = { id: String(doc._id), token: signToken({ sub: String(doc._id), role: config.delivery.jwtRole }) };
  ok(await h.api('PATCH', '/driver/location', { token: rider.token, body: { latitude: -1.945, longitude: 30.062 } }));
  ok(await h.api('PATCH', '/driver/availability', { token: rider.token, body: { is_online: true } }));
});
after(() => h.stop());

test('our couriers first: the order is offered to them (alert, count, board), not to KitchenLink workers', async () => {
  const settings = await setFirst(true);
  assert.equal(settings.delivery.own_couriers_first, true);
  const { id, buyer, fee } = await deliveryOrder();
  let order = await models.Order.findById(id).lean();
  assert.ok(order.kitchen_offer?.held_at, 'kept for the kitchen’s couriers');
  assert.equal(order.kitchen_offer.until, null, 'not offered to couriers before the kitchen accepts');
  assert.equal(ok(await h.api('GET', '/vendor/workspace', { token: staff.courier.token })).counts.deliveries_to_take, 0);
  const early = await h.api('POST', `/vendor/orders/${id}/courier/take`, { token: staff.courier.token });
  assert.equal(early.status, 409);
  assert.equal(early.body.error.code, 'ORDER_NOT_ACCEPTED');
  ok(await h.api('PATCH', `/vendor/orders/${id}/status`, { token: owner, body: { status: 'accepted' } }));
  await settle();
  order = await models.Order.findById(id).lean();
  assert.ok(order.kitchen_offer?.until > new Date(), 'offered to the couriers once accepted');
  assert.equal(await models.Delivery.countDocuments({ order_id: id }), 0, 'no KitchenLink offer yet');
  assert.equal(await offeredToRider(id), false);

  const counts = ok(await h.api('GET', '/vendor/workspace', { token: staff.courier.token })).counts;
  assert.equal(counts.deliveries_to_take, 1, 'the courier’s dashboard rings for it');
  const inbox = await models.StaffNotification.find({ vendor_id: K.vendor._id, alert_type: 'deliveries' }).lean();
  assert.ok(inbox.some((n) => n.title === `New delivery: ${order.order_number}` && n.recipients.permission === 'delivery.drive'), 'couriers get an alert');

  const board = ok(await h.api('GET', '/vendor/deliveries', { token: staff.courier.token }));
  const row = board.deliveries.find((d) => d.id === id);
  assert.ok(row, 'a courier sees the open delivery');
  assert.equal(row.can_take, true);
  assert.equal(row.courier_status, 'offered_to_couriers');
  assert.equal(row.total_rwf, undefined, 'a courier never sees the bill');

  // The courier takes it: the kitchen delivers it now, and keeps the fee.
  ok(await h.api('POST', `/vendor/orders/${id}/courier/take`, { token: staff.courier.token }));
  const taken = await models.Order.findById(id).lean();
  assert.equal(taken.fulfillment, 'vendor_delivery');
  assert.equal(String(taken.kitchen_courier.staff_id), staff.courier.id);
  const second = await h.api('POST', `/vendor/orders/${id}/courier/take`, { token: staff.courier2.token });
  assert.equal(second.status, 409, 'first come, first served');
  assert.match(second.body.error.message, /already took/);

  const mine = ok(await h.api('GET', `/orders/${id}`, { token: buyer.token }));
  assert.ok(mine.pickup?.code, 'the customer has the code to give the courier');

  await cookIt(id);
  const readyAlert = await models.StaffNotification.findOne({ vendor_id: K.vendor._id, title: `Collect ${order.order_number}: it's ready` }).lean();
  assert.deepEqual(readyAlert?.recipients?.staff_ids, [staff.courier.id], 'the courier hears it is ready');
  assert.equal(await models.Delivery.countDocuments({ order_id: id }), 0, 'still no KitchenLink worker');

  ok(await h.api('PATCH', `/vendor/orders/${id}/courier/status`, { token: staff.courier.token, body: { status: 'in_transit' } }));
  ok(await h.api('POST', `/vendor/orders/${id}/collect`, { token: staff.courier.token, body: { pickup_code: mine.pickup.code } }));
  await settle();
  const done = await models.Order.findById(id).lean();
  assert.equal(done.status, 'delivered');
  assert.equal(done.kitchen_courier.status, 'delivered');
  assert.equal(done.rider_payout_rwf, 0, 'no KitchenLink worker to pay');
  assert.equal(done.vendor_payout_rwf, done.subtotal_rwf - done.commission_rwf + fee, 'the kitchen keeps the delivery fee (no commission on it)');
});

test('nobody takes it in time: it goes to KitchenLink workers, and the kitchen hears so', async () => {
  await setFirst(true);
  const { id } = await deliveryOrder();
  assert.equal(await offeredToRider(id), false);
  ok(await h.api('PATCH', `/vendor/orders/${id}/status`, { token: owner, body: { status: 'accepted' } }));
  await settle();
  await courierOffers.sweep(new Date(Date.now() + 6 * 60000));
  await settle();
  const order = await models.Order.findById(id).lean();
  assert.ok(order.kitchen_offer.released_at, 'released');
  assert.equal(order.fulfillment, 'delivery');
  assert.ok(await offeredToRider(id), 'KitchenLink workers are offered it');
  assert.ok(await models.StaffNotification.exists({ vendor_id: K.vendor._id, title: `${order.order_number} went to KitchenLink delivery workers` }));
  const late = await h.api('POST', `/vendor/orders/${id}/courier/take`, { token: staff.courier.token });
  assert.equal(late.status, 409);
  // A worker accepts: the kitchen can no longer take it.
  const delivery = await models.Delivery.findOne({ order_id: id }).lean();
  ok(await h.api('POST', `/driver/deliveries/${delivery._id}/accept`, { token: rider.token }));
  const refused = await h.api('PUT', `/vendor/orders/${id}/courier`, { token: staff.coordinator.token, body: { staff_id: staff.courier2.id } });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, 'DRIVER_ASSIGNED');
  ok(await h.api('PATCH', `/driver/availability`, { token: rider.token, body: { is_online: false } }));
  ok(await h.api('PATCH', `/driver/availability`, { token: rider.token, body: { is_online: true } }));
});

test('setting off: a coordinator can still give a waiting nearby order to a courier, and send it back to KitchenLink', async () => {
  await setFirst(false);
  const { id } = await deliveryOrder();
  assert.ok(await offeredToRider(id), 'KitchenLink workers first, as before');
  const tooEarly = await h.api('PUT', `/vendor/orders/${id}/courier`, { token: staff.coordinator.token, body: { staff_id: staff.courier2.id } });
  assert.equal(tooEarly.body.error?.code, 'ORDER_NOT_ACCEPTED', 'not before the kitchen accepts');
  ok(await h.api('PATCH', `/vendor/orders/${id}/status`, { token: owner, body: { status: 'accepted' } }));
  ok(await h.api('PUT', `/vendor/orders/${id}/courier`, { token: staff.coordinator.token, body: { staff_id: staff.courier2.id } }));
  let order = await models.Order.findById(id).lean();
  assert.equal(order.fulfillment, 'vendor_delivery');
  assert.equal(await models.Delivery.countDocuments({ order_id: id }), 0, 'withdrawn from KitchenLink workers');
  assert.equal(await offeredToRider(id), false);
  const assigned = await models.StaffNotification.findOne({ vendor_id: K.vendor._id, title: `Deliver ${order.order_number}` }).lean();
  assert.deepEqual(assigned?.recipients?.staff_ids, [staff.courier2.id]);

  ok(await h.api('POST', `/vendor/orders/${id}/courier/release`, { token: staff.coordinator.token, body: { reason: 'Our courier is busy' } }));
  order = await models.Order.findById(id).lean();
  assert.equal(order.fulfillment, 'delivery');
  assert.equal(order.kitchen_courier, null);
  if (order.settlement_status === 'held') assert.equal(order.rider_payout_rwf, order.delivery_fee_rwf, 'the fee goes back to the delivery worker');
  assert.ok(await offeredToRider(id), 'back with KitchenLink workers');
  const courierView = await h.api('POST', `/vendor/orders/${id}/courier/release`, { token: staff.courier.token });
  assert.equal(courierView.status, 403, 'a courier cannot send orders away');
});

test('turning a module on gives the kitchen its starting roles; store orders alert and count for store staff', async () => {
  ok(await h.api('PUT', '/vendor/modules/store', { token: owner, body: { enabled: true } }));
  ok(await h.api('PUT', '/vendor/modules/programmes', { token: owner, body: { enabled: true } }));
  const { roles } = ok(await h.api('GET', '/vendor/roles', { token: owner }));
  const names = roles.map((r) => r.name);
  for (const n of ['Store Manager', 'Store Staff', 'Programmes Manager', 'Instructor / Trainer']) assert.ok(names.includes(n), `${n} role`);
  const again = ok(await h.api('GET', '/vendor/roles', { token: owner })).roles;
  assert.equal(again.filter((r) => r.name === 'Store Manager').length, 1, 'created once');

  const storeRole = roles.find((r) => r.name === 'Store Staff');
  phone += 1;
  const s = ok(await h.api('POST', '/vendor/staff', { token: owner, body: { name: 'Packer', phone: `0${phone}`, role_ids: [storeRole.id] } }), 201);
  const packer = signToken({ sub: String(K.vendor._id), role: 'vendor', staff_id: s.id });
  const product = ok(await h.api('POST', '/vendor/store/products', { token: owner, body: { name: 'Mug', price_rwf: 4000, stock: 5, status: 'published' } }), 201);
  const buyer = await h.createCustomer('Store buyer');
  ok(await h.api('POST', '/cart', { token: buyer.token, body: { product_id: product.id, quantity: 1 } }));
  const placed = ok(await h.api('POST', '/orders/checkout', { token: buyer.token, body: { fulfillment: 'pickup', ...pay } }));
  await settle();
  const counts = ok(await h.api('GET', '/vendor/workspace', { token: packer })).counts;
  assert.equal(counts.new_store_orders, 1, 'the store’s dashboard rings for it');
  assert.equal(counts.store_to_pack, 1);
  assert.ok(await models.StaffNotification.exists({ vendor_id: K.vendor._id, alert_type: 'store', title: `New store order: ${placed.order_number}`, 'recipients.permission': 'picking.view_tasks' }));
  // …and it reaches the Store Staff role (store.orders covers picking.view_tasks).
  const inbox = ok(await h.api('GET', '/vendor/inbox', { token: packer }));
  assert.ok(JSON.stringify(inbox).includes(`New store order: ${placed.order_number}`), 'store staff get the alert');
});

test('a products-only delivery: the store accepting it opens it to couriers; the customer reads "products", not "food"', async () => {
  await setFirst(true);
  const product = ok(await h.api('POST', '/vendor/store/products', { token: owner, body: { name: 'Grinder', price_rwf: 30000, stock: 3, status: 'published' } }), 201);
  phone += 1;
  const roles = ok(await h.api('GET', '/vendor/roles', { token: owner })).roles;
  const s = ok(await h.api('POST', '/vendor/staff', { token: owner, body: { name: 'Store hand', phone: `0${phone}`, role_ids: [roles.find((r) => r.name === 'Store Staff').id] } }), 201);
  const storeStaff = signToken({ sub: String(K.vendor._id), role: 'vendor', staff_id: s.id });
  const buyer = await h.createCustomer('Product buyer');
  ok(await h.api('POST', '/cart', { token: buyer.token, body: { product_id: product.id, quantity: 1 } }));
  const placed = ok(await h.api('POST', '/orders/checkout', { token: buyer.token, body: { delivery_location: h.NEARBY_ADDRESS, ...pay } }));
  await settle();
  let mine = ok(await h.api('GET', `/orders/${placed.id}`, { token: buyer.token }));
  assert.equal(mine.contents, 'products');
  assert.equal((await models.Order.findById(placed.id).lean()).kitchen_offer.until, null);

  ok(await h.api('PATCH', `/vendor/store/orders/${placed.id}/status`, { token: storeStaff, body: { status: 'accepted' } }));
  await settle();
  assert.ok((await models.Order.findById(placed.id).lean()).kitchen_offer.until > new Date(), 'the store accepting it opens it to couriers');
  ok(await h.api('PATCH', `/vendor/store/orders/${placed.id}/status`, { token: storeStaff, body: { status: 'preparing' } }));
  mine = ok(await h.api('GET', `/orders/${placed.id}`, { token: buyer.token }));
  assert.equal(mine.status_label, 'Preparing your products');
  const accepted = await models.Notification.findOne({ customer_id: buyer.customer.id, title: 'Order accepted' }).lean();
  if (accepted) assert.match(accepted.body, /packing/);
});
