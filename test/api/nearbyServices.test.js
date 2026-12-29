// My Neighbour → Nearby Services (Dec 22):
// - Starting categories (Barbershop, Beauty & Salon, Laundry, Car Wash, Home
//   Cleaning, Spa & Massage) with suggested services; providers can add their own.
// - A listing: name, fixed price, duration, location, opening hours; the server
//   works out free slots and never lets two people book the same time.
// - Paid in the app (simulated mobile money here), confirmed when paid, the
//   money held until the job is done (the customer's code), then the provider's
//   share goes to their balance minus the platform fee. Cancellation rules,
//   refunds through the refunds queue, payouts by an admin. The books balance.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let ledger;
let adminToken;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const balanced = async (when) => assert.equal((await ledger.snapshot()).unreconciled_rwf, 0, `the books balance (${when})`);
const ALL_WEEK = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: '00:00', close: '23:55' }));
const tomorrow = () => new Date(Date.now() + 2 * 3600000 + 86400000).toISOString().slice(0, 10);

const listing = (token, body = {}) => h.api('POST', '/neighbour/services', {
  token,
  body: { category: 'barbershop', name: 'Haircut', price_rwf: 3000, duration_minutes: 30, location: { label: 'Kimironko market', lat: -1.95, lng: 30.12 }, hours: ALL_WEEK, ...body },
});

async function slotFor(token, serviceId, index = 0) {
  const res = ok(await h.api('GET', `/neighbour/services/${serviceId}/slots?date=${tomorrow()}`, { token }));
  assert.ok(res.slots.length > index, 'free slots tomorrow');
  return res.slots[index];
}

async function paidBooking() {
  const provider = await h.createCustomer('Eric Barber');
  const customer = await h.createCustomer('Aline Customer');
  const service = ok(await listing(provider.token), 201).service;
  const slot = await slotFor(customer.token, service.id);
  const res = ok(await h.api('POST', `/neighbour/services/${service.id}/bookings`, { token: customer.token, body: { starts_at: slot.starts_at, phone: '0788123456', note: 'Short on the sides' } }), 201);
  return { provider, customer, service, slot, booking: res.booking, payment: res.payment };
}

before(async () => {
  await h.start();
  models = require('../../src/models');
  ledger = require('../../src/services/platformLedgerService');
  const { hashPassword } = require('../../src/utils/password');
  const email = `svc-admin-${process.pid}@kitchenlink.test`;
  await models.Admin.create({ name: 'Svc Admin', email, password_hash: await hashPassword('Admin-Password-2026!'), role: 'super_admin', status: 'active', is_active: true, two_factor_enabled: false, uses_default_password: false });
  adminToken = ok(await h.api('POST', '/admin/auth/login', { body: { email, password: 'Admin-Password-2026!' } })).token;
});
after(h.stop);

test('the six starting categories come with suggested services, and custom categories show up once used', async () => {
  const a = await h.createCustomer('Cat Viewer');
  const res = ok(await h.api('GET', '/neighbour/services/categories', { token: a.token }));
  assert.deepEqual(res.categories.map((c) => c.name), ['Barbershop', 'Beauty & Salon', 'Laundry Services', 'Car Wash', 'Home Cleaning', 'Spa & Massage']);
  // Suggestions are the category's templates (service menus): the original four first.
  assert.deepEqual(res.categories[0].suggestions.slice(0, 4), ['Haircut', 'Shaving', 'Beard trimming', 'Hair washing']);
  assert.equal(res.policy.platform_fee_percent, 10);

  // A service that is not in the list: the provider names the category.
  ok(await listing(a.token, { category: 'other', category_name: 'Tailoring', name: 'Dress fitting', price_rwf: 5000, duration_minutes: 45 }), 201);
  const again = ok(await h.api('GET', '/neighbour/services/categories', { token: a.token }));
  assert.ok(again.other_categories.some((c) => c.name === 'Tailoring'));
  const found = ok(await h.api('GET', '/neighbour/services?category=other&category_name=tailoring', { token: a.token }));
  assert.ok(found.services.some((s) => s.name === 'Dress fitting' && s.category_label === 'Tailoring'));
});

