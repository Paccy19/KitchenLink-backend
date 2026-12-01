// Waiter-assisted ordering: a server enters an order for one guest at their
// seat, for guests with no phone. Table 7 has four guests ordering two ways
// (seats 1 and 3 through servers, seats 2 and 4 with their own QR codes); each
// keeps an independent seat session, orders and bill, and every order goes
// through the normal department tickets, serving and payment.
process.env.AGENT_API_KEY ||= 'test-agent-key-that-is-long-enough-to-be-secure';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { start, stop, api, createKitchen, createCustomer } = require('../helpers/testServer');
const { signToken } = require('../../src/utils/jwt');
const { Order, TableSession, Invoice, MenuItem, MenuItemOption } = require('../../src/models');

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const code = (res) => res.body?.error?.code;
let keyCounter = 0;
const entryKey = () => `waiter-entry-test-${process.pid}-${(keyCounter += 1)}-abcdef`;

let K;
let owner;
const dish = {};
const staff = {};
let table7;
let spare;
let extra;
let option;
const qr = {};
const placed = {};

const seatsOf = async (who, table) => ok(await api('GET', `/vendor/waiter/tables/${table.id}/seats`, { token: staff[who].token })).seats;
const seatOf = async (who, table, n) => (await seatsOf(who, table)).find((s) => s.seat_number === n);
const takeOrder = (who, table, seat, body) => api('POST', `/vendor/waiter/tables/${table.id}/seats/${seat}/orders`, {
  token: staff[who].token,
  body: { idempotency_key: entryKey(), ...body },
});
const line = (key, quantity = 1, extraFields = {}) => ({ menu_item_id: dish[key], quantity, ...extraFields });

before(async () => {
  await start();
  K = await createKitchen({ name: 'Mixed Ordering Kitchen' });
  owner = signToken({ sub: String(K.vendor._id), role: 'vendor' });
  for (const [key, name, price] of [['burger', 'Chicken Burger', 8000], ['chips', 'Chips', 2500], ['coffee', 'Coffee', 1500], ['juice', 'Orange Juice', 3500], ['cake', 'Chocolate Cake', 4000]]) {
    dish[key] = ok(await api('POST', '/vendor/menu', { token: owner, body: { name, price_rwf: price } }), 201).id;
  }
  ok(await api('POST', '/vendor/departments/setup', {
    token: owner,
    body: {
      departments: ['restaurant', 'coffee', 'juice_bar', 'desserts'],
      dishes: [
        { menu_item_id: dish.burger, category: 'restaurant' },
        { menu_item_id: dish.chips, category: 'restaurant' },
        { menu_item_id: dish.coffee, category: 'coffee' },
        { menu_item_id: dish.juice, category: 'juice_bar' },
        { menu_item_id: dish.cake, category: 'desserts' },
      ],
    },
  }));
  option = await MenuItemOption.create({ menu_item_id: dish.burger, vendor_id: K.vendor._id, group_name: 'Extras', name: 'Extra cheese', additional_price_rwf: 500 });

  const { roles } = ok(await api('GET', '/vendor/roles', { token: owner }));
  const role = (key) => roles.find((r) => r.template_key === key).id;
  let phone = 788660000;
  for (const [name, key] of [['amina', 'server'], ['bosco', 'server'], ['supervisor', 'service_supervisor'], ['chef', 'chef'], ['cashier', 'cashier']]) {
    phone += 1;
    const person = ok(await api('POST', '/vendor/staff', { token: owner, body: { name, phone: `0${phone}`, role_ids: [role(key)] } }), 201);
    staff[name] = { id: person.id, token: signToken({ sub: String(K.vendor._id), role: 'vendor', staff_id: person.id }) };
  }
  table7 = ok(await api('POST', '/vendor/tables', { token: owner, body: { label: 'Table 7', capacity: 4 } }), 201);
  spare = ok(await api('POST', '/vendor/tables', { token: owner, body: { label: 'Table 8', capacity: 2 } }), 201);
  extra = ok(await api('POST', '/vendor/tables', { token: owner, body: { label: 'Table 9', capacity: 2 } }), 201);
});

after(stop);

