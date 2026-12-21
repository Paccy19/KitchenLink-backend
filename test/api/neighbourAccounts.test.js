// My Neighbour as its own module (Dec 21):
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

test('a My Neighbour account signs up with a username and password, no phone, and offers services', async () => {
  const username = uname('plumber');
  const res = ok(await h.api('POST', '/auth/neighbour/register', {
    body: { name: 'Jean Plumber', username, password: 'pipes2026', services: 'Plumbing, Water tanks' },
  }), 201);
  assert.ok(res.token);
  assert.match(res.recovery_code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(res.customer.username, username);
  assert.equal(res.customer.home_app, 'neighbour');
  assert.equal(res.customer.has_password, true);
  assert.equal(res.customer.phone_number, null);
  assert.ok(!JSON.stringify(res).includes('password_hash'));

  const me = ok(await h.api('GET', '/neighbour/me', { token: res.token })).profile;
  assert.equal(me.display_name, 'Jean Plumber');
  assert.equal(me.username, username);
  assert.deepEqual(me.services, ['Plumbing', 'Water tanks']);
  // The usual customer screens still work for this account.
  ok(await h.api('GET', '/auth/me', { token: res.token }));

  // Username taken, weak password, too many services.
  const taken = await h.api('POST', '/auth/neighbour/register', { body: { name: 'Other', username, password: 'pipes2026' } });
  assert.equal(taken.status, 409);
  assert.equal(taken.body.error.code, 'USERNAME_TAKEN');
  const weak = await h.api('POST', '/auth/neighbour/register', { body: { name: 'Other', username: uname('weak'), password: 'short' } });
  assert.equal(weak.status, 400);
  const many = await h.api('POST', '/auth/neighbour/register', { body: { name: 'Other', username: uname('many'), password: 'pipes2026', services: ['a1', 'b2', 'c3', 'd4', 'e5', 'f6'] } });
  assert.equal(many.status, 400);
});

test('password sign-in with username or phone, lockout after wrong tries, and changing the password', async () => {
  const acc = await neighbourAccount('Claire Login');
  const signedIn = ok(await h.api('POST', '/auth/password-login', { body: { identifier: acc.username, password: 'secret123' } }));
  assert.equal(signedIn.customer.username, acc.username);
  const upper = ok(await h.api('POST', '/auth/password-login', { body: { identifier: `@${acc.username.toUpperCase()}`, password: 'secret123' } }));
  assert.ok(upper.token);

  // A phone customer adds a username and password, then signs in with the phone.
  const phoneUser = await h.createCustomer('Phone Person');
  const setup = ok(await h.api('PUT', '/auth/me/login', { token: phoneUser.token, body: { username: uname('phoneperson'), password: 'phone2026' } }));
  assert.equal(setup.customer.has_password, true);
  assert.ok(setup.recovery_code, 'the first password gives a recovery code');
  ok(await h.api('POST', '/auth/password-login', { body: { identifier: phoneUser.phone, password: 'phone2026' } }));
  // Changing it needs the current password.
  const noCurrent = await h.api('PUT', '/auth/me/login', { token: phoneUser.token, body: { password: 'another2026' } });
  assert.equal(noCurrent.status, 400);
  ok(await h.api('PUT', '/auth/me/login', { token: phoneUser.token, body: { password: 'another2026', current_password: 'phone2026' } }));

  // Wrong passwords: the same message for unknown users; locked after 5.
  const unknown = await h.api('POST', '/auth/password-login', { body: { identifier: 'nobody_here_x', password: 'secret123' } });
  assert.equal(unknown.status, 401);
  for (let i = 0; i < 4; i += 1) {
    const wrong = await h.api('POST', '/auth/password-login', { body: { identifier: acc.username, password: 'wrong1234' } });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.error.message, unknown.body.error.message);
  }
  const lockedOut = await h.api('POST', '/auth/password-login', { body: { identifier: acc.username, password: 'wrong1234' } });
  assert.equal(lockedOut.status, 429);
  const stillLocked = await h.api('POST', '/auth/password-login', { body: { identifier: acc.username, password: 'secret123' } });
  assert.equal(stillLocked.body.error.code, 'PASSWORD_LOCKED');
});