test('listings are validated and only their provider can change them', async () => {
  const p = await h.createCustomer('Val Provider');
  const other = await h.createCustomer('Val Other');
  assert.equal((await listing(p.token, { category: 'nope' })).status, 400);
  assert.equal((await listing(p.token, { category: 'other', category_name: '' })).status, 400);
  assert.equal((await listing(p.token, { price_rwf: 10 })).status, 400);
  assert.equal((await listing(p.token, { duration_minutes: 7 })).status, 400);
  assert.equal((await listing(p.token, { location: { label: '' } })).status, 400);
  assert.equal((await listing(p.token, { hours: [{ day: 1, open: '10:00', close: '09:00' }] })).status, 400);
  assert.equal((await listing(p.token, { duration_minutes: 120, hours: [{ day: 1, open: '10:00', close: '11:00' }] })).status, 400, 'hours shorter than the service');

  const created = ok(await listing(p.token, { hours: undefined }), 201).service;
  assert.equal(created.hours.length, 6, 'Monday to Saturday by default');
  assert.equal(created.is_mine, true);
  assert.equal((await h.api('PUT', `/neighbour/services/${created.id}`, { token: other.token, body: { price_rwf: 100 } })).status, 404);
  const updated = ok(await h.api('PUT', `/neighbour/services/${created.id}`, { token: p.token, body: { price_rwf: 3500, status: 'paused' } })).service;
  assert.equal(updated.price_rwf, 3500);
  const list = ok(await h.api('GET', '/neighbour/services?category=barbershop', { token: other.token })).services;
  assert.ok(!list.some((s) => s.id === created.id), 'paused services are not listed');
  ok(await h.api('DELETE', `/neighbour/services/${created.id}`, { token: p.token }));
  assert.equal(ok(await h.api('GET', '/neighbour/services/mine', { token: p.token })).services.length, 0);
});

test('nearest services come first when the customer shares a location', async () => {
  const far = await h.createCustomer('Far Laundry');
  const near = await h.createCustomer('Near Laundry');
  const viewer = await h.createCustomer('Viewer');
  ok(await listing(far.token, { category: 'laundry', name: 'Washing far', location: { label: 'Musanze', lat: -1.5, lng: 29.6 } }), 201);
  ok(await listing(near.token, { category: 'laundry', name: 'Washing near', location: { label: 'Remera', lat: -1.955, lng: 30.11 } }), 201);
  const list = ok(await h.api('GET', '/neighbour/services?category=laundry&lat=-1.95&lng=30.1', { token: viewer.token })).services;
  assert.equal(list[0].name, 'Washing near');
  assert.ok(list[0].distance_km < list[1].distance_km);
});

test('booking: pick a free slot, pay, confirmed; the slot is gone for everyone else', async () => {
  const { provider, customer, service, slot, booking, payment } = await paidBooking();
  assert.equal(payment.payment_status, 'paid');
  assert.equal(booking.status, 'confirmed');
  assert.equal(booking.price_rwf, 3000);
  assert.match(booking.confirmation_code, /^\d{4}$/);
  assert.equal(booking.can_cancel, true);

  // The same time is no longer offered, and booking it again is refused.
  const free = ok(await h.api('GET', `/neighbour/services/${service.id}/slots?date=${tomorrow()}`, { token: customer.token })).slots;
  assert.ok(!free.some((s) => s.starts_at === slot.starts_at));
  const late = await h.createCustomer('Late Customer');
  const taken = await h.api('POST', `/neighbour/services/${service.id}/bookings`, { token: late.token, body: { starts_at: slot.starts_at, phone: '0788123456' } });
  assert.equal(taken.status, 409);
  assert.equal(taken.body.error.code, 'SLOT_TAKEN');
  // A provider cannot book themselves; times not offered are refused.
  assert.equal((await h.api('POST', `/neighbour/services/${service.id}/bookings`, { token: provider.token, body: { starts_at: free[0].starts_at, phone: '0788123456' } })).status, 400);
  assert.equal((await h.api('POST', `/neighbour/services/${service.id}/bookings`, { token: late.token, body: { starts_at: new Date(Date.now() + 86400000).toISOString().slice(0, 14) + '07:00.000Z', phone: '0788123456' } })).status, 409);

  // The provider sees it without the customer's code.
  const mine = ok(await h.api('GET', '/neighbour/bookings?as=provider', { token: provider.token })).bookings;
  assert.equal(mine[0].id, booking.id);
  assert.equal(mine[0].role, 'provider');
  assert.equal(mine[0].confirmation_code, undefined);
  assert.equal(mine[0].customer.display_name, 'Aline Customer');
  await balanced('paid and held');
});

