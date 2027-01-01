// The adverts turning in each service's hero: GET /home/hero-adverts?service=
// (public, KitchenLink's default slides until a super admin adds some) and
// /admin/hero-adverts (super admins only).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let superToken;
let plainToken;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

before(async () => {
  await h.start();
  models = require('../../src/models');
  const { hashPassword } = require('../../src/utils/password');
  for (const [email, role] of [[`hero-super-${process.pid}@kitchenlink.test`, 'super_admin'], [`hero-plain-${process.pid}@kitchenlink.test`, 'support_agent']]) {
    await models.Admin.create({ name: 'Hero Admin', email, password_hash: await hashPassword('Admin-Password-2026!'), role, status: 'active', is_active: true, two_factor_enabled: false, uses_default_password: false });
  }
  superToken = ok(await h.api('POST', '/admin/auth/login', { body: { email: `hero-super-${process.pid}@kitchenlink.test`, password: 'Admin-Password-2026!' } })).token;
  plainToken = ok(await h.api('POST', '/admin/auth/login', { body: { email: `hero-plain-${process.pid}@kitchenlink.test`, password: 'Admin-Password-2026!' } })).token;
});

after(h.stop);

test('every service has default slides: a picture, a title and a description, every 5 seconds', async () => {
  for (const service of ['food', 'grocery', 'taxi', 'marketplace']) {
    const body = ok(await h.api('GET', `/home/hero-adverts?service=${service}`));
    assert.equal(body.service, service);
    assert.equal(body.interval_seconds, 5);
    assert.equal(body.is_default, true);
    assert.ok(body.adverts.length >= 2 && body.adverts.length <= 3);
    for (const a of body.adverts) {
      assert.ok(a.title && a.text && a.image_url.startsWith('/images/home/'), JSON.stringify(a));
      assert.ok(a.link.startsWith('/'));
    }
  }
  const bad = await h.api('GET', '/home/hero-adverts?service=cars');
  assert.equal(bad.status, 400);
  assert.match(bad.body.error.message, /Choose a service/);
});

test('a super admin adds adverts; they replace the defaults of that service only, in order, while they run', async () => {
  const first = ok(await h.api('POST', '/admin/hero-adverts', { token: superToken, body: { service: 'grocery', title: 'Avocados this week', text: 'Fresh from Musanze.', image_url: PNG, link: '/groceries?q=avocado' } }), 201).advert;
  assert.match(first.image_url, /\/uploads\/upload-/);
  assert.equal(first.sort_order, 0);
  const second = ok(await h.api('POST', '/admin/hero-adverts', { token: superToken, body: { service: 'grocery', title: 'Milk delivered', image_url: PNG } }), 201).advert;
  // Not started yet: not shown.
  ok(await h.api('POST', '/admin/hero-adverts', { token: superToken, body: { service: 'grocery', title: 'Next month', image_url: PNG, starts_at: new Date(Date.now() + 30 * 86400000).toISOString() } }), 201);

  let grocery = ok(await h.api('GET', '/home/hero-adverts?service=grocery'));
  assert.equal(grocery.is_default, false);
  assert.deepEqual(grocery.adverts.map((a) => a.title), ['Avocados this week', 'Milk delivered']);
  assert.equal(grocery.adverts[0].link, '/groceries?q=avocado');
  assert.equal(ok(await h.api('GET', '/home/hero-adverts?service=food')).is_default, true);

  // Reorder and pause.
  ok(await h.api('PATCH', `/admin/hero-adverts/${second.id}`, { token: superToken, body: { sort_order: -1 } }));
  grocery = ok(await h.api('GET', '/home/hero-adverts?service=grocery'));
  assert.deepEqual(grocery.adverts.map((a) => a.title), ['Milk delivered', 'Avocados this week']);
  ok(await h.api('PATCH', `/admin/hero-adverts/${first.id}`, { token: superToken, body: { is_active: false } }));
  grocery = ok(await h.api('GET', '/home/hero-adverts?service=grocery'));
  assert.deepEqual(grocery.adverts.map((a) => a.title), ['Milk delivered']);

  // Deleting the last running one brings the defaults back.
  ok(await h.api('DELETE', `/admin/hero-adverts/${second.id}`, { token: superToken }));
  assert.equal(ok(await h.api('GET', '/home/hero-adverts?service=grocery')).is_default, true);

  const list = ok(await h.api('GET', '/admin/hero-adverts?service=grocery', { token: superToken }));
  assert.deepEqual(list.adverts.map((a) => a.title).sort(), ['Avocados this week', 'Next month']);
  assert.equal(list.defaults.taxi.length, 3);
  assert.ok(await models.AdminActionLog.exists({ action: 'hero_advert.create', target_type: 'hero_advert' }));
});

test('bad input is refused with a plain message; other admins may not manage adverts', async () => {
  const noPicture = await h.api('POST', '/admin/hero-adverts', { token: superToken, body: { service: 'food', title: 'No picture' } });
  assert.equal(noPicture.status, 400);
  assert.match(noPicture.body.error.message, /picture/);
  const badLink = await h.api('POST', '/admin/hero-adverts', { token: superToken, body: { service: 'food', title: 'Bad link', image_url: PNG, link: 'javascript:alert(1)' } });
  assert.equal(badLink.status, 400);
  assert.match(badLink.body.error.message, /link/);
  const otherSite = await h.api('POST', '/admin/hero-adverts', { token: superToken, body: { service: 'food', title: 'Other site', image_url: PNG, link: '//evil.example' } });
  assert.equal(otherSite.status, 400);
  const noTitle = await h.api('POST', '/admin/hero-adverts', { token: superToken, body: { service: 'food', title: ' ', image_url: PNG } });
  assert.equal(noTitle.status, 400);
  const missing = await h.api('PATCH', '/admin/hero-adverts/000000000000000000000000', { token: superToken, body: { title: 'x' } });
  assert.equal(missing.status, 404);

  assert.equal((await h.api('GET', '/admin/hero-adverts', { token: plainToken })).status, 403);
  assert.equal((await h.api('POST', '/admin/hero-adverts', { token: plainToken, body: { service: 'food', title: 'Nope', image_url: PNG } })).status, 403);
  assert.equal((await h.api('GET', '/admin/hero-adverts')).status, 401);
});
