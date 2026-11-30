// Servers look after their own tables: they see the whole floor, but order,
// change orders, serve and answer requests only at theirs. A table nobody
// looks after becomes theirs when they take it on. Hosts, supervisors and
// cashiers (for bills) aren't limited.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { start, stop, api, createKitchen } = require('../helpers/testServer');
const { signToken } = require('../../src/utils/jwt');
const { TableSession } = require('../../src/models');

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const code = (res) => res.body?.error?.code;

let K;
let owner;
let dish;
const staff = {};
const tables = {};
const sessions = {};

before(async () => {
  await start();
  K = await createKitchen({ name: 'Floor Kitchen' });
  owner = signToken({ sub: String(K.vendor._id), role: 'vendor' });
  dish = ok(await api('POST', '/vendor/menu', { token: owner, body: { name: 'Brochette', price_rwf: 3000 } }), 201).id;
  const { roles } = ok(await api('GET', '/vendor/roles', { token: owner }));
  const role = (key) => roles.find((r) => r.template_key === key).id;
  let phone = 788620000;
  for (const [name, key] of [['amina', 'server'], ['bosco', 'server'], ['host', 'host'], ['supervisor', 'service_supervisor'], ['cashier', 'cashier'], ['manager', 'kitchen_manager']]) {
    phone += 1;
    const person = ok(await api('POST', '/vendor/staff', { token: owner, body: { name, phone: `0${phone}`, role_ids: [role(key)] } }), 201);
    staff[name] = { id: person.id, token: signToken({ sub: String(K.vendor._id), role: 'vendor', staff_id: person.id }) };
  }
  for (const label of ['A1', 'B1']) tables[label] = ok(await api('POST', '/vendor/tables', { token: owner, body: { label } }), 201);
  sessions.A1 = ok(await api('POST', '/vendor/table-sessions', { token: staff.host.token, body: { table_id: tables.A1.id, guest_count: 2, server_id: staff.amina.id } }), 201);
  sessions.B1 = ok(await api('POST', '/vendor/table-sessions', { token: staff.host.token, body: { table_id: tables.B1.id, guest_count: 2 } }), 201);
});
after(stop);

const order = (who, session) => api('POST', `/vendor/table-sessions/${session.id}/orders`, { token: staff[who].token, body: { items: [{ menu_item_id: dish, quantity: 1 }] } });
const inbox = async (who) => ok(await api('GET', '/vendor/inbox', { token: staff[who].token })).items.map((n) => n.title);

test("a server orders only at their own table; the supervisor can anywhere", async () => {
  const res = await order('bosco', sessions.A1);
  assert.equal(code(res), 'NOT_YOUR_TABLE');
  assert.match(res.body.error.message, /A1 is looked after by amina/);
  assert.equal(code(await api('GET', `/vendor/table-sessions/${sessions.A1.id}/menu`, { token: staff.bosco.token })), 'NOT_YOUR_TABLE');
  ok(await order('amina', sessions.A1), 201);
  ok(await order('supervisor', sessions.A1), 201);
  // Bosco still sees the whole floor.
  const floor = ok(await api('GET', '/vendor/table-sessions', { token: staff.bosco.token }));
  assert.ok((floor.sessions || floor.items).some((s) => s.id === sessions.A1.id));
});

test("a table nobody looks after becomes the server's who takes it on", async () => {
  ok(await order('bosco', sessions.B1), 201);
  assert.equal(String((await TableSession.findById(sessions.B1.id).lean()).server_id), staff.bosco.id);
  assert.equal(code(await order('amina', sessions.B1)), 'NOT_YOUR_TABLE');
});

test("changing, serving and ready alerts stay with the table's server", async () => {
  const placed = ok(await order('amina', sessions.A1), 201).order;
  const { tickets } = ok(await api('GET', '/vendor/kitchen/queue', { token: owner }));
  const ticket = tickets.find((t) => t.order.id === placed.id);
  const itemId = ticket.items[0].id;
  assert.equal(code(await api('PATCH', `/vendor/orders/${placed.id}/items/${itemId}`, { token: staff.bosco.token, body: { quantity: 2 } })), 'NOT_YOUR_TABLE');
  assert.equal(code(await api('POST', `/vendor/orders/${placed.id}/items`, { token: staff.bosco.token, body: { menu_item_id: dish, quantity: 1 } })), 'NOT_YOUR_TABLE');
  ok(await api('PATCH', `/vendor/orders/${placed.id}/items/${itemId}`, { token: staff.amina.token, body: { quantity: 2 } }));

  ok(await api('PATCH', `/vendor/kitchen/orders/${placed.id}/tickets/${ticket.id}`, { token: owner, body: { status: 'accepted' } }));
  ok(await api('PATCH', `/vendor/kitchen/orders/${placed.id}/tickets/${ticket.id}`, { token: owner, body: { status: 'ready' } }));
  const ready = `${ticket.department_name} ready: A1`;
  assert.ok((await inbox('amina')).includes(ready), "the table's server hears it's ready");
  assert.ok(!(await inbox('bosco')).includes(ready), "other servers don't");

  assert.equal(code(await api('POST', `/vendor/service/orders/${placed.id}/serve`, { token: staff.bosco.token, body: {} })), 'NOT_YOUR_TABLE');
  // The Kitchen Manager sees assigned orders too, but runs the whole floor: not limited.
  ok(await api('POST', `/vendor/service/orders/${placed.id}/serve`, { token: staff.manager.token, body: {} }));
});

test("the table's requests: its server answers; the cashier still handles bills", async () => {
  ok(await api('POST', `/tables/${tables.A1.token}/requests`, { body: { kind: 'call_waiter' } }), 201);
  ok(await api('POST', `/tables/${tables.A1.token}/requests`, { body: { kind: 'request_bill' } }), 201);
  const { requests } = ok(await api('GET', '/vendor/service/requests', { token: owner }));
  const waiter = requests.find((r) => r.kind === 'call_waiter');
  const bill = requests.find((r) => r.kind === 'request_bill');
  assert.equal(code(await api('PATCH', `/vendor/service/requests/${waiter.id}`, { token: staff.bosco.token, body: { status: 'done' } })), 'NOT_YOUR_TABLE');
  ok(await api('PATCH', `/vendor/service/requests/${waiter.id}`, { token: staff.amina.token, body: { status: 'done' } }));
  ok(await api('PATCH', `/vendor/service/requests/${bill.id}`, { token: staff.cashier.token, body: { status: 'done' } }));
});
