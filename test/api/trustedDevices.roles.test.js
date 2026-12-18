// Trusted devices: mobile apps, older tokens, phone change, kitchens, delivery workers, admins.
// (Split over three files: each file gets its own server, so the per-IP
// sign-in limit of 20 a minute isn't reached.)
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');
const { Browser, allowNewCode, customerSignIn, freshPhone, CHROME_WINDOWS, SAFARI_IPHONE, DART_APP } = require('../helpers/trustedDevice');

let models;
let normalizePhone;
let hashPassword;
let verifyToken;
let signToken;

before(async () => {
  await h.start();
  models = require('../../src/models');
  ({ normalizePhone } = require('../../src/utils/validators'));
  ({ hashPassword } = require('../../src/utils/password'));
  ({ verifyToken, signToken } = require('../../src/utils/jwt'));
});

after(async () => h.stop());

test('the mobile apps keep one long bearer token, now revocable per device', async () => {
  const app = new Browser(DART_APP);
  const phone = freshPhone();
  const signedIn = await customerSignIn(app, phone, 'App Customer', { cookieMode: false });
  assert.equal(signedIn.body.expires_in, '30d', 'unchanged answer for the apps');
  assert.equal(signedIn.body.session, undefined);
  assert.equal(signedIn.setCookies.length, 0, 'no cookie without X-Auth-Mode');
  const payload = verifyToken(signedIn.body.token);
  assert.ok(payload.exp - payload.iat >= 29 * 24 * 3600);
  const session = await models.AuthSession.findById(payload.sid).lean();
  assert.equal(session.client, 'app');
  assert.equal(session.device_label, 'KitchenLink app');
  assert.equal(session.refresh_token_hash, null);

  assert.equal((await app.call('GET', '/auth/me', { token: signedIn.body.token, cookieMode: false })).status, 200);
  assert.equal((await app.call('POST', '/auth/logout', { token: signedIn.body.token, cookieMode: false })).status, 200);
  assert.equal((await app.call('GET', '/auth/me', { token: signedIn.body.token, cookieMode: false })).status, 401);
});

test('tokens from before trusted devices keep working and move to the cookie without a code', async () => {
  const { customer } = await h.createCustomer('Legacy Customer');
  const legacy = signToken({ sub: customer.id });
  const browser = new Browser();
  assert.equal((await browser.call('GET', '/auth/me', { token: legacy })).status, 200, 'old tokens still accepted');

  const upgraded = await browser.call('POST', '/auth/session/upgrade', { token: legacy });
  assert.equal(upgraded.status, 200, JSON.stringify(upgraded.body));
  assert.ok(browser.cookie('kl_session'));
  const session = await models.AuthSession.findById(verifyToken(upgraded.body.token).sid).lean();
  assert.equal(session.verified_with, 'session_upgrade');
  assert.ok(session.expires_at.getTime() <= verifyToken(legacy).exp * 1000, 'no longer than the old token');
  assert.equal((await browser.call('GET', '/auth/me', { token: legacy })).status, 401, 'old token signed out');
  assert.equal((await browser.call('POST', '/auth/session/refresh')).status, 200);
});

test('a new verified phone signs out the customer\'s other devices', async () => {
  const phone = freshPhone();
  const laptop = new Browser(CHROME_WINDOWS);
  const other = new Browser(SAFARI_IPHONE);
  const laptopSession = await customerSignIn(laptop, phone, 'Phone Changer');
  await customerSignIn(other, phone, 'Phone Changer');

  const newPhone = freshPhone();
  const start = await laptop.call('POST', '/auth/me/phone/send-code', { token: laptopSession.body.token, body: { phone_number: newPhone } });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  const done = await laptop.call('POST', '/auth/me/phone/verify', { token: laptopSession.body.token, body: { code: start.body.dev_otp } });
  assert.equal(done.status, 200, JSON.stringify(done.body));

  assert.equal((await other.call('POST', '/auth/session/refresh')).status, 401, 'other device needs a code');
  assert.equal((await laptop.call('POST', '/auth/session/refresh')).status, 200, 'this device stays');
});

test('kitchen owners and kitchen employees follow the same trusted-device flow', async () => {
  const phone = freshPhone();
  const { vendor } = await h.createKitchen({ name: 'Trusted Kitchen', owner_name: 'Kitchen Owner', phone: normalizePhone(phone) });
  const browser = new Browser();
  const sent = await browser.call('POST', '/vendor/auth/send-otp', { body: { identifier: phone } });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const verified = await browser.call('POST', '/vendor/auth/verify-otp', { body: { identifier: phone, code: sent.body.dev_otp } });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  const cookie = browser.cookie('kl_vendor_session');
  assert.equal(cookie.path, '/api/v1/vendor/auth');
  assert.equal(browser.cookie('kl_session'), null);

  const renewed = await browser.call('POST', '/vendor/auth/session/refresh');
  assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
  assert.equal((await browser.call('GET', '/vendor/auth/me', { token: renewed.body.token })).status, 200);
  // The customer cookie path never sees the kitchen cookie.
  assert.equal((await browser.call('POST', '/auth/session/refresh')).body.error.code, 'SESSION_MISSING');

  const list = await browser.call('GET', '/vendor/auth/sessions', { token: renewed.body.token });
  assert.equal(list.body.sessions.length, 1);

  // A suspended kitchen can't renew.
  await models.Vendor.updateOne({ _id: vendor._id }, { $set: { verification_status: 'suspended' } });
  const blocked = await browser.call('POST', '/vendor/auth/session/refresh');
  assert.ok([401, 403].includes(blocked.status), JSON.stringify(blocked.body));
  assert.equal(browser.cookie('kl_vendor_session'), null);
});

