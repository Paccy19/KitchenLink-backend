// Snapshot of the delivery worker flows (services/deliveryService.js),
// recorded before its readability refactor (B7) so the refactor can prove
// nothing changed. Each step records the response and, for the order
// involved, its Order, Delivery and ledger entries, plus the
// state of every test driver. Ids, times, codes, hashes and phone numbers are
// masked; clock-dependent checks (late pickups) run with a fixed "now".
//
// After an intended change, re-record with:
//   UPDATE_SNAPSHOTS=1 node --test test/api/delivery.snapshot.test.js
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
// The snapshot records the dispatch radius, so pin it before the test server
// loads the config: otherwise it comes from each machine's .env (8 locally,
// the code default 7.5 in CI, which has no .env), and CI fails on "radius_km".
process.env.DELIVERY_RADIUS_KM = '8';
const h = require('../helpers/testServer');

const SNAPSHOT_FILE = path.join(__dirname, '__snapshots__', 'delivery.snapshot.json');
const MINUTE_MS = 60 * 1000;

let models;
let config;
let signToken;
let deliveryService;
let setTestTransport;
let kitchen;
let vendorToken;
const outbox = [];
const drivers = {};
const steps = [];

/* ------------------------------- recording ------------------------------- */

const { mask: sharedMask } = require('../helpers/snapshotMask');
// The shared masks, plus delivery codes (any six digits) and test customer emails.
const mask = (text) =>
  sharedMask(text)
    .replace(/"code":"\d{4,6}"/g, '"code":"<code>"')
    .replace(/\b\d{6}\b/g, '<six_digits>')
    .replace(/customer\d+\.\d+@/g, 'customer<n>@');
const masked = (value) => JSON.parse(mask(JSON.stringify(value === undefined ? null : value)));

