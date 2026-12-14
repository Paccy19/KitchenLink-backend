// The three ways into a dine-in seat: scanning its QR code (unchanged),
// typing the table and seat numbers, and asking a waiter to assign one. All
// three must produce the same kind of independent, atomically claimed seat
// session, and none may take over a seat another guest holds.
process.env.AGENT_API_KEY ||= 'test-agent-key-that-is-long-enough-to-be-secure';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { start, stop, api, createKitchen, createCustomer } = require('../helpers/testServer');
const { signToken } = require('../../src/utils/jwt');
const { Order, TableSession, ServiceRequest, Vendor } = require('../../src/models');

const ok = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.body));
  return response.body;
};
const code = (response) => response.body?.error?.code;

let K;
let owner;
const staff = {};
const tables = {};
let vendorPath;

before(async () => {
  await start();
  K = await createKitchen({ name: 'Seat Entry Kitchen', dishes: [{ name: 'Brochette', price_rwf: 3000 }, { name: 'Juice', price_rwf: 1500 }] });
  owner = signToken({ sub: String(K.vendor._id), role: 'vendor' });
  vendorPath = `/dine-in/kitchens/${K.vendor._id}`;
  const { roles } = ok(await api('GET', '/vendor/roles', { token: owner }));
  const role = (key) => roles.find((r) => r.template_key === key).id;
  let phone = 788640000;
  for (const [name, key] of [['amina', 'server'], ['bosco', 'server'], ['host', 'host'], ['chef', 'chef']]) {
    phone += 1;
    const person = ok(await api('POST', '/vendor/staff', { token: owner, body: { name, phone: `0${phone}`, role_ids: [role(key)] } }), 201);
    staff[name] = { id: person.id, token: signToken({ sub: String(K.vendor._id), role: 'vendor', staff_id: person.id }) };
  }
  for (const [key, label, capacity] of [['t7', 'Table 7', 4], ['t8', '8', 2], ['t9', 'Table 9', 2], ['off', 'Table 10', 2], ['qr', 'Table 11', 2], ['race', 'Table 12', 2], ['waiter', 'Table 13', 3], ['amina', 'Table 14', 2]]) {
    tables[key] = ok(await api('POST', '/vendor/tables', { token: owner, body: { label, capacity } }), 201);
  }
  ok(await api('PATCH', `/vendor/tables/${tables.off.id}`, { token: owner, body: { is_active: false } }));
  // Table 14 is looked after by Amina.
  ok(await api('POST', '/vendor/table-sessions', { token: staff.host.token, body: { table_id: tables.amina.id, guest_count: 1, server_id: staff.amina.id } }), 201);
});

after(stop);

const claim = (body, headers = {}, token) => api('POST', `${vendorPath}/seat-sessions`, { body, headers, token });
const placeOrder = (seatToken, key, item = 0) => api('POST', `/tables/${seatToken}/orders`, {
  headers: { 'x-dining-session-key': key },
  body: { items: [{ menu_item_id: String(K.items[item]._id), quantity: 1 }] },
});

// ---------- QR regression ----------

test('QR: scanning a seat code still identifies the table and seat and opens a QR session', async () => {
  const seat = tables.qr.seats[0];
  const menu = ok(await api('GET', `/tables/${seat.token}`));
  assert.equal(menu.table.label, 'Table 11');
  assert.deepEqual(menu.table.seat, { number: 1 });
  const session = ok(await api('POST', `/tables/${seat.token}/session`, { body: { guest_name: 'Scanner' } }), 201);
  assert.equal(session.seat_number, 1);
  assert.ok(session.session_key);
  const saved = await TableSession.findById(session.table_session_id).lean();
  assert.equal(saved.customer_sessions.find((s) => String(s._id) === session.customer_session_id).assignment_method, 'qr');
  ok(await placeOrder(seat.token, session.session_key), 201);
});

// ---------- Manual entry ----------