test('the job is done with the customer\'s code: the provider is paid minus the platform fee, then withdraws', async () => {
  const { provider, customer, booking } = await paidBooking();
  // The booking is tomorrow, but the job is done today: the customer's code is enough, whatever the time.
  const asProvider = ok(await h.api('GET', `/neighbour/bookings/${booking.id}`, { token: provider.token })).booking;
  assert.ok(new Date(asProvider.starts_at).getTime() > Date.now() + 3600000);
  assert.equal(asProvider.can_complete, true);
  assert.equal(asProvider.complete_blocked, null);
  const wrong = await h.api('POST', `/neighbour/bookings/${booking.id}/complete`, { token: provider.token, body: { code: '0000' } });
  assert.equal(wrong.status, 400);
  assert.match(wrong.body.error.message, /code is not right/);
  const done = ok(await h.api('POST', `/neighbour/bookings/${booking.id}/complete`, { token: provider.token, body: { code: booking.confirmation_code } })).booking;
  assert.equal(done.status, 'completed');
  assert.equal(done.provider_earning_rwf, 2700);
  assert.equal(done.platform_fee_rwf, 300);
  await balanced('completed');

  const earnings = ok(await h.api('GET', '/neighbour/services/earnings', { token: provider.token }));
  assert.equal(earnings.balance_rwf, 2700);
  assert.equal((await h.api('POST', '/neighbour/services/payouts', { token: provider.token, body: { amount_rwf: 5000, phone: '0788123456' } })).status, 409);
  const payout = ok(await h.api('POST', '/neighbour/services/payouts', { token: provider.token, body: { amount_rwf: 2700, phone: '0788123456' } }), 201);
  await balanced('payout asked');
  const list = ok(await h.api('GET', '/admin/neighbour/service-payouts?status=processing', { token: adminToken })).items;
  assert.ok(list.some((w) => w.id === payout.id && w.provider.display_name === 'Eric Barber'));
  assert.equal((await h.api('POST', `/admin/neighbour/service-payouts/${payout.id}/complete`, { token: adminToken, body: {} })).status, 400, 'never sent without a reference');
  ok(await h.api('POST', `/admin/neighbour/service-payouts/${payout.id}/complete`, { token: adminToken, body: { reference: 'MOMO-123' } }));
  assert.equal(ok(await h.api('GET', '/neighbour/services/earnings', { token: provider.token })).payouts[0].status, 'completed');
  await balanced('payout sent');

  // The customer can't finish it twice.
  assert.equal((await h.api('POST', `/neighbour/bookings/${booking.id}/complete`, { token: customer.token })).status, 409);
});

