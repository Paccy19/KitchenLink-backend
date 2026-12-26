// Nearby Services prices shown also in other currencies (NEARBY_SERVICES_MENU.md,
// "Other currencies"): a super admin turns currencies on with a rate; every
// price, live total and booking gets "≈" equivalents; money stays RWF.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let adminToken;
const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const ALL_WEEK = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: '06:00', close: '22:00' }));
const PLACE = { label: 'Remera, KG 11 Ave', lat: -1.95, lng: 30.11 };
const rwandaDate = (days = 0) => new Date(Date.now() + 2 * 3600000 + days * 86400000).toISOString().slice(0, 10);

before(async () => {
  await h.start();
  const models = require('../../src/models');
  const { hashPassword } = require('../../src/utils/password');
  const email = `currency-admin-${process.pid}@kitchenlink.test`;
  await models.Admin.create({ name: 'Currency Admin', email, password_hash: await hashPassword('Admin-Password-2026!'), role: 'super_admin', status: 'active', is_active: true, two_factor_enabled: false, uses_default_password: false });
  adminToken = ok(await h.api('POST', '/admin/auth/login', { body: { email, password: 'Admin-Password-2026!' } })).token;
});
after(h.stop);

test('no currencies: no equivalents, nothing else changes', async () => {
  const p = await h.createCustomer('Kimironko Barber');
  const c = await h.createCustomer('Plain Customer');
  const cut = ok(await h.api('POST', '/neighbour/services', { token: p.token, body: { category: 'barbershop', name: 'Haircut', price_rwf: 8000, duration_minutes: 30, location: PLACE, hours: ALL_WEEK } }), 201).service;
  const opened = ok(await h.api('GET', `/neighbour/services/${cut.id}`, { token: c.token }));
  assert.deepEqual(opened.service.price_equivalents, {});
  assert.deepEqual(opened.settings.currencies, []);
  assert.deepEqual(ok(await h.api('POST', `/neighbour/services/${cut.id}/price`, { token: c.token, body: {} })).total_equivalents, {});
});

test('a super admin turns on USD and EUR: cards, live totals and bookings show equivalents; money stays RWF', async () => {
  // Only a super admin may change them, and what is sent is checked.
  const bad = await h.api('PUT', '/admin/neighbour/service-settings', { token: adminToken, body: { currencies: [{ code: 'XYZ', rwf_per_unit: 10 }] } });
  assert.equal(bad.status, 400);
  assert.ok(bad.body.error.details['currencies.0.code']);
  const saved = ok(await h.api('PUT', '/admin/neighbour/service-settings', { token: adminToken, body: { currencies: [{ code: 'USD', rwf_per_unit: 1450 }, { code: 'EUR', rwf_per_unit: 1600, active: false }] } })).settings;
  assert.deepEqual(saved.currencies.map((x) => [x.code, x.rwf_per_unit, x.active]), [['USD', 1450, true], ['EUR', 1600, false]]);
  assert.equal(saved.discounts, true);
  try {
    const p = await h.createCustomer('Gisozi Salon');
    const c = await h.createCustomer('Visitor Customer');
    const braid = ok(await h.api('POST', '/neighbour/services', { token: p.token, body: { category: 'barbershop', name: 'Braids', price_rwf: 14500, duration_minutes: 60, location: PLACE, hours: ALL_WEEK, discount: { kind: 'percent', value: 50 } } }), 201).service;
    // The card: the discounted price in USD only (EUR is off).
    const opened = ok(await h.api('GET', `/neighbour/services/${braid.id}`, { token: c.token }));
    assert.equal(opened.service.price_label, 'RWF 7,250');
    assert.deepEqual(opened.service.price_equivalents, { USD: '≈ $5.00' });
    assert.deepEqual(opened.settings.currencies.map((x) => [x.code, x.symbol, x.rate_label]), [['USD', '$', '1 USD ≈ RWF 1,450']]);
    const listed = ok(await h.api('GET', '/neighbour/services?category=barbershop', { token: c.token }));
    assert.deepEqual(listed.currencies.map((x) => x.code), ['USD']);
    assert.deepEqual(listed.services.find((s) => s.id === braid.id).price_equivalents, { USD: '≈ $5.00' });
    assert.deepEqual(ok(await h.api('GET', '/neighbour/services/categories', { token: c.token })).settings.currencies.map((x) => x.code), ['USD']);

    const price = ok(await h.api('POST', `/neighbour/services/${braid.id}/price`, { token: c.token, body: {} }));
    assert.deepEqual([price.total_rwf, price.currency, price.total_equivalents], [7250, 'RWF', { USD: '≈ $5.00' }]);

    const { slots } = ok(await h.api('GET', `/neighbour/services/${braid.id}/slots?date=${rwandaDate(1)}`, { token: c.token }));
    const b = ok(await h.api('POST', `/neighbour/services/${braid.id}/bookings`, { token: c.token, body: { starts_at: slots[0].starts_at, phone: '0788123456', selection: {}, currency: 'USD' } }), 201).booking;
    assert.deepEqual([b.price_rwf, b.currency, b.price_equivalents], [7250, 'RWF', { USD: '≈ $5.00' }]);
    const mine = ok(await h.api('GET', '/neighbour/bookings', { token: c.token })).bookings.find((x) => x.id === b.id);
    assert.deepEqual(mine.price_equivalents, { USD: '≈ $5.00' });

    // A new rate changes what is shown, never the booking's RWF price.
    ok(await h.api('PUT', '/admin/neighbour/service-settings', { token: adminToken, body: { currencies: [{ code: 'USD', rwf_per_unit: 1000 }] } }));
    const kept = ok(await h.api('GET', `/neighbour/bookings/${b.id}`, { token: c.token })).booking;
    assert.deepEqual([kept.price_rwf, kept.price_equivalents], [7250, { USD: '≈ $7.25' }]);
  } finally {
    ok(await h.api('PUT', '/admin/neighbour/service-settings', { token: adminToken, body: { currencies: [] } }));
  }
});