test('the waiter sees the floor, the seats of Table 7 (all available) and the same menu the guests see', async () => {
  const { tables } = ok(await api('GET', '/vendor/waiter/tables', { token: staff.amina.token }));
  const seven = tables.find((t) => t.id === table7.id);
  assert.equal(seven.seats, 4);
  assert.equal(seven.seats_taken, 0);
  assert.equal(seven.can_order, true);

  const seats = await seatsOf('amina', table7);
  assert.deepEqual(seats.map((s) => [s.seat_number, s.status]), [[1, 'available'], [2, 'available'], [3, 'available'], [4, 'available']]);

  const menu = ok(await api('GET', `/vendor/waiter/tables/${table7.id}/menu`, { token: staff.amina.token }));
  const names = menu.menu.flatMap((group) => group.items.map((item) => item.name));
  for (const name of ['Chicken Burger', 'Coffee', 'Orange Juice', 'Chocolate Cake']) assert.ok(names.includes(name), name);
  const guestMenu = ok(await api('GET', `/tables/${table7.token}`));
  assert.deepEqual(names.sort(), guestMenu.kitchen.menu.flatMap((group) => group.items.map((item) => item.name)).sort());
});

test('acceptance: Table 7 — seats 1 and 3 by servers, seats 2 and 4 by QR — four independent sessions, orders and bills', async () => {
  // Seat 1: no phone. Amina takes the order (quantities, an add-on, notes).
  const seat1 = ok(await takeOrder('amina', table7, 1, {
    customer_session_id: null,
    guest_name: 'Customer A',
    expected_subtotal_rwf: 2 * 8500 + 1500 + 3500 + 4000,
    note: 'Allergic to nuts',
    items: [
      line('burger', 2, { option_ids: [String(option._id)], note: 'Well done' }),
      line('coffee'),
      line('juice'),
      line('cake'),
    ],
  }), 201);
  placed.a = seat1.order;
  assert.equal(seat1.already_submitted, false);
  assert.equal(seat1.order.seat_number, 1);
  assert.equal(seat1.order.source, 'waiter');
  assert.equal(seat1.order.placed_by, 'amina');
  assert.equal(seat1.order.total_rwf, 26000);
  assert.equal(seat1.seat.status, 'order_placed');
  assert.equal(seat1.seat.assignment_method, 'waiter');

  // Seat 2: Customer B scans their own seat QR and orders.
  qr.b = ok(await api('POST', `/tables/${table7.seats[1].token}/session`, { body: { guest_name: 'Customer B' } }), 201);
  placed.b = ok(await api('POST', `/tables/${table7.seats[1].token}/orders`, {
    headers: { 'x-dining-session-key': qr.b.session_key },
    body: { items: [line('coffee')] },
  }), 201).order;

  // Seat 3: no phone; another member of the floor team (a supervisor) takes it.
  const seat3 = ok(await takeOrder('supervisor', table7, 3, { customer_session_id: null, guest_name: 'Customer C', items: [line('chips'), line('juice', 2)] }), 201);
  placed.c = seat3.order;

  // Seat 4: Customer D orders with their own QR.
  qr.d = ok(await api('POST', `/tables/${table7.seats[3].token}/session`, { body: { guest_name: 'Customer D' } }), 201);
  placed.d = ok(await api('POST', `/tables/${table7.seats[3].token}/orders`, {
    headers: { 'x-dining-session-key': qr.d.session_key },
    body: { items: [line('cake')] },
  }), 201).order;

  // Four seat sessions in one table visit, never merged.
  const visit = await TableSession.findOne({ table_id: table7.id, status: 'active' }).lean();
  const live = visit.customer_sessions.filter((s) => s.status === 'active');
  assert.deepEqual(live.map((s) => s.seat_number).sort(), [1, 2, 3, 4]);
  assert.deepEqual(live.map((s) => s.assignment_method).sort(), ['qr', 'qr', 'waiter', 'waiter']);

  // Four orders, each on its own seat and session.
  const orders = await Order.find({ table_session_id: visit._id }).lean();
  assert.equal(orders.length, 4);
  assert.equal(new Set(orders.map((o) => String(o.customer_session_id))).size, 4);
  const bySeat = new Map(orders.map((o) => [o.table.seat_number, o]));
  assert.equal(bySeat.get(1).source, 'waiter');
  assert.equal(bySeat.get(1).placed_by.name, 'amina');
  assert.equal(bySeat.get(3).placed_by.name, 'supervisor');
  assert.equal(bySeat.get(2).source, 'table_qr');
  assert.equal(bySeat.get(2).placed_by, null);

  // Seat 1's order: one order, one ticket per department, notes and add-on kept.
  const a = bySeat.get(1);
  assert.deepEqual(a.tickets.map((t) => t.department_name).sort(), ['Coffee', 'Desserts', 'Juice bar', 'Kitchen'].sort());
  const burger = a.items.find((i) => i.name === 'Chicken Burger');
  assert.equal(burger.quantity, 2);
  assert.equal(burger.note, 'Well done');
  assert.deepEqual(burger.options.map((o) => o.name), ['Extra cheese']);
  assert.equal(a.delivery_location.note, 'Allergic to nuts');

  // Independent bills: each seat owes exactly its own orders.
  const balances = ok(await api('GET', `/vendor/tables/${table7.id}/seat-balances`, { token: staff.cashier.token })).seats;
  const owed = Object.fromEntries(balances.map((s) => [s.seat_number, s.balance_rwf]));
  assert.deepEqual(owed, { 1: 26000, 2: 1500, 3: 9500, 4: 4000 });
  // The cashier's invoice says which seat every line belongs to.
  const invoice = await Invoice.findById(a.invoice_id).lean();
  for (const invoiceLine of invoice.lines) {
    const owner = orders.find((o) => String(o._id) === String(invoiceLine.order_id));
    assert.equal(invoiceLine.seat_number, owner.table.seat_number);
  }

  const seats = await seatsOf('amina', table7);
  assert.deepEqual(seats.map((s) => s.status), ['order_placed', 'order_placed', 'order_placed', 'order_placed']);
  assert.equal(seats[1].assignment_method, 'qr');
  assert.equal(seats[1].guest_name, 'Customer B');
});