test('cancelling: free in time (all back), late costs 50% to the provider, provider cancels refund everything', async () => {
  // In time: everything back through the refunds queue.
  const a = await paidBooking();
  const view = ok(await h.api('GET', `/neighbour/bookings/${a.booking.id}`, { token: a.customer.token })).booking;
  assert.equal(view.cancellation_fee_rwf, 0);
  const free = ok(await h.api('POST', `/neighbour/bookings/${a.booking.id}/cancel`, { token: a.customer.token, body: { reason: 'Changed plans' } }));
  assert.equal(free.refund_rwf, 3000);
  const refund = await models.Refund.findOne({ neighbour_booking_id: a.booking.id }).lean();
  assert.equal(refund.kind, 'neighbour_booking');
  assert.equal(refund.amount_rwf, 3000);
  await balanced('free cancel');
  ok(await h.api('PATCH', `/admin/refunds/${refund._id}`, { token: adminToken, body: { status: 'completed', reference: 'RF-1' } }));
  assert.equal((await models.NeighbourBooking.findById(a.booking.id).lean()).payment_status, 'refunded');
  await balanced('refund sent');
  // The slot is free again.
  const again = ok(await h.api('GET', `/neighbour/services/${a.service.id}/slots?date=${tomorrow()}`, { token: a.customer.token })).slots;
  assert.ok(again.some((s) => s.starts_at === a.slot.starts_at));

  // Late: 50% to the provider (minus the platform fee), the rest refunded.
  const b = await paidBooking();
  await models.NeighbourBooking.updateOne({ _id: b.booking.id }, { $set: { starts_at: new Date(Date.now() + 20 * 60000) } });
  assert.equal(ok(await h.api('GET', `/neighbour/bookings/${b.booking.id}`, { token: b.customer.token })).booking.cancellation_fee_rwf, 1500);
  const late = ok(await h.api('POST', `/neighbour/bookings/${b.booking.id}/cancel`, { token: b.customer.token }));
  assert.equal(late.fee_rwf, 1500);
  assert.equal(late.refund_rwf, 1500);
  assert.equal(ok(await h.api('GET', '/neighbour/services/earnings', { token: b.provider.token })).balance_rwf, 1350);
  await balanced('late cancel');

  // The provider cancels: everything back, nothing earned.
  const c = await paidBooking();
  const byProvider = ok(await h.api('POST', `/neighbour/bookings/${c.booking.id}/cancel`, { token: c.provider.token, body: { reason: 'Sick today' } }));
  assert.equal(byProvider.refund_rwf, 3000);
  assert.equal(byProvider.booking.cancelled_by, 'provider');
  assert.equal(ok(await h.api('GET', '/neighbour/services/earnings', { token: c.provider.token })).balance_rwf, 0);
  assert.equal((await h.api('POST', `/neighbour/bookings/${c.booking.id}/cancel`, { token: c.customer.token })).status, 409);
  await balanced('provider cancel');
});

test('only the two people in a booking can see it; admins see every booking', async () => {
  const { booking } = await paidBooking();
  const stranger = await h.createCustomer('Stranger');
  assert.equal((await h.api('GET', `/neighbour/bookings/${booking.id}`, { token: stranger.token })).status, 404);
  assert.equal((await h.api('POST', `/neighbour/bookings/${booking.id}/cancel`, { token: stranger.token })).status, 404);
  const all = ok(await h.api('GET', `/admin/neighbour/service-bookings?q=${booking.reference}`, { token: adminToken })).items;
  assert.equal(all[0].id, booking.id);
  assert.equal((await h.api('GET', '/neighbour/services/categories')).status, 401);
});

test('an unpaid booking frees its slot when its time to pay runs out', async () => {
  const provider = await h.createCustomer('Expiry Provider');
  const customer = await h.createCustomer('Expiry Customer');
  const service = ok(await listing(provider.token, { category: 'car_wash', name: 'Basic wash' }), 201).service;
  const slot = await slotFor(customer.token, service.id);
  const booking = await models.NeighbourBooking.create({
    reference: `SV-T${process.pid}`.slice(0, 9),
    listing_id: service.id,
    provider_identity_id: (await models.NeighbourListing.findById(service.id).lean()).provider_identity_id,
    customer_identity_id: (await models.AccountIdentity.findOne({ customer_id: customer.customer.id }).lean())._id,
    customer_id: customer.customer.id,
    price_rwf: 3000,
    duration_minutes: 30,
    starts_at: new Date(slot.starts_at),
    ends_at: new Date(new Date(slot.starts_at).getTime() + 30 * 60000),
    slot_hold: true,
    expires_at: new Date(Date.now() - 1000),
    confirmation_code: '1234',
  });
  const free = ok(await h.api('GET', `/neighbour/services/${service.id}/slots?date=${tomorrow()}`, { token: customer.token })).slots;
  assert.ok(free.some((s) => s.starts_at === slot.starts_at), 'the slot is offered again');
  assert.equal((await models.NeighbourBooking.findById(booking._id).lean()).status, 'expired');
});