test('"Other services" lists people offering a service, searchable by service', async () => {
  const electrician = await neighbourAccount('Fabrice Volt', ['Electrician']);
  const viewer = await person('Service Seeker');
  const regular = await person('Regular Neighbour');
  const all = ok(await h.api('GET', '/neighbour/people?provides=1', { token: viewer.token }));
  assert.equal(all.meta.providers, true);
  assert.ok(all.people.some((p) => p.handle === electrician.handle && p.services.includes('Electrician')));
  assert.ok(!all.people.some((p) => p.handle === regular.handle), 'people without services are not listed');
  const found = ok(await h.api('GET', '/neighbour/people?provides=1&q=electric', { token: viewer.token }));
  assert.ok(found.people.some((p) => p.handle === electrician.handle));
  // Anyone can add services in their profile.
  ok(await h.api('PUT', '/neighbour/me', { token: regular.token, body: { services: ['Tailoring'] } }));
  const tailor = ok(await h.api('GET', '/neighbour/people?provides=1&q=tailor', { token: viewer.token }));
  assert.ok(tailor.people.some((p) => p.handle === regular.handle));
});

test('groups: create, messages for every member, admins add and remove people, leave', async () => {
  const admin = await person('Group Admin');
  const b = await person('Group Bee');
  const c = await person('Group Cee');
  const d = await person('Group Dee');
  const created = ok(await h.api('POST', '/neighbour/groups', { token: admin.token, body: { name: 'Kimironko neighbours', handles: [b.handle, c.handle] } }), 201);
  const g = created.conversation;
  assert.equal(g.category, 'group');
  assert.equal(g.group.member_count, 3);
  assert.equal(g.group.i_am_admin, true);
  assert.equal(g.members.filter((m) => m.admin).length, 1);

  ok(await h.api('POST', `/neighbour/conversations/${g.id}/messages`, { token: b.token, body: { body: 'Water is back on our street' } }), 201);
  const forC = ok(await h.api('GET', '/neighbour/conversations?category=group', { token: c.token }));
  const row = forC.conversations.find((x) => x.id === g.id);
  assert.equal(row.unread_count, 1);
  assert.match(row.last_message_preview, /Group Bee: Water is back/);
  const view = ok(await h.api('GET', `/neighbour/conversations/${g.id}`, { token: c.token }));
  const msg = view.messages.find((m) => m.body === 'Water is back on our street');
  assert.equal(msg.author.display_name, 'Group Bee');
  assert.ok(view.messages.some((m) => m.system && /created the group/.test(m.body)));

  // Only admins add or remove; non-members see nothing.
  assert.equal((await h.api('POST', `/neighbour/groups/${g.id}/members`, { token: b.token, body: { handles: [d.handle] } })).status, 403);
  assert.equal((await h.api('GET', `/neighbour/conversations/${g.id}`, { token: d.token })).status, 404);
  ok(await h.api('POST', `/neighbour/groups/${g.id}/members`, { token: admin.token, body: { handles: [d.handle] } }));
  ok(await h.api('GET', `/neighbour/conversations/${g.id}`, { token: d.token }));
  ok(await h.api('PUT', `/neighbour/groups/${g.id}/admins/${b.handle}`, { token: admin.token, body: { admin: true } }));
  ok(await h.api('DELETE', `/neighbour/groups/${g.id}/members/${d.handle}`, { token: b.token }));
  assert.equal((await h.api('GET', `/neighbour/conversations/${g.id}`, { token: d.token })).status, 404);
  ok(await h.api('PUT', `/neighbour/groups/${g.id}`, { token: admin.token, body: { name: 'Kimironko street' } }));

  // Leaving: the last admin leaving passes admin on.
  ok(await h.api('POST', `/neighbour/groups/${g.id}/leave`, { token: admin.token }));
  ok(await h.api('POST', `/neighbour/groups/${g.id}/leave`, { token: b.token }));
  const after = ok(await h.api('GET', `/neighbour/conversations/${g.id}`, { token: c.token })).conversation;
  assert.equal(after.title, 'Kimironko street');
  assert.equal(after.group.i_am_admin, true);
  // Direct chats still work as before.
  const direct = ok(await h.api('POST', '/neighbour/conversations', { token: c.token, body: { handle: b.handle } })).conversation;
  assert.equal(direct.category, 'direct');
});

