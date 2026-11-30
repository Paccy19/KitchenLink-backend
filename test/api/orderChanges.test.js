// Changing an order after it was placed, end to end with real roles:
// a walk-in table with no phone (the server orders for them), a guest who
// changes their QR order before and after the kitchen starts, a dish that's
// already made, and an app customer who is refunded the difference.
process.env.AGENT_API_KEY ||= 'test-agent-key-that-is-long-enough-to-be-secure';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { start, stop, api, createKitchen, createCustomer, NEARBY_ADDRESS, MOBILE_MONEY } = require('../helpers/testServer');
const { signToken } = require('../../src/utils/jwt');
const { Order, Refund } = require('../../src/models');
const platformLedgerService = require('../../src/services/platformLedgerService');

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const code = (res) => res.body?.error?.code;
const unreconciled = async () => (await platformLedgerService.snapshot()).unreconciled_rwf;

let K;
let owner;
const dish = {};
const staff = {};
let table;
let table2;

before(async () => {
  await start();
  K = await createKitchen({ name: 'Change Kitchen' });
  owner = signToken({ sub: String(K.vendor._id), role: 'vendor' });
  for (const [key, name, price] of [['pilau', 'Pilau', 4000], ['cake', 'Cake', 2500], ['tea', 'Tea', 1000]]) {
    dish[key] = ok(await api('POST', '/vendor/menu', { token: owner, body: { name, price_rwf: price } }), 201).id;
  }
  ok(await api('POST', '/vendor/departments/setup', {
    token: owner,
    body: { departments: ['restaurant', 'bakery'], dishes: [{ menu_item_id: dish.pilau, category: 'restaurant' }, { menu_item_id: dish.tea, category: 'restaurant' }, { menu_item_id: dish.cake, category: 'bakery' }] },
  }));
  const { roles } = ok(await api('GET', '/vendor/roles', { token: owner }));
  const role = (key) => roles.find((r) => r.template_key === key).id;
  let phone = 788610000;
  for (const [name, key] of [['chef', 'chef'], ['baker', 'baker'], ['amina', 'server'], ['bosco', 'server'], ['cashier', 'cashier'], ['host', 'host'], ['supervisor', 'service_supervisor']]) {
    phone += 1;
    const person = ok(await api('POST', '/vendor/staff', { token: owner, body: { name, phone: `0${phone}`, role_ids: [role(key)] } }), 201);
    staff[name] = { id: person.id, token: signToken({ sub: String(K.vendor._id), role: 'vendor', staff_id: person.id }) };
  }
  table = ok(await api('POST', '/vendor/tables', { token: owner, body: { label: 'Table 3' } }), 201);
  table2 = ok(await api('POST', '/vendor/tables', { token: owner, body: { label: 'Table 4' } }), 201);
});
after(stop);

const queue = async (who) => ok(await api('GET', '/vendor/kitchen/queue', { token: staff[who].token })).tickets;
const ticketFor = async (who, orderId) => (await queue(who)).find((t) => t.order.id === orderId);
const inbox = async (who) => ok(await api('GET', '/vendor/inbox', { token: staff[who].token })).items.map((n) => n.title);
const move = (who, orderId, ticketId, status) => api('PATCH', `/vendor/kitchen/orders/${orderId}/tickets/${ticketId}`, { token: staff[who].token, body: { status } });