test('manual: a valid table and seat open the same seat session the QR code would', async () => {
  const opened = ok(await claim({ table_number: '7', seat_number: 2, guest_name: 'Typed' }), 201);
  assert.equal(opened.seat_number, 2);
  assert.equal(opened.table.label, 'Table 7');
  assert.equal(opened.seat_token, tables.t7.seats[1].token, 'the seat\'s own QR token, so the QR menu takes over');
  assert.ok(opened.session_key);

  // From here the guest is on the QR path: recover, menu, order.
  const recovered = ok(await api('POST', `/tables/${opened.seat_token}/session`, { headers: { 'x-dining-session-key': opened.session_key }, body: {} }), 201);
  assert.equal(recovered.customer_session_id, opened.customer_session_id);
  const placed = ok(await placeOrder(opened.seat_token, opened.session_key), 201);
  const order = await Order.findById(placed.order.id).lean();
  assert.equal(order.table.seat_number, 2);
  assert.equal(String(order.customer_session_id), opened.customer_session_id);
  const saved = await TableSession.findById(opened.table_session_id).lean();
  assert.equal(saved.customer_sessions.find((s) => String(s._id) === opened.customer_session_id).assignment_method, 'manual');
});

test('manual: exact labels and numbered labels both resolve ("8", "Table 9", "T9", "table 9")', async () => {
  const eight = ok(await claim({ table_number: '8', seat_number: 1 }), 201);
  assert.equal(eight.table.label, '8');
  const nine = ok(await claim({ table_number: 'T9', seat_number: 1 }), 201);
  assert.equal(nine.table.label, 'Table 9');
  const nineAgain = ok(await claim({ table_number: 'table 9', seat_number: 2 }), 201);
  assert.equal(nineAgain.table_session_id, nine.table_session_id, 'two guests at one table share the visit');
  assert.notEqual(nineAgain.customer_session_id, nine.customer_session_id, 'but never a seat session');
});

test('manual: invalid table, invalid seat, inactive table and bad input are refused with plain messages', async () => {
  const noTable = await claim({ table_number: '99', seat_number: 1 });
  assert.equal(noTable.status, 404);
  assert.equal(code(noTable), 'TABLE_NOT_FOUND');
  assert.equal(noTable.body.error.message, 'The table number you entered does not exist. Please check the number and try again.');

  const noSeat = await claim({ table_number: '7', seat_number: 9 });
  assert.equal(noSeat.status, 404);
  assert.equal(code(noSeat), 'SEAT_NOT_FOUND');
  assert.equal(noSeat.body.error.message, 'This seat does not exist at the selected table. Please check your seat number.');

  const inactive = await claim({ table_number: '10', seat_number: 1 });
  assert.equal(inactive.status, 409);
  assert.equal(code(inactive), 'TABLE_INACTIVE');
  assert.equal(inactive.body.error.message, 'This table is currently unavailable for dine-in ordering.');

  assert.equal((await claim({ table_number: '', seat_number: 1 })).status, 400);
  assert.equal((await claim({ table_number: '7', seat_number: 0 })).status, 400);
  assert.equal((await claim({ table_number: '7', seat_number: 'two' })).status, 400);
});

test('manual: an unknown or inactive restaurant is refused', async () => {
  const expected = 'We could not identify the restaurant. Please scan the restaurant QR code or ask a waiter for assistance.';
  const bogus = await api('POST', '/dine-in/kitchens/not-an-id/seat-sessions', { body: { table_number: '7', seat_number: 1 } });
  assert.equal(bogus.status, 404);
  assert.equal(code(bogus), 'RESTAURANT_UNAVAILABLE');
  assert.equal(bogus.body.error.message, expected);

  const closed = await createKitchen({ name: 'Closed Kitchen', is_active: false });
  const closedRes = await api('POST', `/dine-in/kitchens/${closed.vendor._id}/seat-sessions`, { body: { table_number: '7', seat_number: 1 } });
  assert.equal(code(closedRes), 'RESTAURANT_UNAVAILABLE');

  // A different restaurant's tables are never reachable through this one.
  const other = await createKitchen({ name: 'Other Kitchen' });
  const otherOwner = signToken({ sub: String(other.vendor._id), role: 'vendor' });
  ok(await api('POST', '/vendor/tables', { token: otherOwner, body: { label: 'Table 77', capacity: 2 } }), 201);
  assert.equal(code(await claim({ table_number: '77', seat_number: 1 })), 'TABLE_NOT_FOUND');
});