test('posts: ask for a service with a photo or video, others see it and message the poster', async () => {
  const asker = await person('Post Asker');
  const helper = await neighbourAccount('Gilbert Fixer', ['Plumbing']);
  const text = await h.api('POST', '/neighbour/posts', { token: asker.token, body: { body: 'I need a plumber in Remera today', service: 'Plumbing' } });
  assert.equal(text.status, 201, JSON.stringify(text.body));
  const photo = await upload(asker.token, '/neighbour/posts', 'media', PNG, 'image/png', 'leak.png', { body: 'This is the leaking pipe' });
  assert.equal(photo.status, 201, JSON.stringify(photo.body));
  assert.equal(photo.body.post.media.kind, 'image');
  const video = await upload(asker.token, '/neighbour/posts', 'media', MP4, 'video/mp4', 'leak.mp4', { body: 'A short video of it' });
  assert.equal(video.status, 201, JSON.stringify(video.body));
  assert.equal(video.body.post.media.kind, 'video');
  // A fake video (an HTML page labelled video/mp4) is refused.
  const fake = await upload(asker.token, '/neighbour/posts', 'media', Buffer.from('<html><script>alert(1)</script></html>'), 'video/mp4', 'x.mp4', { body: 'fake' });
  assert.equal(fake.status, 400);

  const feed = ok(await h.api('GET', '/neighbour/posts', { token: helper.token }));
  assert.ok(feed.posts.some((p) => p.body === 'I need a plumber in Remera today' && p.author.handle === asker.handle && !p.mine));
  const search = ok(await h.api('GET', '/neighbour/posts?q=plumb', { token: helper.token }));
  assert.ok(search.posts.length >= 1);
  const media = await fetch(`${h.baseUrl()}${video.body.post.media.url}`, { headers: { Authorization: `Bearer ${helper.token}` } });
  assert.equal(media.status, 200);
  assert.equal(media.headers.get('content-type'), 'video/mp4');
  assert.equal((await fetch(`${h.baseUrl()}${video.body.post.media.url}`)).status, 401);

  // The helper messages the poster.
  const chat = ok(await h.api('POST', '/neighbour/conversations', { token: helper.token, body: { handle: asker.handle } })).conversation;
  ok(await h.api('POST', `/neighbour/conversations/${chat.id}/messages`, { token: helper.token, body: { body: 'I can come at 3pm' } }), 201);

  // Only the author deletes; a reported post can be reported.
  assert.equal((await h.api('DELETE', `/neighbour/posts/${text.body.post.id}`, { token: helper.token })).status, 404);
  ok(await h.api('POST', '/neighbour/reports', { token: helper.token, body: { handle: asker.handle, reason: 'spam', post_id: photo.body.post.id } }), 201);
  ok(await h.api('DELETE', `/neighbour/posts/${text.body.post.id}`, { token: asker.token }));
  const mine = ok(await h.api('GET', '/neighbour/posts?mine=1', { token: asker.token }));
  assert.ok(!mine.posts.some((p) => p.id === text.body.post.id));
});

test('short videos can be sent in chats and are served only to the chat\'s people', async () => {
  const a = await person('Video Sender');
  const b = await person('Video Getter');
  const outsider = await person('Video Outsider');
  const chat = ok(await h.api('POST', '/neighbour/conversations', { token: a.token, body: { handle: b.handle } })).conversation;
  const sent = await upload(a.token, `/neighbour/conversations/${chat.id}/messages`, 'file', MP4, 'video/mp4', 'clip.mp4');
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  assert.equal(sent.body.message.kind, 'video');
  assert.equal(sent.body.message.attachment.type, 'video/mp4');
  const url = `${h.baseUrl()}${sent.body.message.attachment.url}`;
  const forB = await fetch(url, { headers: { Authorization: `Bearer ${b.token}` } });
  assert.equal(forB.status, 200);
  assert.match(forB.headers.get('content-disposition'), /^inline/);
  assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${outsider.token}` } })).status, 404);
  const inbox = ok(await h.api('GET', '/neighbour/conversations', { token: b.token }));
  assert.equal(inbox.conversations.find((c) => c.id === chat.id).last_message_preview, 'Video');
  // Photos still work as before.
  const photo = await upload(a.token, `/neighbour/conversations/${chat.id}/messages`, 'file', PNG, 'image/png', 'p.png');
  assert.equal(photo.status, 201);
  assert.equal(photo.body.message.kind, 'image');
  assert.ok(models);
});