test('a walk-in with no phone: the host seats them, their server orders, each department gets its part', async () => {
  const session = ok(await api('POST', '/vendor/table-sessions', { token: staff.host.token, body: { table_id: table.id, guest_count: 2, customer_name: 'Mukamana', server_id: staff.amina.id } }), 201);
  // Kitchen staff can't take orders.
  assert.equal((await api('POST', `/vendor/table-sessions/${session.id}/orders`, { token: staff.chef.token, body: { items: [{ menu_item_id: dish.tea, quantity: 1 }] } })).status, 403);
  const taken = ok(await api('POST', `/vendor/table-sessions/${session.id}/orders`, { token: staff.amina.token, body: { items: [{ menu_item_id: dish.pilau, quantity: 2 }, { menu_item_id: dish.cake, quantity: 1 }] } }), 201);
  const orderId = taken.order.id;
  assert.equal(taken.order.total_rwf, 8000 + 2500);

  const chefTicket = await ticketFor('chef', orderId);
  const bakerTicket = await ticketFor('baker', orderId);
  assert.deepEqual(chefTicket.items.map((i) => i.name), ['Pilau']);
  assert.deepEqual(bakerTicket.items.map((i) => i.name), ['Cake']);

  // The server lowers the pilau before the kitchen starts: the bill follows, nobody needs to be stopped.
  const pilau = chefTicket.items[0];
  ok(await api('PATCH', `/vendor/orders/${orderId}/items/${pilau.id}`, { token: staff.amina.token, body: { quantity: 1 } }));
  assert.equal((await Order.findById(orderId).lean()).total_rwf, 4000 + 2500);
  // A server can't take a dish off (their role has no "remove items").
  assert.equal((await api('DELETE', `/vendor/orders/${orderId}/items/${bakerTicket.items[0].id}`, { token: staff.amina.token })).status, 403);

  // The baker starts the cake; the supervisor takes it off: the bakery is told to stop.
  ok(await move('baker', orderId, bakerTicket.id, 'accepted'));
  ok(await api('DELETE', `/vendor/orders/${orderId}/items/${bakerTicket.items[0].id}`, { token: staff.supervisor.token }));
  assert.ok((await inbox('baker')).some((t) => t.startsWith('Stop: Table 3')), 'the baker hears to stop');
  assert.ok(!(await inbox('chef')).some((t) => t.startsWith('Stop: Table 3')), "the chef doesn't hear about the bakery's cake");
  const order = await Order.findById(orderId).lean();
  assert.equal(order.total_rwf, 4000);
  assert.equal(order.tickets.find((t) => String(t._id) === bakerTicket.id).status, 'cancelled');

  // Once the pilau is made it can't come off; a discount is the way.
  ok(await move('chef', orderId, chefTicket.id, 'accepted'));
  ok(await move('chef', orderId, chefTicket.id, 'ready'));
  ok(await api('POST', `/vendor/orders/${orderId}/items`, { token: staff.amina.token, body: { menu_item_id: dish.tea, quantity: 1 } }), 201);
  const tea = (await Order.findById(orderId).lean()).items.find((i) => i.name === 'Tea');
  assert.equal(code(await api('DELETE', `/vendor/orders/${orderId}/items/${pilau.id}`, { token: staff.supervisor.token })), 'ITEM_PREPARED');
  // The new tea goes to the kitchen as a new ticket and the order is being prepared again.
  const again = await Order.findById(orderId).lean();
  assert.equal(again.status, 'preparing');
  assert.equal(again.tickets.find((t) => String(t._id) === String(tea.ticket_id)).status, 'pending');
  assert.equal(again.total_rwf, 4000 + 1000);
  // The cashier sees the same bill.
  const { invoices } = ok(await api('GET', `/vendor/invoices?status=open&table_id=${table.id}`, { token: staff.cashier.token }));
  assert.equal(invoices.length, 1);
  assert.equal(invoices[0].total_rwf, 5000);
});