test('manual: an occupied seat is refused without revealing or overwriting the other guest', async () => {
  const first = ok(await claim({ table_number: '7', seat_number: 3, guest_name: 'Private Person' }), 201);
  const placed = ok(await placeOrder(first.seat_token, first.session_key), 201);

  const intruder = await claim({ table_number: '7', seat_number: 3, guest_name: 'Intruder' });
  assert.equal(intruder.status, 409);
  assert.equal(code(intruder), 'SEAT_SESSION_OCCUPIED');
  assert.equal(intruder.body.error.message, 'This seat is already assigned to another customer. Please check your seat or ask a waiter for assistance.');
  const leaked = JSON.stringify(intruder.body);
  for (const secret of ['Private Person', first.customer_session_id, first.session_key, first.seat_token, placed.order.id]) {
    assert.ok(!leaked.includes(secret), `the refusal must not contain ${secret}`);
  }

  // The QR seat code gives an intruder nothing either.
  assert.equal(code(await api('POST', `/tables/${first.seat_token}/session`, { body: {} })), 'SEAT_SESSION_OCCUPIED');
  assert.equal(code(await placeOrder(first.seat_token, 'guessed-key')), 'DINING_SESSION_INVALID');
  assert.equal((await api('GET', `/tables/${first.seat_token}/payment-seats`, { headers: { 'x-dining-session-key': 'guessed-key' } })).status, 401);

  const saved = await TableSession.findById(first.table_session_id).lean();
  const seatThree = saved.customer_sessions.filter((s) => s.seat_number === 3 && s.status === 'active');
  assert.equal(seatThree.length, 1);
  assert.equal(String(seatThree[0]._id), first.customer_session_id);
  assert.equal(seatThree[0].guest_name, 'Private Person');
});

test('manual: repeating the same request never creates a second session', async () => {
  const first = ok(await claim({ table_number: '8', seat_number: 2 }), 201);
  const again = ok(await claim({ table_number: '8', seat_number: 2 }, { 'x-dining-session-key': first.session_key }), 201);
  assert.equal(again.customer_session_id, first.customer_session_id);
  assert.equal(again.session_key, first.session_key);

  // A signed-in customer is recognised by their account too.
  const customer = await createCustomer('Signed In Guest');
  const mine = ok(await claim({ table_number: '7', seat_number: 4 }, {}, customer.token), 201);
  const mineAgain = ok(await claim({ table_number: '7', seat_number: 4 }, {}, customer.token), 201);
  assert.equal(mineAgain.customer_session_id, mine.customer_session_id);

  const saved = await TableSession.findById(first.table_session_id).lean();
  assert.equal(saved.customer_sessions.filter((s) => s.seat_number === 2 && s.status === 'active').length, 1);
});

test('manual: simultaneous claims of one free seat give it to exactly one guest', async () => {
  const attempts = await Promise.all(Array.from({ length: 6 }, (_unused, i) => claim({ table_number: '12', seat_number: 1, guest_name: `Racer ${i}` })));
  const won = attempts.filter((r) => r.status === 201);
  const lost = attempts.filter((r) => r.status === 409);
  assert.equal(won.length, 1, JSON.stringify(attempts.map((r) => r.status)));
  // On failure, say what every loser got, so a rare race can be traced.
  const losers = JSON.stringify(attempts.filter((r) => r.status !== 201).map((r) => ({ status: r.status, code: code(r), message: r.body?.error?.message })));
  assert.equal(lost.length, 5, `losers: ${losers}`);
  assert.ok(lost.every((r) => code(r) === 'SEAT_SESSION_OCCUPIED'), `losers: ${losers}`);
  const sessions = await TableSession.find({ table_id: tables.race.id }).lean();
  const active = sessions.flatMap((s) => s.customer_sessions).filter((s) => s.seat_number === 1 && s.status === 'active');
  assert.equal(active.length, 1);
});