test('a guest who ordered by QR gets the waiter\'s items on their own session and bill; neighbours are untouched', async () => {
  const before2 = await seatOf('amina', table7, 2);
  const before1 = await seatOf('amina', table7, 1);
  const added = ok(await takeOrder('amina', table7, 2, { customer_session_id: before2.customer_session_id, items: [line('cake')] }), 201);
  const saved = await Order.findById(added.order.id).lean();
  assert.equal(String(saved.customer_session_id), qr.b.customer_session_id, 'the QR guest\'s own session, not a new one');

  // The guest sees it on their phone, in their own balance.
  const mine = ok(await api('GET', `/tables/${table7.seats[1].token}/payment-seats`, { headers: { 'x-dining-session-key': qr.b.session_key } }));
  const own = mine.seats.find((s) => s.customer_session_id === qr.b.customer_session_id);
  assert.equal(own.balance_rwf, 1500 + 4000);

  const after1 = await seatOf('amina', table7, 1);
  assert.equal(after1.balance_rwf, before1.balance_rwf, 'seat 1\'s bill did not change');
  const visit = await TableSession.findOne({ table_id: table7.id, status: 'active' }).lean();
  assert.equal(visit.customer_sessions.filter((s) => s.status === 'active' && s.seat_number === 2).length, 1);
});

test('another drink for seat 1 joins the same seat session, without a duplicate session', async () => {
  const seat1 = await seatOf('amina', table7, 1);
  const again = ok(await takeOrder('amina', table7, 1, { customer_session_id: seat1.customer_session_id, items: [line('juice')] }), 201);
  const saved = await Order.findById(again.order.id).lean();
  assert.equal(String(saved.customer_session_id), seat1.customer_session_id);
  const visit = await TableSession.findOne({ table_id: table7.id, status: 'active' }).lean();
  assert.equal(visit.customer_sessions.filter((s) => s.status === 'active' && s.seat_number === 1).length, 1);
  const after = await seatOf('amina', table7, 1);
  assert.equal(after.balance_rwf, seat1.balance_rwf + 3500);
  assert.equal(after.orders.length, 2);
});

test('the kitchen, the service board and the waiter all follow the waiter\'s order to the right seat', async () => {
  const queue = ok(await api('GET', '/vendor/kitchen/queue', { token: owner }));
  const ticket = queue.tickets.find((t) => t.order.id === placed.a.id);
  assert.equal(ticket.order.seat_number, 1);
  assert.equal(ticket.order.source, 'waiter');

  const order = await Order.findById(placed.a.id).lean();
  const firstTicket = order.tickets[0];
  ok(await api('PATCH', `/vendor/kitchen/orders/${placed.a.id}/tickets/${firstTicket._id}`, { token: owner, body: { status: 'preparing' } }));
  assert.equal((await seatOf('amina', table7, 1)).status, 'preparing');

  for (const t of order.tickets) ok(await api('PATCH', `/vendor/kitchen/orders/${placed.a.id}/tickets/${t._id}`, { token: owner, body: { status: 'ready' } }));
  assert.equal((await seatOf('amina', table7, 1)).status, 'ready');
  const board = ok(await api('GET', '/vendor/service/board', { token: staff.amina.token }));
  const card = board.orders.find((o) => o.id === placed.a.id);
  assert.equal(card.destination.seat_number, 1);
  assert.equal(card.placed_by, 'amina');

  ok(await api('POST', `/vendor/service/orders/${placed.a.id}/serve`, { token: staff.amina.token, body: {} }));
  const seat1 = await seatOf('amina', table7, 1);
  // The second order (a juice) is still with the juice bar.
  assert.notEqual(seat1.status, 'ready');
  // Seat 2 is unaffected by seat 1's service.
  assert.equal((await seatOf('amina', table7, 2)).status, 'order_placed');
});

