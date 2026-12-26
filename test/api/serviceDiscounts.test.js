// Nearby Services discounts (NEARBY_SERVICES_MENU.md, "Discounts"):
// - a provider puts a discount on one service (a percentage or an amount off,
//   optionally between two dates); customers see the discounted price with the
//   regular one crossed out; the live price and the booking take it off;
// - the booking keeps it in its snapshot: changing or removing the discount
//   later never changes a booking;
// - not for quotations; a super admin can switch discounts off for everyone.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let adminToken;
const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const fails = (res, status, code) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  if (code) assert.equal(res.body.error.code, code);
  return res.body;
};
const ALL_WEEK = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: '06:00', close: '22:00' }));
const PLACE = { label: 'Remera, KG 11 Ave', lat: -1.95, lng: 30.11 };
const rwandaDate = (days = 0) => new Date(Date.now() + 2 * 3600000 + days * 86400000).toISOString().slice(0, 10);

before(async () => {
  await h.start();
  const models = require('../../src/models');
  const { hashPassword } = require('../../src/utils/password');
  const email = `discount-admin-${process.pid}@kitchenlink.test`;
  await models.Admin.create({ name: 'Discount Admin', email, password_hash: await hashPassword('Admin-Password-2026!'), role: 'super_admin', status: 'active', is_active: true, two_factor_enabled: false, uses_default_password: false });
  adminToken = ok(await h.api('POST', '/admin/auth/login', { body: { email, password: 'Admin-Password-2026!' } })).token;
});
after(h.stop);

test('a discount shows on the card, comes off the live price and the booking, and the booking keeps it', async () => {
  const p = await h.createCustomer('Remera Barber');
  const c = await h.createCustomer('Barber Customer');
  const cut = ok(await h.api('POST', '/neighbour/services', { token: p.token, body: { category: 'barbershop', name: 'Haircut', price_rwf: 4000, duration_minutes: 30, location: PLACE, hours: ALL_WEEK, discount: { kind: 'percent', value: 25, ends_on: rwandaDate(7), label: 'Holiday price' } } }), 201).service;
  assert.deepEqual(cut.discount, { kind: 'percent', value: 25, starts_on: null, ends_on: rwandaDate(7), label: 'Holiday price' });

  // The customer's card: the price paid, the regular one crossed out, the provider's settings hidden.
  const seen = ok(await h.api('GET', `/neighbour/services/${cut.id}`, { token: c.token })).service;
  assert.equal(seen.price_label, 'RWF 3,000');
  assert.equal(seen.regular_price_label, 'RWF 4,000');
  assert.equal(seen.from_price_rwf, 3000);
  assert.equal(seen.discount_active, true);
  assert.equal(seen.discount_label, 'Holiday price');
  assert.equal(seen.discount, undefined);

  const price = ok(await h.api('POST', `/neighbour/services/${cut.id}/price`, { token: c.token, body: { selection: {} } }));
  assert.deepEqual([price.subtotal_rwf, price.discount_rwf, price.total_rwf, price.ready], [4000, 1000, 3000, true]);
  assert.equal(price.items[0].lines.at(-1).kind, 'discount');

  const { slots } = ok(await h.api('GET', `/neighbour/services/${cut.id}/slots?date=${rwandaDate(1)}`, { token: c.token }));
  // A total sent by the client is ignored.
  const booked = ok(await h.api('POST', `/neighbour/services/${cut.id}/bookings`, { token: c.token, body: { starts_at: slots[0].starts_at, phone: '0788123456', selection: {}, price_rwf: 1, total_rwf: 1 } }), 201);
  const b = booked.booking;
  assert.deepEqual([b.subtotal_rwf, b.discount_rwf, b.price_rwf], [4000, 1000, 3000]);
  assert.equal(b.items[0].discount_rwf, 1000);
  assert.equal(b.items[0].total_rwf, 3000);
  assert.deepEqual(b.items[0].lines.at(-1), { kind: 'discount', id: 'discount', name: 'Holiday price', quantity: 1, unit_price_rwf: -1000, amount_rwf: -1000, minutes: 0, rule: 'percent' });

  // The provider ends the discount: the card goes back, the booking does not change.
  const ended = ok(await h.api('PUT', `/neighbour/services/${cut.id}`, { token: p.token, body: { discount: null } })).service;
  assert.equal(ended.discount, null);
  const again = ok(await h.api('GET', `/neighbour/services/${cut.id}`, { token: c.token })).service;
  assert.deepEqual([again.price_label, again.regular_price_label, again.discount_active], ['RWF 4,000', null, false]);
  const kept = ok(await h.api('GET', `/neighbour/bookings/${b.id}`, { token: c.token })).booking;
  assert.deepEqual([kept.price_rwf, kept.discount_rwf], [3000, 1000]);
});

