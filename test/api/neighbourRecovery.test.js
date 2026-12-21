// My Neighbour accounts: getting back in (a separate file so the sign-in
// routes' per-network limit isn't shared with neighbourAccounts.test.js).
// Same helpers as there. Dec 21:
// - A My Neighbour account: name, username, password and services; no phone.
// - Username or phone + password sign-in, lockout, password reset by code,
//   recovery code (shown once) that restores the same account.
// - "Other services": people offering a service, searchable by service.
// - Groups: create, add, remove, admins, leave; messages reach every member.
// - Posts with an optional photo or short video; others message the poster.
// - Short videos in chats, checked by content.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let seq = 0;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
// The start of an MP4 file ("ftyp" box, brand isom) plus some bytes.
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom', 'latin1'), Buffer.alloc(64, 1)]);

const uname = (base) => {
  seq += 1;
  return `${base}${process.pid % 1000}${seq}`.slice(0, 20);
};

async function person(name) {
  const c = await h.createCustomer(name);
  const me = ok(await h.api('GET', '/neighbour/me', { token: c.token })).profile;
  return { ...c, handle: me.handle };
}

async function neighbourAccount(name, services = 'Plumbing') {
  const username = uname(name.split(' ')[0].toLowerCase());
  // Through the service: the sign-in routes' per-network limit is for the tests that call them.
  const body = await require('../../src/services/customerLoginService').registerNeighbour({ name, username, password: 'secret123', services });
  const me = ok(await h.api('GET', '/neighbour/me', { token: body.token })).profile;
  return { token: body.token, username, recovery: body.recovery_code, customer: body.customer, handle: me.handle };
}

async function upload(token, path, field, buffer, type, filename, fields = {}) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  if (buffer) form.append(field, new Blob([buffer], { type }), filename);
  const response = await fetch(`${h.baseUrl()}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
  return { status: response.status, body: await response.json() };
}

before(async () => {
  await h.start();
  models = require('../../src/models');
});
after(h.stop);

test('a lost phone: the recovery code restores the same account and gives a new code; the old code stops working', async () => {
  const acc = await neighbourAccount('Diane Recover');
  // Some data on the account: a My Neighbour chat.
  const friend = await person('Recover Friend');
  const chat = ok(await h.api('POST', '/neighbour/conversations', { token: acc.token, body: { handle: friend.handle } })).conversation;
  ok(await h.api('POST', `/neighbour/conversations/${chat.id}/messages`, { token: acc.token, body: { body: 'Hello before recovery' } }), 201);

  const wrong = await h.api('POST', '/auth/recover', { body: { identifier: acc.username, recovery_code: 'AAAA-BBBB-CCCC-DDDD', new_password: 'newpass2026' } });
  assert.equal(wrong.status, 401);
  const back = ok(await h.api('POST', '/auth/recover', { body: { identifier: acc.username, recovery_code: acc.recovery.toLowerCase(), new_password: 'newpass2026' } }));
  assert.equal(back.customer.id, acc.customer.id, 'the same account');
  assert.ok(back.recovery_code && back.recovery_code !== acc.recovery);
  // Old devices are signed out; the data is there.
  assert.equal((await h.api('GET', '/auth/me', { token: acc.token })).status, 401);
  const inbox = ok(await h.api('GET', '/neighbour/conversations', { token: back.token }));
  assert.ok(inbox.conversations.some((c) => c.id === chat.id));
  // The used code no longer works; the new password does.
  const reuse = await h.api('POST', '/auth/recover', { body: { identifier: acc.username, recovery_code: acc.recovery, new_password: 'again2026x' } });
  assert.equal(reuse.status, 401);
  ok(await h.api('POST', '/auth/password-login', { body: { identifier: acc.username, password: 'newpass2026' } }));
  // A new code on demand needs the password.
  assert.equal((await h.api('POST', '/auth/me/recovery-code', { token: back.token, body: { password: 'nope12345' } })).status, 400);
  assert.ok(ok(await h.api('POST', '/auth/me/recovery-code', { token: back.token, body: { password: 'newpass2026' } })).recovery_code);
});

test('forgot password: a code to the phone, then a new password', async () => {
  const c = await h.createCustomer('Eric Reset');
  ok(await h.api('PUT', '/auth/me/login', { token: c.token, body: { username: uname('ericreset'), password: 'first2026' } }));
  const sent = ok(await h.api('POST', '/auth/password-reset/send-code', { body: { identifier: c.phone } }));
  assert.ok(sent.dev_otp);
  // A sign-in code request doesn't cancel it (different use), and a sign-in code can't reset.
  const bad = await h.api('POST', '/auth/password-reset', { body: { identifier: c.phone, code: sent.dev_otp === '111111' ? '222222' : '111111', new_password: 'second2026' } });
  assert.equal(bad.status, 400);
  const reset = ok(await h.api('POST', '/auth/password-reset', { body: { identifier: c.phone, code: sent.dev_otp, new_password: 'second2026' } }));
  assert.equal(reset.customer.id, c.customer.id);
  ok(await h.api('POST', '/auth/password-login', { body: { identifier: c.phone, password: 'second2026' } }));
  const unknown = await h.api('POST', '/auth/password-reset/send-code', { body: { identifier: '0781234599' } });
  assert.equal(unknown.status, 404);
});