test('a guest without a phone pays their own bill at the cashier; the others still owe theirs', async () => {
  const before = ok(await api('GET', `/vendor/tables/${table7.id}/seat-balances`, { token: staff.cashier.token })).seats;
  const seat3 = before.find((s) => s.seat_number === 3);
  const payment = ok(await api('POST', `/vendor/tables/${table7.id}/seat-payments`, {
    token: staff.cashier.token,
    body: {
      idempotency_key: `cash-seat-three-${process.pid}-0001`,
      method: 'cash',
      seats: [{ customer_session_id: seat3.customer_session_id, amount_rwf: seat3.balance_rwf, balance_version: seat3.balance_version }],
    },
  }));
  assert.equal(payment.status, 'successful');
  const after = ok(await api('GET', `/vendor/tables/${table7.id}/seat-balances`, { token: staff.cashier.token })).seats;
  const owed = Object.fromEntries(after.map((s) => [s.seat_number, s.balance_rwf]));
  assert.equal(owed[3], 0);
  for (const n of [1, 2, 4]) assert.equal(owed[n], before.find((s) => s.seat_number === n).balance_rwf, `seat ${n}`);
  assert.equal((await seatOf('amina', table7, 3)).payment_status, 'paid');
});

test('the order goes only to the guest the server saw: a seat that changed is refused, nothing is created', async () => {
  const count = await Order.countDocuments();
  // Seat 4 belongs to a QR guest; a server who thought it was free is stopped.
  const stale = await takeOrder('amina', table7, 4, { customer_session_id: null, items: [line('coffee')] });
  assert.equal(stale.status, 409);
  assert.equal(code(stale), 'SEAT_CHANGED');
  // An old session id (that guest left, someone else sits there now).
  const wrong = await takeOrder('amina', table7, 4, { customer_session_id: qr.b.customer_session_id, items: [line('coffee')] });
  assert.equal(code(wrong), 'SEAT_CHANGED');
  assert.equal(await Order.countDocuments(), count);

  // A seat whose session has ended (expired) can't receive orders through the old session.
  const s = ok(await takeOrder('supervisor', extra, 1, { customer_session_id: null, items: [line('chips')] }), 201);
  await TableSession.updateOne(
    { table_id: extra.id, status: 'active', 'customer_sessions._id': s.seat.customer_session_id },
    { $set: { 'customer_sessions.$.expires_at': new Date(Date.now() - 1000) } }
  );
  const closed = await takeOrder('supervisor', extra, 1, { customer_session_id: s.seat.customer_session_id, items: [line('chips')] });
  assert.equal(code(closed), 'SEAT_CHANGED');
  assert.equal(await Order.countDocuments({ 'table.table_id': extra.id }), 1);
});

test('duplicate submissions never create a second order (repeat, simultaneous, reused key)', async () => {
  const key = entryKey();
  const body = { idempotency_key: key, customer_session_id: null, items: [line('coffee')] };
  const first = ok(await api('POST', `/vendor/waiter/tables/${spare.id}/seats/1/orders`, { token: staff.amina.token, body }), 201);
  const repeat = ok(await api('POST', `/vendor/waiter/tables/${spare.id}/seats/1/orders`, { token: staff.amina.token, body }), 201);
  assert.equal(repeat.already_submitted, true);
  assert.equal(repeat.order.id, first.order.id);
  assert.equal(await Order.countDocuments({ 'table.table_id': spare.id }), 1);

  // Five taps at once with one key: one order.
  const burst = { idempotency_key: entryKey(), customer_session_id: first.seat.customer_session_id, items: [line('juice')] };
  const results = await Promise.all(Array.from({ length: 5 }, () => api('POST', `/vendor/waiter/tables/${spare.id}/seats/1/orders`, { token: staff.amina.token, body: burst })));
  assert.ok(results.every((r) => r.status === 201), JSON.stringify(results.map((r) => [r.status, r.body?.error?.code])));
  assert.equal(new Set(results.map((r) => r.body.order.id)).size, 1);
  assert.equal(await Order.countDocuments({ 'table.table_id': spare.id }), 2);

  // A key used for one seat can't place an order on another.
  const reused = await api('POST', `/vendor/waiter/tables/${spare.id}/seats/2/orders`, { token: staff.amina.token, body: { ...body, customer_session_id: null } });
  assert.equal(code(reused), 'IDEMPOTENCY_KEY_REUSED');
  // No key at all.
  assert.equal((await api('POST', `/vendor/waiter/tables/${spare.id}/seats/2/orders`, { token: staff.amina.token, body: { items: [line('coffee')] } })).status, 400);
});