test('a discount that starts later is saved but not applied yet; an amount off; validation', async () => {
  const p = await h.createCustomer('Remera Laundry');
  const c = await h.createCustomer('Laundry Customer');
  const later = ok(await h.api('POST', '/neighbour/services', { token: p.token, body: { category: 'laundry', name: 'Ironing', price_rwf: 2000, duration_minutes: 30, location: PLACE, hours: ALL_WEEK, discount: { kind: 'amount', value: 500, starts_on: rwandaDate(3) } } }), 201).service;
  const seen = ok(await h.api('GET', `/neighbour/services/${later.id}`, { token: c.token })).service;
  assert.deepEqual([seen.price_label, seen.discount_active], ['RWF 2,000', false]);
  assert.equal(ok(await h.api('POST', `/neighbour/services/${later.id}/price`, { token: c.token, body: {} })).total_rwf, 2000);
  // Starting today: RWF 500 off.
  ok(await h.api('PUT', `/neighbour/services/${later.id}`, { token: p.token, body: { discount: { kind: 'amount', value: 500, starts_on: rwandaDate(0) } } }));
  const now = ok(await h.api('GET', `/neighbour/services/${later.id}`, { token: c.token })).service;
  assert.deepEqual([now.price_label, now.regular_price_label, now.discount_label], ['RWF 1,500', 'RWF 2,000', 'RWF 500 off']);

  fails(await h.api('PUT', `/neighbour/services/${later.id}`, { token: p.token, body: { discount: { kind: 'percent', value: 95 } } }), 400);
  fails(await h.api('PUT', `/neighbour/services/${later.id}`, { token: p.token, body: { discount: { kind: 'percent', value: 10, starts_on: rwandaDate(5), ends_on: rwandaDate(1) } } }), 400);
  // Another provider cannot change it.
  const other = await h.createCustomer('Someone Else');
  fails(await h.api('PUT', `/neighbour/services/${later.id}`, { token: other.token, body: { discount: null } }), 404);

  // A quotation has no discount.
  const office = ok(await h.api('POST', '/neighbour/services', { token: p.token, body: { category: 'home_cleaning', name: 'Office deep clean', duration_minutes: 120, location: PLACE, hours: ALL_WEEK, pricing: { model: 'QUOTATION', price_from_rwf: 20000 }, requirements: [{ label: 'How many rooms?', kind: 'number', required: true }] } }), 201).service;
  fails(await h.api('PUT', `/neighbour/services/${office.id}`, { token: p.token, body: { discount: { kind: 'percent', value: 10 } } }), 400);
});

test('a super admin switches discounts off: running ones stop applying and new ones are refused', async () => {
  const p = await h.createCustomer('Remera Spa');
  const c = await h.createCustomer('Spa Customer');
  const massage = ok(await h.api('POST', '/neighbour/services', { token: p.token, body: { category: 'spa_massage', name: 'Back massage', price_rwf: 10000, duration_minutes: 60, location: PLACE, hours: ALL_WEEK, discount: { kind: 'percent', value: 10 } } }), 201).service;
  const off = ok(await h.api('PUT', '/admin/neighbour/service-settings', { token: adminToken, body: { discounts: false } }));
  assert.equal(off.settings.discounts, false);
  try {
    assert.equal(ok(await h.api('POST', `/neighbour/services/${massage.id}/price`, { token: c.token, body: {} })).total_rwf, 10000);
    const opened = ok(await h.api('GET', `/neighbour/services/${massage.id}`, { token: c.token }));
    const seen = opened.service;
    assert.deepEqual([seen.price_label, seen.discount_active], ['RWF 10,000', false]);
    assert.equal(opened.settings.discounts, false);
    fails(await h.api('PUT', `/neighbour/services/${massage.id}`, { token: p.token, body: { discount: { kind: 'percent', value: 20 } } }), 403, 'DISCOUNTS_CLOSED');
    // Removing one is always allowed.
    ok(await h.api('PUT', `/neighbour/services/${massage.id}`, { token: p.token, body: { discount: null } }));
    const settings = ok(await h.api('GET', '/neighbour/services/categories', { token: p.token })).settings;
    assert.equal(settings.discounts, false);
  } finally {
    ok(await h.api('PUT', '/admin/neighbour/service-settings', { token: adminToken, body: { discounts: true } }));
  }
});
