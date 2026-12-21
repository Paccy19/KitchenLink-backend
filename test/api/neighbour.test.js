// My Neighbour: people-to-people messages across roles.
// - Find anyone by name or username (no phone, email or ids in answers).
// - Start a chat at once; one chat per pair, even when both open it together.
// - Read receipts, unread counts, typing, archive, attachments for the two people only.
// - Blocking, admin restrictions and first-contact limits are enforced.
// - Admins see only reported messages, never the chat; existing chats keep working.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let config;
let signToken;
let adminToken;
let supportToken;
let seq = 0;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

async function person(name) {
  const c = await h.createCustomer(name);
  const me = ok(await h.api('GET', '/neighbour/me', { token: c.token })).profile;
  return { ...c, handle: me.handle };
}

async function driverPerson(name) {
  seq += 1;
  const phone = `+25073${String((process.pid + seq) % 10000).padStart(4, '0')}${String(seq).padStart(3, '0')}`;
  const driver = await models.Driver.create({ name, phone, verification_status: 'approved' });
  await models.AccountIdentity.create({ phone, driver_id: driver._id });
  const token = signToken({ sub: String(driver._id), role: config.delivery.jwtRole });
  const me = ok(await h.api('GET', '/neighbour/me', { token })).profile;
  return { token, handle: me.handle, driver };
}