test('a QR guest changes their order: now before the kitchen starts, by asking after', async () => {
  const placed = ok(await api('POST', `/tables/${table2.token}/orders`, { body: { guest_name: 'Eric', items: [{ menu_item_id: dish.cake, quantity: 2 }, { menu_item_id: dish.tea, quantity: 1 }] } }), 201);
  const orderId = placed.order.id;
  const guest = { 'x-guest-key': placed.guest_key };
  const change = (body, headers = guest) => api('POST', `/tables/${table2.token}/orders/${orderId}/changes`, { headers, body });
  const item = (order, name) => order.items.find((i) => i.name === name);
  let order = placed.order;
  assert.equal(item(order, 'Tea').change.mode, 'now');

  // Someone without the key can't touch it; more of a dish is a new order.
  assert.equal((await change({ item_id: item(order, 'Tea').id, quantity: 0 }, { 'x-guest-key': 'wrong' })).status, 404);
  assert.equal(code(await change({ item_id: item(order, 'Tea').id, quantity: 3 })), 'ORDER_ADD_SEPARATELY');

  // Not started: the tea comes off at once and the bill goes down. The kitchen hears, the bakery doesn't.
  let res = ok(await change({ item_id: item(order, 'Tea').id, quantity: 0 }));
  assert.equal(res.change_result.result, 'changed');
  assert.equal(res.order.bill.total_rwf, 5000);
  assert.ok((await inbox('chef')).some((t) => t === 'Table 4: 1× Tea removed'));

  assert.ok(!(await inbox('baker')).some((t) => t === 'Table 4: 1× Tea removed'));
  // The baker has started: the guest asks, and the bakery has to answer before the cake is ready.
  const bakerTicket = await ticketFor('baker', orderId);
  ok(await move('baker', orderId, bakerTicket.id, 'preparing'));
  order = ok(await api('GET', `/tables/${table2.token}/orders/${orderId}`, { headers: guest })).order;
  assert.equal(item(order, 'Cake').change.mode, 'ask');
  res = ok(await change({ item_id: item(order, 'Cake').id, quantity: 1 }));
  assert.equal(res.change_result.result, 'asked');
  assert.equal(res.order.bill.total_rwf, 5000, 'nothing changes until the bakery answers');
  assert.equal(res.order.changes[0].status, 'pending');
  assert.equal(code(await change({ item_id: item(order, 'Cake').id, quantity: 0 })), 'CHANGE_PENDING');
  assert.ok((await inbox('baker')).some((t) => t === 'Table 4 asks: Cake 2 → 1'));
  assert.ok(!(await inbox('chef')).some((t) => t === 'Table 4 asks: Cake 2 → 1'), 'only the bakery is asked');

  const ticket = await ticketFor('baker', orderId);
  assert.equal(ticket.change_requests.length, 1);
  // The app's order screen shows it too: to the baker (who can answer), not the chef.
  const bakerView = ok(await api('GET', `/vendor/orders/${orderId}`, { token: staff.baker.token }));
  assert.equal(bakerView.change_requests.length, 1);
  assert.equal(bakerView.change_requests[0].can_answer, true);
  assert.equal(bakerView.change_requests[0].summary, 'Cake: 2 → 1');
  assert.equal(ok(await api('GET', `/vendor/orders/${orderId}`, { token: staff.chef.token })).change_requests.length, 0);
  assert.equal(ok(await api('GET', `/vendor/orders/${orderId}`, { token: owner })).change_requests[0].can_answer, true);
  assert.equal(code(await move('baker', orderId, ticket.id, 'ready')), 'CHANGE_REQUEST_OPEN');
  const answer = (who, body) => api('POST', `/vendor/orders/${orderId}/changes/${ticket.change_requests[0].id}/answer`, { token: staff[who].token, body });
  assert.equal((await answer('chef', { accept: true })).status, 403, "the chef can't answer for the bakery");
  const answered = ok(await answer('baker', { accept: true }));
  assert.equal(answered.change.status, 'approved');
  assert.equal(answered.total_rwf, undefined, "the baker isn't shown the order's prices");
  assert.equal(code(await answer('baker', { accept: false })), 'CHANGE_ANSWERED');
  order = ok(await api('GET', `/tables/${table2.token}/orders/${orderId}`, { headers: guest })).order;
  assert.equal(item(order, 'Cake').quantity, 1);
  assert.equal(order.bill.total_rwf, 2500);

  // Asking again; this time it's too late. The cake stays and the guest is told.
  ok(await change({ item_id: item(order, 'Cake').id, quantity: 0 }));
  const second = (await ticketFor('baker', orderId)).change_requests[0];
  ok(await api('POST', `/vendor/orders/${orderId}/changes/${second.id}/answer`, { token: staff.baker.token, body: { accept: false, note: 'Already iced' } }));
  order = ok(await api('GET', `/tables/${table2.token}/orders/${orderId}`, { headers: guest })).order;
  const declined = order.changes.find((c) => c.id === second.id);
  assert.equal(declined.status, 'declined');
  assert.equal(declined.answer_note, 'Already iced');
  assert.equal(item(order, 'Cake').quantity, 1);

  // Ready: no more changes from the guest.
  ok(await move('baker', orderId, ticket.id, 'ready'));
  order = ok(await api('GET', `/tables/${table2.token}/orders/${orderId}`, { headers: guest })).order;
  assert.equal(item(order, 'Cake').change.mode, null);
  assert.equal(code(await change({ item_id: item(order, 'Cake').id, quantity: 0 })), 'ITEM_ALREADY_MADE');

  // A bill already paid at the table can't shrink here (the cashier refunds instead).
  const second2 = ok(await api('POST', `/tables/${table2.token}/orders`, { headers: guest, body: { items: [{ menu_item_id: dish.tea, quantity: 2 }] } }), 201);
  await Order.updateOne({ _id: second2.order.id }, { $set: { payment_status: 'paid' } });
  const paidTea = second2.order.items[0];
  assert.equal(code(await api('POST', `/tables/${table2.token}/orders/${second2.order.id}/changes`, { headers: { 'x-guest-key': second2.guest_key }, body: { item_id: paidTea.id, quantity: 1 } })), 'ORDER_ALREADY_PAID');
});

