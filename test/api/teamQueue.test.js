// Team inbox as an action queue: department staff accept / decline / mark
// ready their own department's tickets, waiters pick up and serve at their
// tables, managers see everything. Accepting is a lock: of two people at once,
// one wins. A declined ticket waits for a manager, who is alerted. The order's
// status follows its tickets. Changes reach open screens on the live channel.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { start, stop, api, baseUrl, createKitchen } = require('../helpers/testServer');
const { signToken } = require('../../src/utils/jwt');
const { Order } = require('../../src/models');
const { statusFromTickets } = require('../../src/services/kitchen/ticketService');

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const code = (res) => res.body?.error?.code;

let K;
let owner;
const dish = {};
const staff = {};
let dept;
let table;
let busyTable;

const tokenOf = (who) => (who === 'owner' ? owner : staff[who].token);
const queue = async (who) => ok(await api('GET', '/vendor/team/queue', { token: tokenOf(who) }));
const allTickets = (q) => Object.values(q.groups).flat();
const act = (who, t, action, body = {}) => api('PATCH', `/vendor/team/tickets/${t.order_id}/${t.id}/${action}`, { token: tokenOf(who), body });
const placeOrder = async (tableToken, items) => ok(await api('POST', `/tables/${tableToken}/orders`, { body: { items, note: 'One cappuccino with oat milk' } }), 201).order;
const ticketsOf = async (orderId, who = 'owner') => allTickets(await queue(who)).filter((t) => t.order_id === orderId);

before(async () => {
  await start();
  K = await createKitchen({ name: 'Queue Kitchen' });
  owner = signToken({ sub: String(K.vendor._id), role: 'vendor' });
  for (const [key, name, price] of [['cappuccino', 'Cappuccino', 2000], ['americano', 'Americano', 1500], ['croissant', 'Croissant', 1800]]) {
    dish[key] = ok(await api('POST', '/vendor/menu', { token: owner, body: { name, price_rwf: price } }), 201).id;
  }
  ok(await api('POST', '/vendor/departments/setup', {
    token: owner,
    body: {
      departments: ['coffee', 'bakery'],
      dishes: [
        { menu_item_id: dish.cappuccino, category: 'coffee' },
        { menu_item_id: dish.americano, category: 'coffee' },
        { menu_item_id: dish.croissant, category: 'bakery' },
      ],
    },
  }));
  const { departments } = ok(await api('GET', '/vendor/departments', { token: owner }));
  dept = Object.fromEntries(departments.map((d) => [d.category, d.id]));
  const { roles } = ok(await api('GET', '/vendor/roles', { token: owner }));
  const role = (key) => roles.find((r) => r.template_key === key).id;
  let phone = 788680000;
  for (const [name, key, departmentIds] of [
    ['aline', 'barista', [dept.coffee]],
    ['bruno', 'barista', [dept.coffee]],
    ['baker', 'baker', [dept.bakery]],
    ['amina', 'server', []],
    ['bosco', 'server', []],
    ['manager', 'kitchen_manager', []],
    ['cashier', 'cashier', []],
  ]) {
    phone += 1;
    const person = ok(await api('POST', '/vendor/staff', { token: owner, body: { name, phone: `0${phone}`, role_ids: [role(key)], department_ids: departmentIds } }), 201);
    staff[name] = { id: person.id, token: signToken({ sub: String(K.vendor._id), role: 'vendor', staff_id: person.id }) };
  }
  table = ok(await api('POST', '/vendor/tables', { token: owner, body: { label: 'Table 15' } }), 201);
  busyTable = ok(await api('POST', '/vendor/tables', { token: owner, body: { label: 'Table 2' } }), 201);
  // Amina looks after Table 2.
  ok(await api('POST', '/vendor/table-sessions', { token: owner, body: { table_id: busyTable.id, guest_count: 2, server_id: staff.amina.id } }), 201);
});

after(stop);

test('the derived order status follows its tickets (declined holds it back)', () => {
  assert.equal(statusFromTickets([{ status: 'pending' }, { status: 'pending' }]), 'new');
  assert.equal(statusFromTickets([{ status: 'accepted' }, { status: 'pending' }]), 'accepted');
  assert.equal(statusFromTickets([{ status: 'preparing' }, { status: 'pending' }]), 'preparing');
  assert.equal(statusFromTickets([{ status: 'ready' }, { status: 'ready' }]), 'ready');
  assert.equal(statusFromTickets([{ status: 'ready' }, { status: 'cancelled' }]), 'ready');
  assert.equal(statusFromTickets([{ status: 'ready' }, { status: 'declined' }]), 'preparing', 'a declined ticket keeps the order open');
  assert.equal(statusFromTickets([{ status: 'declined' }]), 'new');
});