async function sendFile(token, conversationId, buffer, type, filename) {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type }), filename);
  const response = await fetch(`${h.baseUrl()}/neighbour/conversations/${conversationId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  return { status: response.status, body: await response.json() };
}

before(async () => {
  await h.start();
  models = require('../../src/models');
  config = require('../../src/config');
  ({ signToken } = require('../../src/utils/jwt'));
  const { hashPassword } = require('../../src/utils/password');
  for (const [email, role] of [[`nb-super-${process.pid}@kitchenlink.test`, 'super_admin'], [`nb-finance-${process.pid}@kitchenlink.test`, 'finance_officer']]) {
    await models.Admin.create({ name: 'NB Admin', email, password_hash: await hashPassword('Admin-Password-2026!'), role, status: 'active', is_active: true, two_factor_enabled: false, uses_default_password: false });
  }
  adminToken = ok(await h.api('POST', '/admin/auth/login', { body: { email: `nb-super-${process.pid}@kitchenlink.test`, password: 'Admin-Password-2026!' } })).token;
  supportToken = ok(await h.api('POST', '/admin/auth/login', { body: { email: `nb-finance-${process.pid}@kitchenlink.test`, password: 'Admin-Password-2026!' } })).token;
});
after(h.stop);

test('people find each other by name or username, never by phone, and see no private details', async () => {
  const amina = await person('Amina Neighbour');
  const bosco = await person('Bosco Searcher');
  ok(await h.api('PUT', '/neighbour/me', { token: amina.token, body: { username: 'amina_k' } }));

  const byName = ok(await h.api('GET', '/neighbour/people?q=amina', { token: bosco.token }));
  assert.equal(byName.people.length, 1);
  assert.deepEqual(Object.keys(byName.people[0]).sort(), ['available', 'display_name', 'handle', 'online', 'services', 'username']);
  assert.equal(byName.people[0].display_name, 'Amina Neighbour');
  const text = JSON.stringify(byName);
  assert.ok(!text.includes(amina.phone) && !text.includes(amina.customer.id), 'no phone or id');

  assert.equal(ok(await h.api('GET', '/neighbour/people?q=@amina_', { token: bosco.token })).people[0].username, 'amina_k');
  assert.equal(ok(await h.api('GET', `/neighbour/people?q=${amina.phone.slice(-6)}`, { token: bosco.token })).people.length, 0, 'phone digits find nobody');
  assert.equal((await h.api('GET', '/neighbour/people?q=a', { token: bosco.token })).status, 400, 'at least 2 letters');
  assert.equal((await h.api('GET', '/neighbour/people?q=amina')).status, 401, 'signed-in only');

  // Usernames are unique and validated.
  assert.equal((await h.api('PUT', '/neighbour/me', { token: bosco.token, body: { username: 'amina_k' } })).status, 409);
  assert.equal((await h.api('PUT', '/neighbour/me', { token: bosco.token, body: { username: 'admin' } })).status, 400);
  assert.equal((await h.api('PUT', '/neighbour/me', { token: bosco.token, body: { display_name: 'Call 0788123456' } })).status, 400);

  // Hidden from search: not found, but nothing else changes.
  ok(await h.api('PUT', '/neighbour/me', { token: amina.token, body: { discoverable: false } }));
  assert.equal(ok(await h.api('GET', '/neighbour/people?q=amina', { token: bosco.token })).people.length, 0);
  ok(await h.api('PUT', '/neighbour/me', { token: amina.token, body: { discoverable: true } }));

  // Suspended accounts don't show.
  await models.Customer.updateOne({ _id: amina.customer.id }, { $set: { is_active: false } });
  assert.equal(ok(await h.api('GET', '/neighbour/people?q=amina', { token: bosco.token })).people.length, 0);
  await models.Customer.updateOne({ _id: amina.customer.id }, { $set: { is_active: true } });
});

test('someone who never opened My Neighbour is found by search', async () => {
  const seeker = await person('Sam Seeker');
  ok(await h.api('GET', '/neighbour/people?q=zz', { token: seeker.token }));
  await new Promise((resolve) => setTimeout(resolve, 5100));
  const fresh = await h.createCustomer('Zawadi Newcomer');
  ok(await h.api('GET', '/identity/me', { token: fresh.token })); // as signing in does
  const found = ok(await h.api('GET', '/neighbour/people?q=zawadi', { token: seeker.token }));
  assert.equal(found.people[0]?.display_name, 'Zawadi Newcomer');
  assert.ok(fresh.token);
});

test('a direct chat across roles: one per pair, receipts, unread, typing, archive', async () => {
  const claire = await person('Claire Chat');
  const rider = await driverPerson('Didier Rider');

  // Both open it at the same moment: still one chat.
  const [a, b] = await Promise.all([
    h.api('POST', '/neighbour/conversations', { token: claire.token, body: { handle: rider.handle } }),
    h.api('POST', '/neighbour/conversations', { token: rider.token, body: { handle: claire.handle } }),
  ]);
  const chatId = ok(a).conversation.id;
  assert.equal(ok(b).conversation.id, chatId);
  assert.equal(await models.ChatConversation.countDocuments({ category: 'direct' }).then((n) => n >= 1), true);
  assert.equal((await h.api('POST', '/neighbour/conversations', { token: claire.token, body: { handle: claire.handle } })).status, 400);

  const sent = ok(await h.api('POST', `/neighbour/conversations/${chatId}/messages`, { token: claire.token, body: { body: 'Hello neighbour!' } }), 201).message;
  assert.equal(sent.status, 'sent');
  assert.equal(ok(await h.api('GET', '/neighbour/unread-count', { token: rider.token })).unread_count, 1);

  // The rider's inbox: the chat with Claire, unread. Polling the inbox means it reached their phone.
  const inbox = ok(await h.api('GET', '/neighbour/conversations', { token: rider.token }));
  const item = inbox.conversations.find((c) => c.id === chatId);
  assert.equal(item.title, 'Claire Chat');
  assert.equal(item.unread_count, 1);
  let mine = ok(await h.api('GET', `/neighbour/conversations/${chatId}`, { token: claire.token })).messages.at(-1);
  assert.equal(mine.status, 'delivered');

  // Typing shows for a few seconds.
  ok(await h.api('POST', `/neighbour/conversations/${chatId}/typing`, { token: rider.token }));
  assert.equal(ok(await h.api('GET', `/neighbour/conversations/${chatId}`, { token: claire.token })).conversation.typing, true);

  // The rider opens it: read.
  const opened = ok(await h.api('GET', `/neighbour/conversations/${chatId}`, { token: rider.token }));
  assert.equal(opened.messages[0].body, 'Hello neighbour!');
  assert.equal(opened.messages[0].mine, false);
  mine = ok(await h.api('GET', `/neighbour/conversations/${chatId}`, { token: claire.token })).messages.at(-1);
  assert.equal(mine.status, 'read');
  assert.equal(ok(await h.api('GET', '/neighbour/unread-count', { token: rider.token })).unread_count, 0);

  // Polling with `after` returns only newer messages.
  const reply = ok(await h.api('POST', `/neighbour/conversations/${chatId}/messages`, { token: rider.token, body: { body: 'Hi Claire' } }), 201).message;
  const newer = ok(await h.api('GET', `/neighbour/conversations/${chatId}?after=${encodeURIComponent(sent.created_at)}`, { token: claire.token }));
  assert.deepEqual(newer.messages.map((m) => m.id), [reply.id]);

  // Archive hides it; a new message brings it back.
  ok(await h.api('PUT', `/neighbour/conversations/${chatId}/archive`, { token: claire.token, body: { archived: true } }));
  assert.ok(!ok(await h.api('GET', '/neighbour/conversations', { token: claire.token })).conversations.some((c) => c.id === chatId));
  assert.ok(ok(await h.api('GET', '/neighbour/conversations?filter=archived', { token: claire.token })).conversations.some((c) => c.id === chatId));
  ok(await h.api('POST', `/neighbour/conversations/${chatId}/messages`, { token: rider.token, body: { body: 'Still there?' } }), 201);
  assert.ok(ok(await h.api('GET', '/neighbour/conversations', { token: claire.token })).conversations.some((c) => c.id === chatId));

  // Only the two people can open it.
  const outsider = await person('Eric Outsider');
  assert.equal((await h.api('GET', `/neighbour/conversations/${chatId}`, { token: outsider.token })).status, 404);
  assert.equal((await h.api('POST', `/neighbour/conversations/${chatId}/messages`, { token: outsider.token, body: { body: 'hi' } })).status, 404);
});

test('photos and PDFs are checked and only the chat\'s two people can download them', async () => {
  const fiona = await person('Fiona Files');
  const gaby = await person('Gaby Gets');
  const chatId = ok(await h.api('POST', '/neighbour/conversations', { token: fiona.token, body: { handle: gaby.handle } })).conversation.id;

  const photo = ok(await sendFile(fiona.token, chatId, PNG, 'image/png', 'dot.png'), 201).message;
  assert.equal(photo.kind, 'image');
  assert.match(photo.attachment.url, new RegExp(`^/neighbour/conversations/${chatId}/messages/`));
  const download = await fetch(`${h.baseUrl()}${photo.attachment.url}`, { headers: { Authorization: `Bearer ${gaby.token}` } });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'image/png');
  const outsider = await person('Hana Hacker');
  const denied = await fetch(`${h.baseUrl()}${photo.attachment.url}`, { headers: { Authorization: `Bearer ${outsider.token}` } });
  assert.equal(denied.status, 404);

  // A web page dressed up as a picture is refused.
  const fake = await sendFile(fiona.token, chatId, Buffer.from('<html><script>alert(1)</script></html>'), 'image/png', 'x.png');
  assert.equal(fake.status, 400);
  const script = await sendFile(fiona.token, chatId, Buffer.from('#!/bin/sh'), 'text/x-sh', 'x.sh');
  assert.equal(script.status, 400);
});

test('blocking, first-contact limits and admin restrictions stop messages', async () => {
  const ivan = await person('Ivan Insistent');
  const jane = await person('Jane Blocker');
  const chatId = ok(await h.api('POST', '/neighbour/conversations', { token: ivan.token, body: { handle: jane.handle } })).conversation.id;

  // Until Jane replies, Ivan can send only a few messages.
  for (let i = 1; i <= 5; i += 1) {
    ok(await h.api('POST', `/neighbour/conversations/${chatId}/messages`, { token: ivan.token, body: { body: `Message ${i}` } }), 201);
  }
  const sixth = await h.api('POST', `/neighbour/conversations/${chatId}/messages`, { token: ivan.token, body: { body: 'Message 6' } });
  assert.equal(sixth.status, 403);
  assert.equal(sixth.body.error.code, 'NEIGHBOUR_WAIT_FOR_REPLY');

  // Jane blocks Ivan: he can't send or start a chat, and no longer finds her.
  ok(await h.api('POST', '/neighbour/blocks', { token: jane.token, body: { handle: ivan.handle } }));
  assert.equal((await h.api('POST', `/neighbour/conversations/${chatId}/messages`, { token: ivan.token, body: { body: 'hello?' } })).body.error.code, 'NEIGHBOUR_BLOCKED');
  assert.equal((await h.api('POST', '/neighbour/conversations', { token: ivan.token, body: { handle: jane.handle } })).status, 404);
  assert.equal(ok(await h.api('GET', '/neighbour/people?q=jane blo', { token: ivan.token })).people.length, 0);
  assert.equal(ok(await h.api('GET', `/neighbour/conversations/${chatId}`, { token: jane.token })).conversation.can_send, false);
  assert.equal(ok(await h.api('GET', '/neighbour/blocks', { token: jane.token })).blocked[0].display_name, 'Ivan Insistent');

  // Unblock: messages flow again (and her reply lifts the first-contact limit).
  ok(await h.api('DELETE', `/neighbour/blocks/${ivan.handle}`, { token: jane.token }));
  ok(await h.api('POST', `/neighbour/conversations/${chatId}/messages`, { token: jane.token, body: { body: 'Please stop.' } }), 201);
  ok(await h.api('POST', `/neighbour/conversations/${chatId}/messages`, { token: ivan.token, body: { body: 'Message 6' } }), 201);

  // Jane reports one of Ivan's messages.
  const ivansMessage = ok(await h.api('GET', `/neighbour/conversations/${chatId}`, { token: jane.token })).messages.find((m) => !m.mine);
  ok(await h.api('POST', '/neighbour/reports', {
    token: jane.token,
    body: { handle: ivan.handle, conversation_id: chatId, message_id: ivansMessage.id, reason: 'harassment', details: 'Keeps writing' },
  }), 201);
  // Her own message can't be reported as his.
  const janesMessage = ok(await h.api('GET', `/neighbour/conversations/${chatId}`, { token: jane.token })).messages.find((m) => m.mine);
  assert.equal((await h.api('POST', '/neighbour/reports', {
    token: jane.token,
    body: { handle: ivan.handle, conversation_id: chatId, message_id: janesMessage.id, reason: 'spam' },
  })).status, 400);

  // Admins: only with the permission; they see the reported message, not the chat.
  assert.equal((await h.api('GET', '/admin/neighbour/reports', { token: supportToken })).status, 403);
  const reports = ok(await h.api('GET', '/admin/neighbour/reports?status=open', { token: adminToken }));
  const report = reports.items.find((r) => r.reported_name === 'Ivan Insistent');
  assert.equal(report.message.body, ivansMessage.body);
  assert.ok(!JSON.stringify(reports).includes('Please stop.'), 'the rest of the chat stays private');
  // Direct chats never appear in the admin chat list.
  const adminChats = ok(await h.api('GET', '/admin/chats', { token: adminToken }));
  assert.ok(!JSON.stringify(adminChats).includes(chatId));
  assert.equal((await h.api('GET', `/admin/chats/${chatId}`, { token: adminToken })).status, 404);

  ok(await h.api('POST', `/admin/neighbour/reports/${report.id}/resolve`, { token: adminToken, body: { action: 'restrict', days: 3, note: 'Harassment' } }));
  const blocked = await h.api('POST', `/neighbour/conversations/${chatId}/messages`, { token: ivan.token, body: { body: 'Message 7' } });
  assert.equal(blocked.body.error.code, 'NEIGHBOUR_RESTRICTED');
  assert.ok(await models.AdminActionLog.exists({ action: 'neighbour.report_restrict' }), 'audited');
  assert.equal((await h.api('POST', `/admin/neighbour/reports/${report.id}/resolve`, { token: adminToken, body: { action: 'dismiss' } })).status, 409);
  ok(await h.api('POST', `/admin/neighbour/reports/${report.id}/lift-restriction`, { token: adminToken }));
  ok(await h.api('POST', `/neighbour/conversations/${chatId}/messages`, { token: ivan.token, body: { body: 'Sorry.' } }), 201);
});

test('existing customer–kitchen chats keep working and show in the inbox as links', async () => {
  const kim = await person('Kim Customer');
  const { vendor } = await h.createKitchen({ name: 'Neighbour Kitchen', verification_status: 'approved' });
  // A kitchen chat made the way the customer–kitchen chat makes it.
  const chatRepository = require('../../src/repositories/chatRepository');
  const kitchenChat = await chatRepository.findOrCreate(kim.customer.id, vendor._id);
  await chatRepository.addMessage(kitchenChat, { role: 'vendor', authorId: vendor._id, body: 'Your cake is ready' });

  const listed = ok(await h.api('GET', '/chats', { token: kim.token }));
  assert.equal(listed.conversations[0].id, String(kitchenChat._id), 'the old chat list is unchanged');
  const openedOld = ok(await h.api('GET', `/chats/${kitchenChat._id}`, { token: kim.token }));
  assert.equal(openedOld.messages.at(-1).body, 'Your cake is ready');

  const inbox = ok(await h.api('GET', '/neighbour/conversations?category=order', { token: kim.token }));
  const link = inbox.conversations.find((c) => c.id === `kitchen-${kitchenChat._id}`);
  assert.equal(link.title, 'Neighbour Kitchen');
  assert.equal(link.read_only, true);
  assert.equal(link.open_url, `/support?tab=kitchens&chat=${kitchenChat._id}`);
  // A direct-chat id can't be used on the kitchen chat endpoints, and the reverse.
  assert.equal((await h.api('GET', `/neighbour/conversations/${kitchenChat._id}`, { token: kim.token })).status, 404);
});

test('with no name typed, My Neighbour lists everyone who can be found, so anyone can pick someone to talk to', async () => {
  const viewer = await person('Olive Browser');
  const kitchenOwner = await person('Pacifique Everyone');
  const hidden = await person('Quiet Everyone');
  const blocker = await person('Rose Everyone');
  const rider = await driverPerson('Samuel Everyone');
  ok(await h.api('PUT', '/neighbour/me', { token: hidden.token, body: { discoverable: false } }));
  ok(await h.api('POST', '/neighbour/blocks', { token: blocker.token, body: { handle: viewer.handle } }));

  const names = new Set();
  let page = 1;
  let more = true;
  while (more && page <= 10) {
    const result = ok(await h.api('GET', `/neighbour/people?page=${page}`, { token: viewer.token }));
    assert.equal(result.meta.everyone, true);
    result.people.forEach((p) => names.add(p.display_name));
    for (const p of result.people) assert.deepEqual(Object.keys(p).sort(), ['available', 'display_name', 'handle', 'online', 'services', 'username'], 'no private details');
    more = result.meta.has_more;
    page += 1;
  }
  assert.ok(names.has('Pacifique Everyone'), 'customers are listed');
  assert.ok(names.has('Samuel Everyone'), 'other roles too (a delivery worker)');
  assert.equal(names.has('Quiet Everyone'), false, 'people who hid themselves are not');
  assert.equal(names.has('Rose Everyone'), false, 'nor someone who blocked me');
  assert.equal(names.has('Olive Browser'), false, 'nor me');

  // Picked from the list: the chat opens at once, no request or approval.
  const opened = ok(await h.api('POST', '/neighbour/conversations', { token: viewer.token, body: { handle: kitchenOwner.handle } }));
  ok(await h.api('POST', `/neighbour/conversations/${opened.conversation.id}/messages`, { token: viewer.token, body: { body: 'Hello from the list!' } }), 201);
  assert.ok(rider.handle);
});
