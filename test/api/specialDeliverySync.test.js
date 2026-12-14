// An order with an agreed special delivery keeps the request in step when it
// is delivered or cancelled (the Order model's syncSpecialDelivery hook).
// When the update itself changes the status, that sync is finished when the
// change answers: the request read straight after already follows the order.
// Other updates never wait for it.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const osrm = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ code: 'Ok', routes: [{ distance: 130000, duration: 3600 }] }));
});

let h;
let models;
let caterer;
let caterTok;

const DAY_MS = 24 * 60 * 60 * 1000;
const PACKAGE = {
  id: 'wedding1',
  name: 'Wedding buffet',
  enabled: true,
  tiers: [{ min_guests: 50, max_guests: 300, price_per_plate_rwf: 5000 }],
  menu: ['Rice', 'Beef'],
};

before(async () => {
  await new Promise((resolve) => osrm.listen(0, '127.0.0.1', resolve));
  process.env.ROUTING_PROVIDER = 'osrm';
  process.env.OSRM_URL = `http://127.0.0.1:${osrm.address().port}`;
  process.env.OSRM_MIN_INTERVAL_MS = '0';
  h = require('../helpers/testServer');
  models = require('../../src/models');
  const config = require('../../src/config');
  const { signToken } = require('../../src/utils/jwt');
  await h.start();
  await require('../../src/services/bigEventDeliverySettingsService').load();
  ({ vendor: caterer } = await h.createKitchen({
    name: 'Sync Caterer',
    event_package: { enabled: true, packages: [PACKAGE] },
    // Kigali only: Huye (≈ 130 km) is outside, so it needs a special delivery.
    delivery_coverage: { big_event_enabled: true, areas: [{ id: 'radius01', kind: 'radius', radius_km: 20 }] },
  }));
  caterTok = signToken({ sub: String(caterer._id), role: config.vendor.jwtRole });
});
after(async () => {
  await h.stop();
  await new Promise((resolve) => osrm.close(resolve));
});

const vendorApi = (method, path, body) => h.api(method, `/vendor/special-deliveries${path}`, { token: caterTok, body });
let point = 0;

/** A customer with a deposit-paid event order, delivery agreed at 50,000 RWF. */
async function bookedAgreement() {
  point += 1;
  const venue = { address: 'Huye, Ngoma sector', latitude: -2.6 - point * 0.001, longitude: 29.74 };
  const body = {
    vendor_id: String(caterer._id),
    package_id: 'wedding1',
    guests: 100,
    fulfillment: 'delivery',
    delivery_location: venue,
    event_at: new Date(Date.now() + 10 * DAY_MS).toISOString(),
  };
  const { token } = await h.createCustomer();
  const req = await h.api('POST', '/special-deliveries', { token, body });
  assert.equal(req.status, 201, JSON.stringify(req.body));
  const id = req.body.id;
  await vendorApi('POST', `/${id}/accept-negotiation`, {});
  const q = await vendorApi('POST', `/${id}/quotations`, { fee_rwf: 50000, arrangements: ['rented_vehicle'], arrangement_description: 'Rented van' });
  await h.api('POST', `/special-deliveries/${id}/quotations/${q.body.active_quotation.id}/accept`, { token });
  const order = await h.api('POST', '/orders/event-checkout', { token, body: { ...body, ...h.MOBILE_MONEY, special_delivery_request_id: id } });
  assert.equal(order.status, 200, JSON.stringify(order.body));
  return { token, requestId: id, order: order.body };
}

test('the customer cancels an order with an agreed special delivery: the request is cancelled when the cancel answers', async () => {
  const { token, requestId, order } = await bookedAgreement();
  const cancelled = await h.api('POST', `/orders/${order.id}/cancel`, { token, body: { reason: 'Plans changed' } });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  const request = await models.SpecialDeliveryRequest.findById(requestId).lean();
  assert.equal(request.status, 'customer_cancelled');
});

test('an update that does not change the order status never waits for the sync', async () => {
  const specialDeliveryService = require('../../src/services/specialDeliveryService');
  const { order } = await bookedAgreement();
  // The order is already in a synced status; a later note must not wait for a (slow) sync.
  await models.Order.updateOne({ _id: order.id }, { $set: { status: 'cancelled' } });
  const original = specialDeliveryService.syncWithOrder;
  specialDeliveryService.syncWithOrder = () => new Promise((resolve) => setTimeout(resolve, 2000));
  try {
    const startedAt = Date.now();
    await models.Order.findOneAndUpdate({ _id: order.id }, { $set: { special_text: 'a later note' } });
    assert.ok(Date.now() - startedAt < 1000, `a non-status update took ${Date.now() - startedAt} ms`);
  } finally {
    specialDeliveryService.syncWithOrder = original;
  }
});