test('each person sees only their part, with the actions their role allows', async () => {
  const order = await placeOrder(table.token, [{ menu_item_id: dish.cappuccino, quantity: 2 }, { menu_item_id: dish.americano, quantity: 1 }, { menu_item_id: dish.croissant, quantity: 2 }]);
  const aline = (await ticketsOf(order.id, 'aline'));
  assert.equal(aline.length, 1, 'the barista sees only the coffee ticket');
  const coffee = aline[0];
  assert.equal(coffee.status, 'new');
  assert.equal(coffee.department.name, 'Coffee');
  assert.deepEqual(coffee.items.map((i) => `${i.quantity}× ${i.name}`), ['2× Cappuccino', '1× Americano']);
  assert.equal(coffee.note, 'One cappuccino with oat milk');
  assert.equal(coffee.destination.label, 'Table 15');
  assert.deepEqual(coffee.other_parts.map((p) => p.department_name), ['Bakery']);
  assert.deepEqual(coffee.actions, ['accept', 'decline']);
  assert.ok(coffee.created_at);

  const baker = await ticketsOf(order.id, 'baker');
  assert.deepEqual(baker.map((t) => t.department.name), ['Bakery']);
  assert.equal((await ticketsOf(order.id, 'amina')).length, 0, 'waiters see tickets only once they are ready');
  assert.equal((await ticketsOf(order.id, 'cashier')).length, 0);

  const manager = await ticketsOf(order.id, 'manager');
  assert.equal(manager.length, 2, 'the manager sees everything');
  assert.ok(manager.every((t) => t.actions.includes('reassign') && t.actions.includes('override')));

  // The server enforces it too.
  const bakery = baker[0];
  assert.equal((await act('aline', bakery, 'accept')).status, 403, 'not her department');
  assert.equal((await act('amina', coffee, 'accept')).status, 403, 'a waiter does not accept');
  assert.equal((await act('baker', bakery, 'pick-up')).status, 403);
  assert.equal((await act('aline', coffee, 'override', { status: 'ready' })).status, 403, 'only managers override');
  const counts = (await queue('aline')).counts;
  assert.ok(counts.needs_action >= 1);
});

test('the accept lock: two baristas at once, exactly one wins', async () => {
  const order = await placeOrder(table.token, [{ menu_item_id: dish.americano, quantity: 1 }]);
  const [ticket] = await ticketsOf(order.id, 'aline');
  const results = await Promise.all([act('aline', ticket, 'accept'), act('bruno', ticket, 'accept')]);
  const won = results.filter((r) => r.status === 200);
  const lost = results.filter((r) => r.status === 409);
  assert.equal(won.length, 1, JSON.stringify(results.map((r) => [r.status, r.body?.error?.code])));
  assert.equal(lost.length, 1);
  assert.equal(code(lost[0]), 'TICKET_ALREADY_ACCEPTED');
  const winner = won[0].body.ticket.accepted_by;
  assert.ok(['aline', 'bruno'].includes(winner));
  assert.equal(lost[0].body.error.message, `Already accepted by ${winner}.`);
  assert.equal(won[0].body.ticket.status, 'preparing', 'Accept & start goes straight to preparing');
  assert.ok(won[0].body.ticket.accepted_at);
  const saved = (await Order.findById(order.id).lean()).tickets[0];
  assert.equal(saved.accepted_by.name, winner);
  assert.ok(saved.history.some((h) => h.status === 'accepted' && h.by.name === winner));
});

test('ready → the table\'s waiter picks up, then serves; the order completes', async () => {
  const order = await placeOrder(busyTable.token, [{ menu_item_id: dish.cappuccino, quantity: 1 }]);
  const [ticket] = await ticketsOf(order.id, 'aline');
  ok(await act('aline', ticket, 'accept'));
  const ready = ok(await act('aline', ticket, 'ready')).ticket;
  assert.equal(ready.status, 'ready');
  assert.deepEqual(ready.actions, [], 'the barista has nothing left to do');

  // Table 2 is Amina's: Bosco (another waiter) doesn't get it.
  assert.equal((await ticketsOf(order.id, 'bosco')).length, 0);
  assert.equal((await act('bosco', ticket, 'pick-up')).status, 403);
  const [forAmina] = await ticketsOf(order.id, 'amina');
  assert.deepEqual(forAmina.actions, ['pick_up']);
  assert.equal(forAmina.waiter.name, 'amina');
  const picked = ok(await act('amina', forAmina, 'pick-up')).ticket;
  assert.equal(picked.status, 'picked_up');
  assert.equal(picked.picked_up_by, 'amina');
  assert.deepEqual(picked.actions, ['serve']);
  const served = ok(await act('amina', forAmina, 'serve'));
  assert.equal(served.ticket.status, 'served');
  assert.equal(served.order_status, 'delivered', 'everything served: the dine-in order is complete');
  const done = (await queue('amina')).groups.done;
  assert.ok(done.some((t) => t.id === ticket.id), 'it shows under "Done today"');
});