async function settle() {
  let last = '';
  for (let stable = 0, tries = 0; stable < 3 && tries < 40; tries += 1) {
    const counts = await Promise.all([models.Delivery, models.Notification, models.Transaction, models.Order].map((m) => m.countDocuments()));
    const now = `${counts.join(',')}|${JSON.stringify(await models.Delivery.find().select('status driver_id dispatch.offered_driver_ids').lean())}`;
    stable = now === last ? stable + 1 : 0;
    last = now;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const byText = (a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b));
const sortOffers = (delivery) => {
  const dispatch = delivery.dispatch && { ...delivery.dispatch };
  if (dispatch) {
    for (const key of Object.keys(dispatch)) {
      if (Array.isArray(dispatch[key])) dispatch[key] = masked(dispatch[key]).sort(byText);
    }
  }
  return dispatch ? { ...delivery, dispatch } : delivery;
};

async function records(orderId) {
  const strip = ({ __v, ...rest }) => rest;
  const driverState = await models.Driver.find({ _id: { $in: Object.values(drivers).map((d) => d.driver._id) } })
    .select('name status is_online is_available active_deliveries_count completed_deliveries total_earnings_rwf available_balance_rwf')
    .sort({ name: 1 })
    .lean();
  if (!orderId) return { drivers: driverState.map(strip) };
  const [order, deliveries, ledger] = await Promise.all([
    models.Order.findById(orderId).select('status status_history payment_status settlement_status rider_payout_rwf vendor_payout_rwf commission_rwf delivery_fee_rwf rider driver_id cancelled_at cancel_reason').lean(),
    models.Delivery.find({ order_id: orderId }).sort({ _id: 1 }).lean(),
    models.Transaction.find({ order_id: orderId }).sort({ _id: 1 }).lean(),
  ]);
  return {
    order: order && strip(order),
    // Offers go to several workers at once, so their order in the lists is not meaningful.
    deliveries: deliveries.map(strip).map(sortOffers),
    ledger: ledger.map((t) => ({ type: t.type, direction: t.direction, status: t.status, amount_rwf: t.amount_rwf, description: t.description })),
    drivers: driverState.map(strip),
  };
}

async function step(name, res, orderId) {
  await settle();
  steps.push({ name, status: res.status, body: masked(res.body), records: masked(await records(orderId)) });
  return res.body;
}

/** Records a direct service call (background jobs that have no endpoint). */
async function job(name, fn, orderId) {
  let res;
  try {
    res = { status: 'ok', body: await fn() };
  } catch (error) {
    res = { status: 'error', body: { code: error.code, message: error.message } };
  }
  return step(name, res, orderId);
}

/* --------------------------------- setup --------------------------------- */

const NEAR = { latitude: -1.9445, longitude: 30.0625 };
const FAR = { latitude: -2.6, longitude: 29.74 };

async function createDriver(name, phoneSuffix) {
  const doc = await models.Driver.create({ name, phone: `+2507300${String(phoneSuffix).padStart(5, '0')}`, verification_status: 'approved' });
  return { driver: doc.toObject(), token: signToken({ sub: String(doc._id), role: config.delivery.jwtRole }) };
}
const as = (name) => drivers[name].token;
const goOnline = async (name, where) => {
  await h.api('PATCH', '/driver/availability', { token: as(name), body: { is_online: true } });
  return h.api('PATCH', '/driver/location', { token: as(name), body: { ...where, accuracy_m: 12, heading: 90.4, speed_mps: 3.14 } });
};
const vendorStatus = (orderId, status) => h.api('PATCH', `/vendor/orders/${orderId}/status`, { token: vendorToken, body: { status } });
const confirm = (name, deliveryId, code) => h.api('POST', `/driver/deliveries/${deliveryId}/confirm-delivery`, { token: as(name), body: { otp_code: code } });

let customer;
let email;
async function placeOrder(note) {
  await h.api('POST', '/cart', { token: customer.token, body: { menu_item_id: String(kitchen.items[0]._id), quantity: 1 } });
  const res = await h.api('POST', '/orders/checkout', { token: customer.token, body: { delivery_location: { ...h.NEARBY_ADDRESS, note }, ...h.MOBILE_MONEY } });
  return res;
}
const deliveryOf = async (orderId) => models.Delivery.findOne({ order_id: orderId }).lean();
const codeSentAfter = (count) => {
  const mail = outbox.slice(count).find((message) => message.to === email);
  return mail ? mail.text.match(/ is (\d{6})\b/)[1] : null;
};

// Notifications are sent in the background, so they are recorded when sent
// (every notify* call, masked) and compared as one sorted list at the end.
const notificationsSent = [];
function recordNotifications(service) {
  for (const key of Object.getOwnPropertyNames(Object.getPrototypeOf(service))) {
    if (!key.startsWith('notify') || typeof service[key] !== 'function') continue;
    const original = service[key].bind(service);
    service[key] = (...args) => {
      notificationsSent.push(JSON.stringify(masked({ notify: key, args })));
      return original(...args);
    };
  }
}

before(async () => {
  await h.start();
  recordNotifications(require('../../src/services/notificationService'));
  models = require('../../src/models');
  config = require('../../src/config');
  ({ signToken } = require('../../src/utils/jwt'));
  deliveryService = require('../../src/services/deliveryService');
  ({ setTestTransport } = require('../../src/utils/email'));
  setTestTransport((message) => {
    outbox.push(message);
    return { status: 'sent' };
  });
  kitchen = await h.createKitchen({ name: 'Delivery Snapshot Kitchen', phone: '0788000222', delivery_available: true, estimated_prep_time: 15, dishes: [{ name: 'Matoke', price_rwf: 5000 }] });
  vendorToken = signToken({ sub: String(kitchen.vendor._id), role: config.vendor.jwtRole });
  customer = await h.createCustomer('Delivery Customer');
  email = "delivery.customer@kitchenlink.test"; // fixed: its masked form appears in messages
  await models.Customer.updateOne({ _id: customer.customer.id }, { $set: { email, email_verified_at: new Date() } });
  drivers.amani = await createDriver('Amani', 1);
  drivers.bosco = await createDriver('Bosco', 2);
  drivers.claude = await createDriver('Claude far away', 3);
  drivers.diane = await createDriver('Diane', 4);
});

after(async () => {
  setTestTransport(null);
  await h.stop();
});

/* ---------------------------------- flows ---------------------------------- */

test('delivery flows give exactly the recorded responses and records', async () => {
  // Workers come online.
  await step('amani online near the kitchen', await goOnline('amani', NEAR));
  await step('bosco online near the kitchen', await goOnline('bosco', NEAR));
  await step('claude online far away', await goOnline('claude', FAR));
  await step('location outside Rwanda', await h.api('PATCH', '/driver/location', { token: as('amani'), body: { latitude: 0.3, longitude: 32.5 } }));
  await step('location missing', await h.api('PATCH', '/driver/location', { token: as('amani'), body: {} }));
  await step('availability: bad value', await h.api('PATCH', '/driver/availability', { token: as('amani'), body: { is_online: 'maybe' } }));

  // An order is offered to nearby workers; one says no, one accepts, one is too late.
  const first = (await step('order 1 placed', await placeOrder('Gate A'))).id;
  await step('amani sees the offer', await h.api('GET', '/driver/deliveries/available', { token: as('amani') }), first);
  await step('claude (far) sees nothing', await h.api('GET', '/driver/deliveries/available', { token: as('claude') }), first);
  const d1 = String((await deliveryOf(first))._id);
  await step('bosco rejects', await h.api('POST', `/driver/deliveries/${d1}/reject`, { token: as('bosco') }), first);
  await step('amani accepts', await h.api('POST', `/driver/deliveries/${d1}/accept`, { token: as('amani') }), first);
  await step('bosco accepts too late', await h.api('POST', `/driver/deliveries/${d1}/accept`, { token: as('bosco') }), first);
  await step('accept: bad id', await h.api('POST', '/driver/deliveries/nope/accept', { token: as('bosco') }), null);
  await step('amani active', await h.api('GET', '/driver/deliveries/active', { token: as('amani') }), first);
  await step('picked up before ready', await h.api('PATCH', `/driver/deliveries/${d1}/status`, { token: as('amani'), body: { status: 'picked_up' } }), first);

  // The kitchen gets it ready; the code goes to the customer.
  await step('kitchen accepts', await vendorStatus(first, 'accepted'), first);
  await step('kitchen preparing', await vendorStatus(first, 'preparing'), first);
  const sentBefore = outbox.length;
  await step('kitchen ready', await vendorStatus(first, 'ready'), first);
  const code = codeSentAfter(sentBefore);
  await step('picked up', await h.api('PATCH', `/driver/deliveries/${d1}/status`, { token: as('amani'), body: { status: 'picked_up' } }), first);
  await step('customer cannot cancel after pickup', await h.api('POST', `/orders/${first}/cancel`, { token: customer.token, body: {} }), first);
  await step('status: unknown', await h.api('PATCH', `/driver/deliveries/${d1}/status`, { token: as('amani'), body: { status: 'flying' } }), first);
  await step('out for delivery', await h.api('PATCH', `/driver/deliveries/${d1}/status`, { token: as('amani'), body: { status: 'out_for_delivery' } }), first);
  await step('delivered without the code', await h.api('PATCH', `/driver/deliveries/${d1}/status`, { token: as('amani'), body: { status: 'delivered' } }), first);
  await step('confirm: wrong code', await confirm('amani', d1, code === '111111' ? '222222' : '111111'), first);
  await step('confirm: another worker', await confirm('bosco', d1, code), first);
  await step('confirm: no code', await confirm('amani', d1, ''), first);
  await step('confirm: right code', await confirm('amani', d1, code), first);
  await step('confirm: again', await confirm('amani', d1, code), first);
  await step('amani stats', await h.api('GET', '/driver/stats', { token: as('amani') }));
  await step('amani history', await h.api('GET', '/driver/deliveries/history', { token: as('amani') }));
  await step('amani earnings', await h.api('GET', '/driver/deliveries/earnings', { token: as('amani') }));
  await step('amani earnings: bad period', await h.api('GET', '/driver/deliveries/earnings?period=century', { token: as('amani') }));

  // Late pickup: warned, then flagged, then handed to someone else.
  const second = (await step('order 2 placed', await placeOrder('Gate B'))).id;
  await vendorStatus(second, 'accepted');
  await vendorStatus(second, 'preparing');
  await step('order 2 ready', await vendorStatus(second, 'ready'), second);
  const d2 = String((await deliveryOf(second))._id);
  await step('bosco accepts order 2', await h.api('POST', `/driver/deliveries/${d2}/accept`, { token: as('bosco') }), second);
  const rules = (await models.DeliverySettings.findOne().lean()) || {};
  void rules;
  const accepted = await deliveryOf(second);
  const at = (minutes) => new Date(new Date(accepted.pickup_started_at).getTime() + minutes * MINUTE_MS + 1000);
  const warnMin = Math.round((new Date(accepted.pickup_warn_at) - new Date(accepted.pickup_started_at)) / MINUTE_MS);
  const dueMin = Math.round((new Date(accepted.pickup_due_at) - new Date(accepted.pickup_started_at)) / MINUTE_MS);
  const reassignMin = Math.round((new Date(accepted.pickup_reassign_at) - new Date(accepted.pickup_started_at)) / MINUTE_MS);
  await job('late check: before the warning', () => deliveryService.checkLatePickups(at(warnMin - 1)), second);
  await job('late check: warning', () => deliveryService.checkLatePickups(at(warnMin)), second);
  await job('late check: warning again', () => deliveryService.checkLatePickups(at(warnMin)), second);
  await job('late check: late', () => deliveryService.checkLatePickups(at(dueMin + 2)), second);
  await goOnline('diane', NEAR);
  await job('late check: reassigned', () => deliveryService.checkLatePickups(at(reassignMin + 1)), second);
  await step('bosco active after losing it', await h.api('GET', '/driver/deliveries/active', { token: as('bosco') }), second);
  await step('diane sees the re-offer', await h.api('GET', '/driver/deliveries/available', { token: as('diane') }), second);
  await step('diane accepts', await h.api('POST', `/driver/deliveries/${d2}/accept`, { token: as('diane') }), second);
  await step('diane goes offline mid-delivery', await h.api('PATCH', '/driver/availability', { token: as('diane'), body: { is_online: false } }), second);

  // Admin hands it to a named worker.
  const order2 = await models.Order.findById(second).lean();
  await job('admin reassign to amani', async () => (await deliveryService.adminReassign(order2, (await models.Driver.findById(drivers.amani.driver._id).lean()), { reason: 'Called the worker' })) && 'reassigned', second);
  await step('amani picks it up', await h.api('PATCH', `/driver/deliveries/${d2}/status`, { token: as('amani'), body: { status: 'picked_up' } }), second);
  await job('admin reassign after pickup', async () => deliveryService.adminReassign(await models.Order.findById(second).lean(), drivers.bosco.driver), second);

  // Cancelled while the kitchen cooks: the worker who accepted early is released.
  const third = (await step('order 3 placed', await placeOrder('Gate C'))).id;
  const d3 = String((await deliveryOf(third))._id);
  await step('bosco accepts order 3 while it cooks', await h.api('POST', `/driver/deliveries/${d3}/accept`, { token: as('bosco') }), third);
  await step('customer cancels order 3 (bosco released)', await h.api('POST', `/orders/${third}/cancel`, { token: customer.token, body: { reason: 'Wrong address' } }), third);
  await step('amani: available after cancel', await h.api('GET', '/driver/deliveries/available', { token: as('amani') }), third);

  // Background jobs with nothing to do, and with expired offers.
  const fourth = (await step('order 4 placed', await placeOrder('Gate D'))).id;
  await models.Delivery.updateOne({ order_id: fourth }, { $set: { 'dispatch.offer_expires_at': new Date(Date.now() - MINUTE_MS) } });
  await job('expire stale offers', () => deliveryService.expireStaleOffers(), fourth);
  await job('dispatch again', () => deliveryService.dispatch({ orderId: fourth }), fourth);
  await job('dispatch: unknown order', () => deliveryService.dispatch({ orderId: '000000000000000000000000' }), null);
  await job('assert cancellable: no delivery accepted', () => deliveryService.assertCancellable(fourth).then(() => 'ok'), fourth);

  /* ------------------------------ compare ------------------------------ */
  await settle();
  steps.push({ name: 'notifications sent (sorted)', notifications: notificationsSent.sort().map((n) => JSON.parse(n)) });
  const text = (value) => JSON.stringify(value, null, 2);
  if (process.env.UPDATE_SNAPSHOTS === '1') {
    fs.mkdirSync(path.dirname(SNAPSHOT_FILE), { recursive: true });
    fs.writeFileSync(SNAPSHOT_FILE, `${text(steps)}\n`);
    return;
  }
  assert.ok(fs.existsSync(SNAPSHOT_FILE), 'No snapshot recorded yet: run with UPDATE_SNAPSHOTS=1 first.');
  const expected = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'));
  assert.deepEqual(steps.map((s) => s.name), expected.map((s) => s.name), 'the list of steps changed');
  steps.forEach((actual, i) => assert.equal(text(actual), text(expected[i]), `delivery output changed at step "${actual.name}"`));
});
