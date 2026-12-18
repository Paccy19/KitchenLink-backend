// Trusted devices: first sign-in, returning browsers, other devices, sign-out, expiry.
// (Split over three files: each file gets its own server, so the per-IP
// sign-in limit of 20 a minute isn't reached.)
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');
const { Browser, customerSignIn, freshPhone, CHROME_WINDOWS, FIREFOX_LINUX, SAFARI_IPHONE } = require('../helpers/trustedDevice');

let models;
let normalizePhone;
let verifyToken;

before(async () => {
  await h.start();
  models = require('../../src/models');
  ({ normalizePhone } = require('../../src/utils/validators'));
  ({ hashPassword } = require('../../src/utils/password'));
  ({ verifyToken, signToken } = require('../../src/utils/jwt'));
});

after(async () => h.stop());

test('first sign-in on a browser needs a code, then the device is trusted with an HttpOnly cookie', async () => {
  const browser = new Browser();
  const phone = freshPhone();
  const signedIn = await customerSignIn(browser, phone);

  // Short access token bound to a device session, plus the refresh cookie.
  const payload = verifyToken(signedIn.body.token);
  assert.ok(payload.sid, 'the token names its device session');
  assert.ok(payload.exp - payload.iat <= 15 * 60, 'website access tokens are short-lived');
  assert.equal(signedIn.body.expires_in, '15m');
  assert.equal(signedIn.body.session.current, true);
  assert.equal(signedIn.body.session.device, 'Chrome on Windows');
  assert.equal(signedIn.body.refresh_token, undefined, 'the refresh token never appears in a body');

  const cookie = browser.cookie('kl_session');
  assert.ok(cookie, 'refresh cookie set');
  assert.equal(cookie.path, '/api/v1/auth');
  assert.equal(cookie.attributes.httponly, true);
  assert.equal(String(cookie.attributes.samesite).toLowerCase(), 'strict');
  const maxAge = Number(cookie.attributes['max-age']);
  assert.ok(maxAge > 29 * 24 * 3600 && maxAge <= 30 * 24 * 3600, `trusted for 30 days (max-age ${maxAge})`);

  // Only a hash of the secret is stored.
  const session = await models.AuthSession.findById(payload.sid).lean();
  const secret = cookie.value.split('.')[1];
  assert.equal(session.client, 'web');
  assert.equal(session.verified_with, 'otp');
  assert.notEqual(session.refresh_token_hash, secret);
  assert.ok(!JSON.stringify(session).includes(secret), 'raw refresh secret is never stored');

  const me = await browser.call('GET', '/auth/me', { token: signedIn.body.token });
  assert.equal(me.status, 200);
});

test('a returning browser (reload, reopen) is signed in again from its cookie without any code', async () => {
  const browser = new Browser();
  const phone = freshPhone();
  const first = await customerSignIn(browser, phone);
  const codesBefore = await models.OtpCode.countDocuments({ phone_number: normalizePhone(phone) });

  // Three page loads: each renews from the cookie, the cookie changes each time.
  let previousCookie = browser.cookie('kl_session').value;
  for (let load = 0; load < 3; load += 1) {
    const renewed = await browser.call('POST', '/auth/session/refresh');
    assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
    assert.equal(verifyToken(renewed.body.token).sid, verifyToken(first.body.token).sid, 'same device session');
    assert.notEqual(browser.cookie('kl_session').value, previousCookie, 'refresh token rotated');
    previousCookie = browser.cookie('kl_session').value;
    const me = await browser.call('GET', '/auth/me', { token: renewed.body.token });
    assert.equal(me.status, 200);
  }
  assert.equal(await models.OtpCode.countDocuments({ phone_number: normalizePhone(phone) }), codesBefore, 'no new code was sent');
});

test('another browser or device has no session and must verify a code; each device is independent', async () => {
  const phone = freshPhone();
  const laptop = new Browser(CHROME_WINDOWS);
  const signedIn = await customerSignIn(laptop, phone);

  const otherBrowser = new Browser(FIREFOX_LINUX);
  const noCookie = await otherBrowser.call('POST', '/auth/session/refresh');
  assert.equal(noCookie.status, 401);
  assert.equal(noCookie.body.error.code, 'SESSION_MISSING');

  const phoneDevice = new Browser(SAFARI_IPHONE);
  await customerSignIn(phoneDevice, phone);
  const list = await laptop.call('GET', '/auth/sessions', { token: signedIn.body.token });
  assert.equal(list.status, 200);
  assert.equal(list.body.sessions.length, 2);
  assert.deepEqual(list.body.sessions.map((session) => session.device).sort(), ['Chrome on Windows', 'Safari on iPhone']);
  assert.equal(list.body.sessions.filter((session) => session.current).length, 1);
  assert.ok(list.body.sessions.every((session) => session.refresh_token_hash === undefined && session.user_agent === undefined));
});

test('signing out ends the device session; the next sign-in needs a code', async () => {
  const browser = new Browser();
  const phone = freshPhone();
  const signedIn = await customerSignIn(browser, phone);
  const oldCookie = browser.cookie('kl_session');

  const out = await browser.call('POST', '/auth/session/logout');
  assert.equal(out.status, 200);
  assert.equal(browser.cookie('kl_session'), null, 'cookie removed');
  assert.equal((await browser.call('GET', '/auth/me', { token: signedIn.body.token })).body.error.code, 'SESSION_REVOKED');

  // Even a copy of the old cookie no longer works.
  browser.cookies.set(`kl_session|${oldCookie.path}`, oldCookie);
  const replay = await browser.call('POST', '/auth/session/refresh');
  assert.equal(replay.status, 401);
  assert.equal(replay.body.error.code, 'SESSION_REVOKED');

  // The bearer sign-out (apps, and the website's old path) does the same.
  const again = await customerSignIn(browser, phone);
  assert.equal((await browser.call('POST', '/auth/logout', { token: again.body.token })).status, 200);
  assert.equal(browser.cookie('kl_session'), null);
  assert.equal((await browser.call('POST', '/auth/session/refresh')).status, 401);
});

test('an expired trusted session needs a new code', async () => {
  const browser = new Browser();
  const signedIn = await customerSignIn(browser, freshPhone());
  const sid = verifyToken(signedIn.body.token).sid;
  await models.AuthSession.updateOne({ _id: sid }, { $set: { expires_at: new Date(Date.now() - 1000) } });

  const renewed = await browser.call('POST', '/auth/session/refresh');
  assert.equal(renewed.status, 401);
  assert.equal(renewed.body.error.code, 'SESSION_EXPIRED');
  const me = await browser.call('GET', '/auth/me', { token: signedIn.body.token });
  assert.equal(me.status, 401);
  assert.equal(me.body.error.code, 'SESSION_EXPIRED');
});

test('signing out an older token never removes a newer sign-in\'s cookie on the same browser', async () => {
  const browser = new Browser();
  const phone = freshPhone();
  const older = await customerSignIn(browser, phone);
  const newer = await customerSignIn(browser, phone);
  assert.notEqual(verifyToken(older.body.token).sid, verifyToken(newer.body.token).sid);

  const out = await browser.call('POST', '/auth/logout', { token: older.body.token });
  assert.equal(out.status, 200);
  assert.ok(browser.cookie('kl_session'), 'the newer cookie stays');
  assert.equal((await browser.call('POST', '/auth/session/refresh')).status, 200);
  assert.equal((await browser.call('GET', '/auth/me', { token: older.body.token })).status, 401);
});