test('declining needs a reason, alerts the managers, and the order waits for them', async () => {
  const order = await placeOrder(table.token, [{ menu_item_id: dish.americano, quantity: 1 }, { menu_item_id: dish.croissant, quantity: 2 }]);
  const [bakery] = await ticketsOf(order.id, 'baker');
  const [coffee] = await ticketsOf(order.id, 'aline');
  assert.equal(code(await act('baker', bakery, 'decline', {})), 'VALIDATION_ERROR');
  assert.equal(code(await act('baker', bakery, 'decline', { reason: 'other' })), 'VALIDATION_ERROR', '"other" needs a few words');
  const declined = ok(await act('baker', bakery, 'decline', { reason: 'out_of_stock', note: 'No croissants left' })).ticket;
  assert.equal(declined.status, 'declined');
  assert.deepEqual(declined.declined, { reason: 'out_of_stock', reason_label: 'Out of stock', note: 'No croissants left', at: declined.declined.at, by: 'baker' });

  // The coffee is made; the order is not "ready" while its bakery part is declined.
  ok(await act('aline', coffee, 'accept'));
  ok(await act('aline', coffee, 'ready'));
  const saved = await Order.findById(order.id).lean();
  assert.notEqual(saved.status, 'ready');
  assert.equal(statusFromTickets(saved.tickets), 'preparing');

  // Managers hear about it at once, and it can't be switched off.
  await new Promise((resolve) => setTimeout(resolve, 150));
  const feed = ok(await api('GET', '/vendor/team/notifications?filter=alerts', { token: staff.manager.token }));
  const alert = feed.items.find((n) => n.title === 'Declined: Bakery · Table 15');
  assert.ok(alert, JSON.stringify(feed.items.map((n) => n.title)));
  assert.match(alert.body, /baker: Out of stock — No croissants left/);
  assert.equal((await api('GET', '/vendor/team/notifications', { token: staff.aline.token })).body.items.filter((n) => n.title.startsWith('Declined')).length, 0, 'not a barista\'s business');

  // The manager sees it under "declined" and reopens it for the bakery.
  const forManager = (await queue('manager')).groups.declined.find((t) => t.id === bakery.id);
  assert.deepEqual(forManager.actions, ['reopen', 'reassign', 'override']);
  assert.equal((await act('baker', bakery, 'accept')).status, 409, 'nobody prepares a declined ticket until it is reopened');
  const reopened = ok(await act('manager', bakery, 'reassign')).ticket;
  assert.equal(reopened.status, 'new');
  assert.equal(reopened.declined, null);
  ok(await act('baker', bakery, 'accept'));
});

test('a manager overrides any stage; others cannot', async () => {
  const order = await placeOrder(table.token, [{ menu_item_id: dish.croissant, quantity: 1 }]);
  const [ticket] = await ticketsOf(order.id, 'manager');
  assert.equal(code(await act('manager', ticket, 'override', { status: 'flying' })), 'VALIDATION_ERROR');
  const ready = ok(await act('manager', ticket, 'override', { status: 'ready', note: 'Made by the manager' })).ticket;
  assert.equal(ready.status, 'ready');
  const served = ok(await act('manager', ticket, 'override', { status: 'served' }));
  assert.equal(served.ticket.status, 'served');
  assert.equal(served.order_status, 'delivered');
});

test('the notification bell: unread count, filters, mark read; order tickets are not in it', async () => {
  ok(await api('POST', '/vendor/inbox', { token: owner, body: { title: 'Please prioritise Table 15', body: 'VIP guests', to: { all: true } } }), 201);
  const before = ok(await api('GET', '/vendor/team/notifications/unread-count', { token: staff.bruno.token })).unread_count;
  assert.ok(before >= 1);
  const messages = ok(await api('GET', '/vendor/team/notifications?filter=messages', { token: staff.bruno.token }));
  assert.ok(messages.items.every((n) => n.kind === 'message'));
  const note = messages.items.find((n) => n.title === 'Please prioritise Table 15');
  ok(await api('POST', `/vendor/team/notifications/${note.id}/read`, { token: staff.bruno.token }));
  assert.equal(ok(await api('GET', '/vendor/team/notifications/unread-count', { token: staff.bruno.token })).unread_count, before - 1);
  ok(await api('POST', '/vendor/team/notifications/read-all', { token: staff.bruno.token }));
  assert.equal(ok(await api('GET', '/vendor/team/notifications/unread-count', { token: staff.bruno.token })).unread_count, 0);
  const all = ok(await api('GET', '/vendor/team/notifications?filter=all', { token: owner }));
  assert.ok(!all.items.some((n) => n.title.startsWith('New order')), 'new orders are queue tickets, not notifications');
});

test('the live channel tells open screens when a ticket changes', async () => {
  const controller = new AbortController();
  const res = await fetch(`${baseUrl()}/vendor/events`, { headers: { Authorization: `Bearer ${staff.aline.token}` }, signal: controller.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const until = async (pattern) => {
    const deadline = Date.now() + 5000;
    while (!pattern.test(text) && Date.now() < deadline) {
      const chunk = await Promise.race([reader.read(), new Promise((r) => setTimeout(() => r({ value: null }), 500))]);
      if (chunk.value) text += decoder.decode(chunk.value);
    }
    return pattern.test(text);
  };
  assert.ok(await until(/event: hello/));
  const order = await placeOrder(table.token, [{ menu_item_id: dish.cappuccino, quantity: 1 }]);
  assert.ok(await until(new RegExp(`event: ticket[^\\n]*\\ndata: [^\\n]*${order.id}`)), text);
  controller.abort();
});