test('marking the whole order ready (as the app does) closes an unanswered change as too late', async () => {
  const placed = ok(await api('POST', `/tables/${table2.token}/orders`, { body: { items: [{ menu_item_id: dish.pilau, quantity: 2 }] } }), 201);
  const orderId = placed.order.id;
  const guest = { 'x-guest-key': placed.guest_key };
  ok(await api('PATCH', `/vendor/orders/${orderId}/status`, { token: owner, body: { status: 'accepted' } }));
  ok(await api('POST', `/tables/${table2.token}/orders/${orderId}/changes`, { headers: guest, body: { item_id: placed.order.items[0].id, quantity: 1 } }));
  ok(await api('PATCH', `/vendor/orders/${orderId}/status`, { token: owner, body: { status: 'preparing' } }));
  ok(await api('PATCH', `/vendor/orders/${orderId}/status`, { token: owner, body: { status: 'ready' } }));
  const order = ok(await api('GET', `/tables/${table2.token}/orders/${orderId}`, { headers: guest })).order;
  assert.equal(order.changes[0].status, 'declined');
  assert.equal(order.changes[0].answer_note, 'It was already made.');
  assert.equal(order.items[0].quantity, 2);
});

test("a guest taking off their order's only dish cancels it", async () => {
  const placed = ok(await api('POST', `/tables/${table2.token}/orders`, { body: { items: [{ menu_item_id: dish.tea, quantity: 1 }] } }), 201);
  const res = ok(await api('POST', `/tables/${table2.token}/orders/${placed.order.id}/changes`, { headers: { 'x-guest-key': placed.guest_key }, body: { item_id: placed.order.items[0].id, quantity: 0 } }));
  assert.equal(res.change_result.result, 'cancelled');
  assert.equal(res.order.status, 'cancelled');
});

test('an app customer takes a dish off a paid order and gets its price back; the books balance', async () => {
  const before = await unreconciled();
  const customer = await createCustomer();
  ok(await api('POST', '/cart', { token: customer.token, body: { menu_item_id: dish.pilau, quantity: 1 } }));
  ok(await api('POST', '/cart', { token: customer.token, body: { menu_item_id: dish.cake, quantity: 2 } }));
  const paid = ok(await api('POST', '/orders/checkout', { token: customer.token, body: { delivery_location: NEARBY_ADDRESS, ...MOBILE_MONEY } }));
  assert.equal(paid.payment_status, 'paid');
  const total = paid.total_rwf;
  const cake = paid.items.find((i) => i.name === 'Cake');
  const pilau = paid.items.find((i) => i.name === 'Pilau');
  assert.equal(cake.change.mode, 'now');

  // Someone else can't change it; more cake is another order.
  const stranger = await createCustomer();
  assert.equal((await api('POST', `/orders/${paid.id}/changes`, { token: stranger.token, body: { item_id: cake.id, quantity: 1 } })).status, 404);
  assert.equal(code(await api('POST', `/orders/${paid.id}/changes`, { token: customer.token, body: { item_id: cake.id, quantity: 3 } })), 'ORDER_ADD_SEPARATELY');

  const detail = ok(await api('POST', `/orders/${paid.id}/changes`, { token: customer.token, body: { item_id: cake.id, quantity: 1 } }));
  assert.equal(detail.change_result.refund_rwf, 2500);
  assert.equal(detail.total_rwf, total - 2500);
  assert.equal((await Refund.findOne({ order_id: paid.id, kind: 'order_change' }).lean()).amount_rwf, 2500);
  assert.equal(await unreconciled(), before, 'no money appears or disappears');

  // The pilau has started: asking, then the kitchen stops it; the refund grows.
  const chefTicket = await ticketFor('chef', paid.id);
  ok(await move('chef', paid.id, chefTicket.id, 'accepted'));
  ok(await api('POST', `/orders/${paid.id}/changes`, { token: customer.token, body: { item_id: pilau.id, quantity: 0 } }));
  const request = (await ticketFor('chef', paid.id)).change_requests[0];
  ok(await api('POST', `/vendor/orders/${paid.id}/changes/${request.id}/answer`, { token: staff.chef.token, body: { accept: true } }));
  assert.equal((await Refund.findOne({ order_id: paid.id, kind: 'order_change' }).lean()).amount_rwf, 2500 + 4000);
  const after = await Order.findById(paid.id).lean();
  assert.equal(after.total_rwf, total - 6500);
  assert.equal(after.amount_paid_rwf, total);
  assert.equal(await unreconciled(), before);

  // The last dish can't be removed: cancelling does that, and refunds only what's left.
  assert.equal(code(await api('POST', `/orders/${paid.id}/changes`, { token: customer.token, body: { item_id: cake.id, quantity: 0 } })), 'LAST_ITEM');
  ok(await api('POST', `/orders/${paid.id}/cancel`, { token: customer.token, body: { reason: 'Changed my mind' } }));
  assert.equal((await Refund.findOne({ order_id: paid.id, kind: 'order_cancelled' }).lean()).amount_rwf, total - 6500);
  assert.equal(await unreconciled(), before);
});
