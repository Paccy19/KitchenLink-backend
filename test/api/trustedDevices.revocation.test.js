// Trusted devices: revoking devices, isolation between accounts, refresh-token replay.
// (Split over three files: each file gets its own server, so the per-IP
// sign-in limit of 20 a minute isn't reached.)
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');
const { Browser, customerSignIn, freshPhone, CHROME_WINDOWS, FIREFOX_LINUX, SAFARI_IPHONE } = require('../helpers/trustedDevice');

let models;
let verifyToken;

before(async () => {
  await h.start();
  models = require('../../src/models');
  ({ normalizePhone } = require('../../src/utils/validators'));
  ({ hashPassword } = require('../../src/utils/password'));
  ({ verifyToken, signToken } = require('../../src/utils/jwt'));
});

after(async () => h.stop());

test('revoking one device leaves the others signed in; revoking all others ends them all', async () => {
  const phone = freshPhone();
  const laptop = new Browser(CHROME_WINDOWS);
  const phoneDevice = new Browser(SAFARI_IPHONE);
  const tablet = new Browser(FIREFOX_LINUX);
  const laptopSession = await customerSignIn(laptop, phone);
  const phoneSession = await customerSignIn(phoneDevice, phone);
  await customerSignIn(tablet, phone);

  // The laptop signs the phone out.
  const phoneSid = verifyToken(phoneSession.body.token).sid;
  const revoked = await laptop.call('DELETE', `/auth/sessions/${phoneSid}`, { token: laptopSession.body.token });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  assert.equal(revoked.body.current, false);
  assert.equal((await phoneDevice.call('POST', '/auth/session/refresh')).body.error.code, 'SESSION_REVOKED');
  assert.equal((await phoneDevice.call('GET', '/auth/me', { token: phoneSession.body.token })).status, 401);
  // Revoking again: already gone.
  assert.equal((await laptop.call('DELETE', `/auth/sessions/${phoneSid}`, { token: laptopSession.body.token })).status, 404);

  // The tablet and laptop are unaffected.
  assert.equal((await tablet.call('POST', '/auth/session/refresh')).status, 200);
  const laptopRenewed = await laptop.call('POST', '/auth/session/refresh');
  assert.equal(laptopRenewed.status, 200);

  // "Sign out all other devices": only the laptop remains.
  const others = await laptop.call('POST', '/auth/sessions/revoke-others', { token: laptopRenewed.body.token });
  assert.equal(others.status, 200);
  assert.equal(others.body.revoked, 1);
  assert.equal((await tablet.call('POST', '/auth/session/refresh')).status, 401);
  const stillIn = await laptop.call('POST', '/auth/session/refresh');
  assert.equal(stillIn.status, 200);

  // "Sign out everywhere" ends this one too.
  assert.equal((await laptop.call('POST', '/auth/logout-all', { token: stillIn.body.token })).status, 200);
  assert.equal((await laptop.call('POST', '/auth/session/refresh')).status, 401);
  assert.equal(await models.AuthSession.countDocuments({ account_id: verifyToken(stillIn.body.token).sub, revoked_at: null }), 0);
});

test('nobody can see or end another customer\'s devices', async () => {
  const alice = new Browser();
  const bob = new Browser();
  const aliceSession = await customerSignIn(alice, freshPhone(), 'Alice Trusted');
  const bobSession = await customerSignIn(bob, freshPhone(), 'Bob Trusted');

  const aliceSid = verifyToken(aliceSession.body.token).sid;
  const attempt = await bob.call('DELETE', `/auth/sessions/${aliceSid}`, { token: bobSession.body.token });
  assert.equal(attempt.status, 404);
  const bobList = await bob.call('GET', '/auth/sessions', { token: bobSession.body.token });
  assert.ok(bobList.body.sessions.every((session) => session.id !== aliceSid));
  assert.equal((await alice.call('POST', '/auth/session/refresh')).status, 200);

  // Bob's cookie under Alice's session id is refused without harming Alice.
  const bobSecret = bob.cookie('kl_session').value.split('.')[1];
  const forged = new Browser();
  forged.setCookie('kl_session', `${aliceSid}.${bobSecret}`, '/api/v1/auth');
  const forgedRefresh = await forged.call('POST', '/auth/session/refresh');
  assert.equal(forgedRefresh.status, 401);
  assert.equal(forgedRefresh.body.error.code, 'INVALID_SESSION');
  assert.equal((await alice.call('POST', '/auth/session/refresh')).status, 200, 'Alice is still signed in');
});

test('invalid, expired and reused refresh tokens are rejected; a reused one ends the session', async () => {
  const browser = new Browser();
  await customerSignIn(browser, freshPhone());
  const stolen = browser.cookie('kl_session');

  // Garbage and missing header.
  const garbage = new Browser();
  garbage.setCookie('kl_session', 'not-a-session', '/api/v1/auth');
  assert.equal((await garbage.call('POST', '/auth/session/refresh')).body.error.code, 'SESSION_MISSING');
  const noHeader = await browser.call('POST', '/auth/session/refresh', { cookieMode: false });
  assert.equal(noHeader.status, 400, 'renewing needs X-Auth-Mode: cookie (CSRF guard)');

  // The owner renews; the old token is replayed after the grace period.
  assert.equal((await browser.call('POST', '/auth/session/refresh')).status, 200);
  const sid = stolen.value.split('.')[0];
  await models.AuthSession.updateOne({ _id: sid }, { $set: { rotated_at: new Date(Date.now() - 60 * 1000) } });
  const thief = new Browser();
  thief.cookies.set(`kl_session|${stolen.path}`, stolen);
  const replay = await thief.call('POST', '/auth/session/refresh');
  assert.equal(replay.status, 401);
  assert.equal(replay.body.error.code, 'SESSION_REVOKED');
  const session = await models.AuthSession.findById(sid).lean();
  assert.equal(session.revoked_reason, 'refresh_token_reuse');
  // The owner must sign in again with a code too.
  assert.equal((await browser.call('POST', '/auth/session/refresh')).status, 401);
});

test('two tabs renewing at once both stay signed in (grace window)', async () => {
  const browser = new Browser();
  await customerSignIn(browser, freshPhone());
  const shared = browser.cookie('kl_session');
  const tabB = new Browser();
  tabB.cookies.set(`kl_session|${shared.path}`, { ...shared });

  const tabA = await browser.call('POST', '/auth/session/refresh');
  assert.equal(tabA.status, 200);
  const late = await tabB.call('POST', '/auth/session/refresh');
  assert.equal(late.status, 200, JSON.stringify(late.body));
  assert.equal(late.setCookies.length, 0, 'the late tab keeps the newer cookie the browser already has');
  assert.equal((await browser.call('POST', '/auth/session/refresh')).status, 200);
});

test('a cookie shown from a different kind of device ends the session', async () => {
  const browser = new Browser(CHROME_WINDOWS);
  await customerSignIn(browser, freshPhone());
  browser.userAgent = SAFARI_IPHONE;
  const moved = await browser.call('POST', '/auth/session/refresh');
  assert.equal(moved.status, 401);
  assert.equal(moved.body.error.code, 'SESSION_REVOKED');
});
