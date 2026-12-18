// The kitchen dashboard's bell and its Inbox read the same notifications:
// the team feed (GET /vendor/team/notifications) and the Team messages page
// (GET /vendor/inbox) agree on items, order, read state and unread counts;
// reading in one shows in the other; the kitchen account's notifications
// (GET /vendor/notifications) stay with their kitchen; and every change
// reaches open dashboards on the live channel.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { start, stop, api, createKitchen } = require('../helpers/testServer');
const { signToken } = require('../../src/utils/jwt');
const alerts = require('../../src/services/kitchen/alertService');
const notificationService = require('../../src/services/notificationService');
const liveEvents = require('../../src/services/liveEvents');

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const ownerToken = (vendor) => signToken({ sub: String(vendor._id), role: 'vendor' });

let A;
let B;
let ownerA;
let ownerB;
let managerA;

const feed = (token, query = '') => api('GET', `/vendor/team/notifications${query}`, { token }).then((r) => ok(r));
const inboxList = (token, query = '') => api('GET', `/vendor/inbox${query}`, { token }).then((r) => ok(r));
const badge = (token) => api('GET', '/vendor/team/notifications/unread-count', { token }).then((r) => ok(r).unread_count);
const account = (token) => api('GET', '/vendor/notifications', { token }).then((r) => ok(r));
const view = (items) => items.map(({ id, title, read, created_at }) => ({ id, title, read, created_at }));

/** A dashboard listening on the live channel: records the event types it receives. */
function listen(vendorId) {
  const req = new EventEmitter();
  const events = [];
  const res = {
    status() {},
    set() {},
    flushHeaders() {},
    write(chunk) {
      const match = /^event: (\w+)/.exec(chunk);
      if (match && match[1] !== 'hello') events.push(match[1]);
    },
  };
  liveEvents.subscribe(req, res, vendorId);
  return { events, close: () => req.emit('close') };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 450)); // live events merge for 300 ms

before(async () => {
  await start();
  A = await createKitchen({ name: 'Bell Kitchen A' });
  B = await createKitchen({ name: 'Bell Kitchen B' });
  ownerA = ownerToken(A.vendor);
  ownerB = ownerToken(B.vendor);
  const { roles } = ok(await api('GET', '/vendor/roles', { token: ownerA }));
  const role = roles.find((r) => r.template_key === 'kitchen_manager').id;
  const person = ok(await api('POST', '/vendor/staff', { token: ownerA, body: { name: 'Manager', phone: '0788690001', role_ids: [role] } }), 201);
  managerA = signToken({ sub: String(A.vendor._id), role: 'vendor', staff_id: person.id });

  // Kitchen A: a message to everyone, then two alerts, a moment apart so the order is certain.
  ok(await api('POST', '/vendor/inbox', { token: ownerA, body: { title: 'Team meeting at 4', body: 'In the back room.', to: { all: true } } }), 201);
  await new Promise((resolve) => setTimeout(resolve, 15));
  await alerts.emit(A.vendor._id, 'stock', { title: 'Low on milk', permission: 'stock.view' });
  await new Promise((resolve) => setTimeout(resolve, 15));
  await alerts.emit(A.vendor._id, 'reservations', { title: 'New booking: Aline (4)', permission: 'reservations.view' });
  // Kitchen B has its own.
  await alerts.emit(B.vendor._id, 'stock', { title: 'B only: low on flour', permission: 'stock.view' });
  await notificationService.notifyVendor(A.vendor._id, { type: 'payout_update', title: 'Payout sent', body: 'RWF 10,000 to your account.' });
  await notificationService.notifyVendor(B.vendor._id, { type: 'payout_update', title: 'B only: payout sent', body: 'RWF 5,000.' });
});

after(stop);

test('the bell and Team messages show the same items, in the same order, with the same unread count', async () => {
  const bell = await feed(ownerA, '?limit=50');
  const page = await inboxList(ownerA, '?limit=60');
  assert.deepEqual(view(bell.items), view(page.items));
  assert.deepEqual(bell.items.map((n) => n.title), ['New booking: Aline (4)', 'Low on milk', 'Team meeting at 4']);
  // The sender has read their own message already: the two alerts are unread.
  assert.deepEqual(bell.items.map((n) => n.read), [false, false, true]);
  assert.equal(bell.unread_count, 2);
  assert.equal(page.unread_count, 2);
  assert.equal(await badge(ownerA), 2);
  // The bell's filters are the page's kinds.
  assert.deepEqual(view((await feed(ownerA, '?filter=alerts')).items), view((await inboxList(ownerA, '?kind=alert')).items));
  assert.deepEqual(view((await feed(ownerA, '?filter=messages')).items), view((await inboxList(ownerA, '?kind=message')).items));
});