test('delivery workers follow the same trusted-device flow', async () => {
  const phone = freshPhone();
  const driver = await models.Driver.create({ name: 'Trusted Driver', phone: normalizePhone(phone), verification_status: 'approved' });
  const browser = new Browser(SAFARI_IPHONE);
  const sent = await browser.call('POST', '/driver/auth/send-otp', { body: { identifier: phone } });
  const verified = await browser.call('POST', '/driver/auth/verify-otp', { body: { identifier: phone, code: sent.body.dev_otp } });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.equal(browser.cookie('kl_driver_session').path, '/api/v1/driver/auth');

  const renewed = await browser.call('POST', '/driver/auth/session/refresh');
  assert.equal(renewed.status, 200);
  assert.equal((await browser.call('GET', '/driver/auth/me', { token: renewed.body.token })).status, 200);

  await browser.call('POST', '/driver/auth/session/logout');
  assert.equal((await browser.call('POST', '/driver/auth/session/refresh')).status, 401);

  // Suspended while signed in elsewhere: renewal refused.
  const other = new Browser();
  await allowNewCode(normalizePhone(phone));
  const again = await other.call('POST', '/driver/auth/send-otp', { body: { identifier: phone } });
  await other.call('POST', '/driver/auth/verify-otp', { body: { identifier: phone, code: again.body.dev_otp } });
  await models.Driver.updateOne({ _id: driver._id }, { $set: { verification_status: 'suspended' } });
  const blocked = await other.call('POST', '/driver/auth/session/refresh');
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.code, 'DRIVER_SUSPENDED');
});

test('administrators keep their password, 12-hour limit and idle timeout', async () => {
  const email = `trusted-admin-${process.pid}@kitchenlink.test`;
  const password = 'Admin-Password-2026!';
  const admin = await models.Admin.create({
    name: 'Trusted Admin',
    email,
    password_hash: await hashPassword(password),
    role: 'super_admin',
    status: 'active',
    is_active: true,
    two_factor_enabled: false,
  });
  const browser = new Browser();
  // No cookie and no code: an admin always signs in with the password.
  assert.equal((await browser.call('POST', '/admin/auth/session/refresh')).status, 401);
  const wrong = await browser.call('POST', '/admin/auth/login', { body: { email, password: 'wrong-password-1' } });
  assert.equal(wrong.status, 401);
  assert.equal(browser.cookie('kl_admin_session'), null, 'no cookie on a failed sign-in');

  const signedIn = await browser.call('POST', '/admin/auth/login', { body: { email, password } });
  assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
  const cookie = browser.cookie('kl_admin_session');
  assert.equal(cookie.path, '/api/v1/admin/auth');
  assert.ok(Number(cookie.attributes['max-age']) <= 12 * 3600, 'admin devices are trusted 12 hours at most');
  const session = await models.AuthSession.findById(verifyToken(signedIn.body.token).sid).lean();
  assert.equal(session.verified_with, 'password');
  assert.ok(session.expires_at.getTime() - Date.now() <= 12 * 3600 * 1000);

  const renewed = await browser.call('POST', '/admin/auth/session/refresh');
  assert.equal(renewed.status, 200);
  assert.equal((await browser.call('GET', '/admin/auth/me', { token: renewed.body.token })).status, 200);

  // 31 minutes without use: renewal is refused and the session ends.
  await models.SessionActivity.updateOne({ jti: String(session._id) }, { $set: { last_seen_at: new Date(Date.now() - 31 * 60 * 1000) } });
  const idle = await browser.call('POST', '/admin/auth/session/refresh');
  assert.equal(idle.status, 401);
  assert.equal(idle.body.error.code, 'SESSION_IDLE');
  assert.equal((await models.AuthSession.findById(session._id).lean()).revoked_reason, 'idle');

  // An administrator can sign another account out of every device.
  const customerBrowser = new Browser();
  const customer = await customerSignIn(customerBrowser, freshPhone(), 'Revoked By Admin');
  const adminAgain = await browser.call('POST', '/admin/auth/login', { body: { email, password } });
  const revoke = await browser.call('POST', '/admin/sessions/revoke', {
    token: adminAgain.body.token,
    body: { account_type: 'customer', account_id: customer.body.customer.id },
  });
  assert.equal(revoke.status, 200, JSON.stringify(revoke.body));
  assert.equal(revoke.body.revoked, 1);
  assert.equal((await customerBrowser.call('POST', '/auth/session/refresh')).status, 401);
  assert.equal((await customerBrowser.call('GET', '/auth/me', { token: customer.body.token })).status, 401);
  assert.ok(await models.AdminActionLog.exists({ admin_id: admin._id, action: 'security.sessions_revoked' }));
});