test('manual: table ordering switched off by the kitchen is refused', async () => {
  await Vendor.updateOne({ _id: K.vendor._id }, { $set: { 'operations.table_ordering_enabled': false } });
  try {
    const refused = await claim({ table_number: '7', seat_number: 1 });
    assert.equal(refused.status, 409);
    assert.equal(code(refused), 'TABLE_ORDERING_UNAVAILABLE');
  } finally {
    await Vendor.updateOne({ _id: K.vendor._id }, { $unset: { 'operations.table_ordering_enabled': '' } });
  }
});

// ---------- Ask a waiter ----------

const askForHelp = (body = {}, headers = {}) => api('POST', `${vendorPath}/assistance`, { body, headers });
const assistance = (id, key) => api('GET', `/dine-in/assistance/${id}`, { headers: { 'x-assistance-key': key } });
const assign = (who, requestId, body) => api('POST', `/vendor/service/requests/${requestId}/assign-seat`, { token: staff[who].token, body });

test('waiter: an authorised server assigns a free seat and the guest gets an independent session', async () => {
  const asked = ok(await askForHelp({ guest_name: 'Lost Guest', note: 'By the window' }), 201);
  assert.ok(asked.assistance_key);
  assert.equal(asked.request.status, 'open');
  assert.equal(asked.request.assignment, null);

  // Asking again from the same device returns the same request.
  const again = ok(await askForHelp({}, { 'x-assistance-key': asked.assistance_key }), 201);
  assert.equal(again.request.id, asked.request.id);
  assert.equal(again.already_open, true);

  // It shows on the waiter's request list (no table yet, no secrets).
  const listed = ok(await api('GET', '/vendor/service/requests', { token: staff.amina.token })).requests.find((r) => r.id === asked.request.id);
  assert.equal(listed.kind, 'seat_assistance');
  assert.equal(listed.table.id, null);
  assert.equal(listed.guest_name, 'Lost Guest');
  assert.ok(!JSON.stringify(listed).includes('claim_key'));

  // The guest's status can only be read with their key.
  assert.equal((await assistance(asked.request.id, 'wrong-key')).status, 404);

  const done = ok(await assign('amina', asked.request.id, { table_id: tables.waiter.id, seat_number: 2 }));
  assert.equal(done.assignment.table_label, 'Table 13');
  assert.equal(done.assignment.seat_number, 2);
  assert.equal(done.request.status, 'done');

  const status = ok(await assistance(asked.request.id, asked.assistance_key)).request;
  assert.equal(status.status, 'assigned');
  assert.equal(status.assignment.seat_token, tables.waiter.seats[1].token);

  // The guest's own key is the seat session key: the QR menu path takes over.
  const session = ok(await api('POST', `/tables/${status.assignment.seat_token}/session`, { headers: { 'x-dining-session-key': asked.assistance_key }, body: {} }), 201);
  assert.equal(session.customer_session_id, done.assignment.customer_session_id);
  assert.equal(session.guest_name, 'Lost Guest');
  ok(await placeOrder(status.assignment.seat_token, asked.assistance_key), 201);

  const saved = await TableSession.findById(done.assignment.table_session_id).lean();
  const seat = saved.customer_sessions.find((s) => String(s._id) === done.assignment.customer_session_id);
  assert.equal(seat.assignment_method, 'waiter');
  assert.equal(String(saved.server_id), staff.amina.id, 'a server who takes on a free table looks after it');

  // Assigning twice is refused.
  assert.equal(code(await assign('amina', asked.request.id, { table_id: tables.waiter.id, seat_number: 3 })), 'ASSISTANCE_ALREADY_ASSIGNED');
});