test('reading on the Team messages page shows in the bell, and read-all in the bell shows on the page', async () => {
  const [first] = (await inboxList(ownerA)).items;
  assert.equal(first.read, false);
  ok(await api('POST', `/vendor/inbox/${first.id}/read`, { token: ownerA }));
  assert.equal(await badge(ownerA), 1);
  assert.equal((await feed(ownerA)).items.find((n) => n.id === first.id).read, true);

  ok(await api('POST', '/vendor/team/notifications/read-all', { token: ownerA }));
  assert.equal(await badge(ownerA), 0);
  const page = await inboxList(ownerA);
  assert.equal(page.unread_count, 0);
  assert.ok(page.items.every((n) => n.read));
});

test('read state is per person: the owner reading does not read it for the manager', async () => {
  const bell = await feed(managerA, '?limit=50');
  assert.equal(bell.unread_count, await badge(managerA));
  assert.ok(bell.unread_count >= 1, 'the manager still has unread items');
  assert.deepEqual(view(bell.items), view((await inboxList(managerA, '?limit=60')).items));
});

test('a kitchen never sees or reads another kitchen\'s notifications', async () => {
  const bTeam = await feed(ownerB, '?limit=50');
  assert.deepEqual(bTeam.items.map((n) => n.title), ['B only: low on flour']);
  assert.ok((await inboxList(ownerB, '?limit=60')).items.every((n) => n.title.startsWith('B only')));
  assert.deepEqual((await account(ownerB)).notifications.map((n) => n.title), ['B only: payout sent']);
  assert.deepEqual((await account(ownerA)).notifications.map((n) => n.title), ['Payout sent']);

  // Kitchen B marking kitchen A's items read changes nothing for A.
  const managerItem = (await feed(managerA)).items.find((n) => !n.read);
  ok(await api('POST', `/vendor/team/notifications/${managerItem.id}/read`, { token: ownerB }));
  ok(await api('POST', `/vendor/inbox/${managerItem.id}/read`, { token: ownerB }));
  ok(await api('POST', '/vendor/team/notifications/read-all', { token: ownerB }));
  assert.equal((await feed(ownerA)).items.find((n) => n.id === managerItem.id).read, true); // read earlier by A's owner
  assert.equal((await feed(managerA)).items.find((n) => n.id === managerItem.id).read, false);
  const [payout] = (await account(ownerA)).notifications;
  const res = await api('POST', `/vendor/notifications/${payout.id}/read`, { token: ownerB });
  assert.equal(res.status, 404);
  assert.equal((await account(ownerA)).unread_count, 1);
});

test('new notifications and read changes reach open dashboards of that kitchen only', async () => {
  const a = listen(A.vendor._id);
  const b = listen(B.vendor._id);
  try {
    await notificationService.notifyVendor(A.vendor._id, { type: 'order_placed', title: 'New order', body: 'KL-1 · RWF 4,000' });
    await settle();
    assert.deepEqual(a.events, ['notification'], 'a new kitchen notification is announced');
    assert.deepEqual(b.events, []);

    const fresh = (await account(ownerA)).notifications.find((n) => n.title === 'New order');
    ok(await api('POST', `/vendor/notifications/${fresh.id}/read`, { token: ownerA }));
    await settle();
    assert.equal(a.events.length, 2, 'reading a kitchen notification is announced');

    ok(await api('POST', '/vendor/notifications/read-all', { token: ownerA }));
    await settle();
    assert.equal(a.events.length, 3, 'read-all is announced');
    ok(await api('POST', '/vendor/notifications/read-all', { token: ownerA }));
    await settle();
    assert.equal(a.events.length, 3, 'nothing left to read: no event');

    const unread = (await feed(managerA)).items.find((n) => !n.read);
    ok(await api('POST', `/vendor/team/notifications/${unread.id}/read`, { token: managerA }));
    await settle();
    assert.equal(a.events.length, 4, 'reading a team notification is announced');
    ok(await api('POST', '/vendor/inbox', { token: ownerA, body: { title: 'Close at 9 tonight', to: { all: true } } }), 201);
    await settle();
    assert.equal(a.events.length, 5, 'a new team message is announced');
    assert.ok((await badge(managerA)) >= 1);
    ok(await api('POST', '/vendor/inbox/read-all', { token: managerA }));
    await settle();
    assert.equal(a.events.length, 6, 'read-all on the Team messages page is announced');
    assert.equal(await badge(managerA), 0);
    assert.deepEqual(b.events, []);
  } finally {
    a.close();
    b.close();
  }
});
