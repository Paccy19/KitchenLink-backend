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

test('anyone with an account asks to advertise; a super admin approves; paying 3,000 RWF a week starts it and the money is KitchenLink\'s', async () => {
  const { token } = await h.createCustomer('Aline Advertiser');
  const other = (await h.createCustomer('Someone Else')).token;

  // The price comes with the hero and on its own.
  assert.equal(ok(await h.api('GET', '/home/hero-adverts?service=marketplace')).advertise.price_per_week_rwf, 3000);
  assert.equal(ok(await h.api('GET', '/hero-adverts/terms')).price_per_week_rwf, 3000);
  assert.equal((await h.api('GET', '/hero-adverts/mine')).status, 401);

  // Checked: a picture uploaded here (not a link to another site), 1 to 12 weeks.
  const noPicture = await h.api('POST', '/hero-adverts', { token, body: { service: 'marketplace', title: 'Handmade baskets', image_url: 'https://example.com/x.png', weeks: 2 } });
  assert.equal(noPicture.status, 400);
  assert.equal((await h.api('POST', '/hero-adverts', { token, body: { service: 'marketplace', title: 'X', image_base64: PNG, weeks: 13 } })).status, 400);

  const asked = ok(await h.api('POST', '/hero-adverts', { token, body: { service: 'marketplace', title: 'Handmade baskets', text: 'Woven in Huye.', image_base64: PNG, link: '/marketplace?q=basket', weeks: 2, price_rwf: 1 } }), 201).advert;
  assert.equal(asked.status, 'pending_review');
  assert.equal(asked.price_rwf, 6000, 'the server prices it: 2 weeks × 3,000');
  assert.equal(asked.can_withdraw, true);
  assert.equal(asked.can_pay, false);
  // Not shown, and not payable, before approval.
  assert.ok(!ok(await h.api('GET', '/home/hero-adverts?service=marketplace')).adverts.some((a) => a.id === asked.id));
  assert.equal((await h.api('POST', `/hero-adverts/${asked.id}/pay`, { token, body: { phone: '0788123456' } })).status, 409);
  // Someone else cannot touch it.
  assert.equal((await h.api('POST', `/hero-adverts/${asked.id}/pay`, { token: other, body: { phone: '0788123456' } })).status, 404);

  // Admins: only super admins review; the request shows with who sent it.
  assert.equal((await h.api('POST', `/admin/hero-adverts/${asked.id}/approve`, { token: plainToken })).status, 403);
  const list = ok(await h.api('GET', '/admin/hero-adverts?source=customer', { token: superToken }));
  assert.equal(list.pending_requests, 1);
  assert.equal(list.adverts[0].customer.name, 'Aline Advertiser');
  // A customer's advert cannot be switched on by hand before it is paid.
  assert.equal((await h.api('PATCH', `/admin/hero-adverts/${asked.id}`, { token: superToken, body: { is_active: true } })).status, 409);

  // Rejecting needs a reason; the customer sees it.
  const second = ok(await h.api('POST', '/hero-adverts', { token, body: { service: 'food', title: 'Cheap phones', image_base64: PNG, weeks: 1 } }), 201).advert;
  assert.equal((await h.api('POST', `/admin/hero-adverts/${second.id}/reject`, { token: superToken, body: {} })).status, 400);
  ok(await h.api('POST', `/admin/hero-adverts/${second.id}/reject`, { token: superToken, body: { reason: 'Phones belong in the Marketplace.' } }));

  ok(await h.api('POST', `/admin/hero-adverts/${asked.id}/approve`, { token: superToken }));
  let mine = ok(await h.api('GET', '/hero-adverts/mine', { token }));
  const rejected = mine.adverts.find((a) => a.id === second.id);
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.reject_reason, 'Phones belong in the Marketplace.');
  assert.equal(mine.adverts.find((a) => a.id === asked.id).can_pay, true);

  // Paying (simulated mobile money in tests) starts it for 2 weeks.
  const before = ok(await h.api('GET', '/admin/platform/wallet', { token: superToken })).account;
  const paid = ok(await h.api('POST', `/hero-adverts/${asked.id}/pay`, { token, body: { phone: '0788123456' } }));
  assert.equal(paid.payment_status, 'paid');
  assert.equal(paid.advert.status, 'running');
  const days = (new Date(paid.advert.ends_at) - new Date(paid.advert.starts_at)) / 86400000;
  assert.equal(Math.round(days), 14);
  assert.equal(paid.advert.can_withdraw, false);
  assert.equal((await h.api('POST', `/hero-adverts/${asked.id}/pay`, { token, body: { phone: '0788123456' } })).status, 409, 'paid once');

  // It takes its turn in the hero with the others.
  const hero = ok(await h.api('GET', '/home/hero-adverts?service=marketplace'));
  const shown = hero.adverts.find((a) => a.id === asked.id);
  assert.equal(shown.title, 'Handmade baskets');
  assert.equal(shown.link, '/marketplace?q=basket');
  assert.equal(hero.interval_seconds, 5);

  // The money is the owner's, and the books still balance.
  const afterPay = ok(await h.api('GET', '/admin/platform/wallet', { token: superToken })).account;
  assert.equal(afterPay.commission_balance_rwf - before.commission_balance_rwf, 6000);
  assert.equal(afterPay.total_advert_payments_rwf - (before.total_advert_payments_rwf || 0), 6000);
  assert.equal(afterPay.reconciliation.balanced, true);
  assert.equal(afterPay.reconciliation.unreconciled_rwf, 0);
  const entry = await models.Transaction.findOne({ type: 'advert_payment', hero_advert_id: asked.id }).lean();
  assert.equal(entry.amount_rwf, 6000);

  // A request not paid yet can be withdrawn; a paid one cannot.
  const third = ok(await h.api('POST', '/hero-adverts', { token, body: { service: 'grocery', title: 'Honey', image_base64: PNG } }), 201).advert;
  ok(await h.api('DELETE', `/hero-adverts/${third.id}`, { token }));
  assert.equal((await h.api('DELETE', `/hero-adverts/${asked.id}`, { token })).status, 409);
  mine = ok(await h.api('GET', '/hero-adverts/mine', { token }));
  assert.ok(!mine.adverts.some((a) => a.id === third.id));
});