test('waiter: an occupied seat cannot be overwritten', async () => {
  const holder = ok(await claim({ table_number: '13', seat_number: 1, guest_name: 'Seated Already' }), 201);
  const asked = ok(await askForHelp({ guest_name: 'Second Guest' }), 201);
  const refused = await assign('amina', asked.request.id, { table_id: tables.waiter.id, seat_number: 1 });
  assert.equal(refused.status, 409);
  assert.equal(code(refused), 'SEAT_SESSION_OCCUPIED');

  const saved = await TableSession.findById(holder.table_session_id).lean();
  const seatOne = saved.customer_sessions.filter((s) => s.seat_number === 1 && s.status === 'active');
  assert.equal(seatOne.length, 1);
  assert.equal(String(seatOne[0]._id), holder.customer_session_id);
  const request = await ServiceRequest.findById(asked.request.id).lean();
  assert.equal(request.status, 'open', 'the guest is still waiting for a seat');
  assert.equal(request.assignment, null);

  // A free seat works.
  ok(await assign('amina', asked.request.id, { table_id: tables.waiter.id, seat_number: 3 }));
});

test('waiter: roles without the permission, other servers\' tables and other kitchens are refused', async () => {
  const asked = ok(await askForHelp({ guest_name: 'Permission Test' }), 201);
  const chef = await assign('chef', asked.request.id, { table_id: tables.t9.id, seat_number: 1 });
  assert.equal(chef.status, 403);
  // Customers have no kitchen token at all.
  const customer = await createCustomer('Not Staff');
  const asCustomer = await api('POST', `/vendor/service/requests/${asked.request.id}/assign-seat`, { token: customer.token, body: { table_id: tables.t9.id, seat_number: 1 } });
  assert.ok([401, 403].includes(asCustomer.status), JSON.stringify(asCustomer.body));
  // Bosco may not seat a guest at Amina's table.
  assert.equal(code(await assign('bosco', asked.request.id, { table_id: tables.amina.id, seat_number: 1 })), 'NOT_YOUR_TABLE');
  // Another kitchen's owner can't see the request.
  const other = await createKitchen({ name: 'Nosy Kitchen' });
  const otherOwner = signToken({ sub: String(other.vendor._id), role: 'vendor' });
  const otherTable = ok(await api('POST', '/vendor/tables', { token: otherOwner, body: { label: 'X', capacity: 1 } }), 201);
  assert.equal(code(await api('POST', `/vendor/service/requests/${asked.request.id}/assign-seat`, { token: otherOwner, body: { table_id: otherTable.id, seat_number: 1 } })), 'REQUEST_NOT_FOUND');
  // An inactive table or missing seat is refused.
  assert.equal(code(await assign('host', asked.request.id, { table_id: tables.off.id, seat_number: 1 })), 'TABLE_INACTIVE');
  assert.equal(code(await assign('host', asked.request.id, { table_id: tables.t9.id, seat_number: 5 })), 'SEAT_NOT_FOUND');
  // A host (tables.seat) may assign.
  const hostAssign = ok(await assign('host', asked.request.id, { table_id: tables.qr.id, seat_number: 2 }));
  assert.equal(hostAssign.assignment.seat_number, 2);
});

test('waiter: a guest can cancel, and a cancelled request cannot be assigned', async () => {
  const asked = ok(await askForHelp({ guest_name: 'Changed Mind' }), 201);
  const cancelled = ok(await api('DELETE', `/dine-in/assistance/${asked.request.id}`, { headers: { 'x-assistance-key': asked.assistance_key } }));
  assert.equal(cancelled.request.status, 'cancelled');
  assert.equal(code(await assign('host', asked.request.id, { table_id: tables.t7.id, seat_number: 1 })), 'ASSISTANCE_CLOSED');
  // Nobody else can cancel someone's request.
  const other = ok(await askForHelp({ guest_name: 'Keep Me' }), 201);
  assert.equal((await api('DELETE', `/dine-in/assistance/${other.request.id}`, { headers: { 'x-assistance-key': asked.assistance_key } })).status, 404);
});

test('waiter: the table request endpoint cannot be used to create seat-assistance requests', async () => {
  const res = await api('POST', `/tables/${tables.t7.token}/requests`, { body: { kind: 'seat_assistance' } });
  assert.equal(res.status, 400);
  // Existing table requests still work.
  ok(await api('POST', `/tables/${tables.t7.token}/requests`, { body: { kind: 'call_waiter' } }), 201);
});