test('bad tables, seats, dishes and prices are refused before any seat session is opened', async () => {
  const missingTable = await api('POST', '/vendor/waiter/tables/6650f0a1b2c3d4e5f6a7b8c9/seats/1/orders', { token: staff.supervisor.token, body: { idempotency_key: entryKey(), items: [line('coffee')] } });
  assert.equal(missingTable.status, 404);
  assert.equal(code(missingTable), 'TABLE_NOT_FOUND');
  assert.equal(code(await takeOrder('supervisor', spare, 9, { items: [line('coffee')] })), 'SEAT_NOT_FOUND');

  await MenuItem.updateOne({ _id: dish.cake }, { $set: { is_available: false } });
  try {
    const off = await takeOrder('supervisor', spare, 2, { customer_session_id: null, items: [line('cake')] });
    assert.equal(off.status, 409);
    assert.equal(code(off), 'CART_ITEM_UNAVAILABLE');
  } finally {
    await MenuItem.updateOne({ _id: dish.cake }, { $set: { is_available: true } });
  }
  const priced = await takeOrder('supervisor', spare, 2, { customer_session_id: null, expected_subtotal_rwf: 100, items: [line('coffee')] });
  assert.equal(code(priced), 'PRICES_CHANGED');
  assert.equal(priced.body.error.details.subtotal_rwf, 1500);
  assert.equal((await api('POST', `/vendor/waiter/tables/${spare.id}/seats/2/orders`, { token: staff.supervisor.token, body: { idempotency_key: entryKey(), items: [] } })).status, 400);
  // Seat 2 is still free: failed orders left nothing behind.
  assert.equal((await seatOf('supervisor', spare, 2)).status, 'available');
});

test('only authorised staff of this kitchen, at their own tables, can take orders', async () => {
  assert.equal((await takeOrder('chef', spare, 2, { items: [line('coffee')] })).status, 403);
  assert.equal((await takeOrder('cashier', spare, 2, { items: [line('coffee')] })).status, 403);
  assert.equal((await api('GET', '/vendor/waiter/tables', { token: staff.chef.token })).status, 403);
  const customer = await createCustomer('Not Staff');
  const asCustomer = await api('POST', `/vendor/waiter/tables/${spare.id}/seats/2/orders`, { token: customer.token, body: { idempotency_key: entryKey(), items: [line('coffee')] } });
  assert.ok([401, 403].includes(asCustomer.status));
  // Table 7 is Amina's: Bosco (also a server) can see it but not order there.
  const bosco = await takeOrder('bosco', table7, 4, { customer_session_id: qr.d.customer_session_id, items: [line('coffee')] });
  assert.equal(code(bosco), 'NOT_YOUR_TABLE');
  const floor = ok(await api('GET', '/vendor/waiter/tables', { token: staff.bosco.token })).tables;
  assert.equal(floor.find((t) => t.id === table7.id).can_order, false);
  // Another kitchen can't reach this kitchen's tables.
  const other = await createKitchen({ name: 'Other Kitchen' });
  const otherOwner = signToken({ sub: String(other.vendor._id), role: 'vendor' });
  assert.equal(code(await api('POST', `/vendor/waiter/tables/${table7.id}/seats/1/orders`, { token: otherOwner, body: { idempotency_key: entryKey(), items: [line('coffee')] } })), 'TABLE_NOT_FOUND');
  assert.equal(code(await api('GET', `/vendor/waiter/tables/${table7.id}/seats`, { token: otherOwner })), 'TABLE_NOT_FOUND');
});

test('existing table-level orders by servers are now recorded as waiter orders too', async () => {
  const hosted = ok(await api('POST', '/vendor/tables', { token: owner, body: { label: 'Table 10' } }), 201);
  const visit = ok(await api('POST', '/vendor/table-sessions', { token: owner, body: { table_id: hosted.id, guest_count: 2 } }), 201);
  const res = ok(await api('POST', `/vendor/table-sessions/${visit.id}/orders`, { token: staff.supervisor.token, body: { items: [line('coffee')] } }), 201);
  const saved = await Order.findById(res.order.id).lean();
  assert.equal(saved.source, 'waiter');
  assert.equal(saved.placed_by.name, 'supervisor');
});
