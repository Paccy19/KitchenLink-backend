// Snapshot of paying at the table (services/kitchen/tablePaymentService.js),
// recorded before its readability refactor (B6) so the refactor can prove
// nothing changed. Each step records the response and the table's records
// afterwards: the table session (with payment authorizations), the seat
// orders' payment fields, the payments and the invoice. Ids, times, hashes,
// seat keys, tokens, authorization codes and payment references are masked.
//
// After an intended change, re-record with:
//   UPDATE_SNAPSHOTS=1 node --test test/api/tablePayment.snapshot.test.js
process.env.AGENT_API_KEY ||= 'test-agent-key-that-is-long-enough-to-be-secure';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { start, stop, api, createKitchen } = require('../helpers/testServer');
const config = require('../../src/config');
const paypackService = require('../../src/services/paypackService');
const tablePaymentService = require('../../src/services/kitchen/tablePaymentService');
const { signToken } = require('../../src/utils/jwt');
const { Invoice, Order, Payment, TableSession } = require('../../src/models');

const SNAPSHOT_FILE = path.join(__dirname, '__snapshots__', 'tablePayment.snapshot.json');
const SECRET_KEYS = new Set(['session_key', 'guest_key', 'token', 'code', 'reference', 'provider_reference', 'qr_url', 'url', 'payment_url']);

let kitchen;
let ownerToken;
const original = {};
const steps = [];

/* ------------------------------- recording ------------------------------- */

const maskText = (text) =>
  text
    .replace(/OFK-\d{8}-[0-9A-F]{6}/g, '<order_number>')
    .replace(/\b[A-Z_]+-\d{13}-\d{6}\b/g, '<reference>')
    // Kitchen ticket codes: the department prefix and the order number's random part (e.g. "K144BFA", "KFDCDFC").
    .replace(/"code":"[A-Z]{1,4}[0-9A-F]{6}"/g, '"code":"<ticket_code>"')
    .replace(/"code":"(?=[A-Z0-9-]*\d)[A-Z0-9-]{4,12}"/g, '"code":"<ticket_code>"')
    .replace(/Reference: [0-9a-f]{8}/g, 'Reference: <request_ref>')
    .replace(/[0-9a-f]{32,}/g, '<hash>')
    .replace(/[0-9a-f]{24}/g, '<id>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<time>')
    .replace(/"request_id":"[^"]*"/g, '"request_id":"<request_id>"');

/** Masks random values by key (seat keys, codes, references); error codes (UPPER_CASE) stay. */
const masked = (value) =>
  JSON.parse(
    maskText(
      JSON.stringify(value === undefined ? null : value, (key, v) =>
        SECRET_KEYS.has(key) && typeof v === 'string' && !/^[A-Z][A-Z_]+$/.test(v) ? '<secret>' : v
      )
    )
  );

async function tableRecords(tableSessionId) {
  if (!tableSessionId) return null;
  const strip = ({ __v, ...rest }) => rest;
  const orderFields = 'table payment_status payment_lock_id amount_paid_rwf total_rwf invoice_id status';
  const [session, orders, payments] = await Promise.all([
    TableSession.findById(tableSessionId).lean(),
    Order.find({ table_session_id: tableSessionId }).select(orderFields).sort({ 'table.seat_number': 1, _id: 1 }).lean(),
    Payment.find({ table_session_id: tableSessionId }).sort({ _id: 1 }).lean(),
  ]);
  const invoiceIds = [...new Set(orders.map((o) => String(o.invoice_id || '')).filter(Boolean))];
  const invoices = await Invoice.find({ _id: { $in: invoiceIds } }).sort({ _id: 1 }).lean();
  return {
    session: session && strip(session),
    orders: orders.map(strip),
    payments: payments.map(strip),
    invoices: invoices.map(strip),
  };
}

async function step(name, res, tableSessionId) {
  await new Promise((resolve) => setTimeout(resolve, 50));
  steps.push({ name, status: res.status, body: masked(res.body), records: masked(await tableRecords(tableSessionId)) });
  return res.body;
}

/* --------------------------------- helpers -------------------------------- */

async function createTable(label, prices) {
  const table = (await api('POST', '/vendor/tables', { token: ownerToken, body: { label, capacity: prices.length } })).body;
  const seats = [];
  for (let index = 0; index < prices.length; index += 1) {
    const token = table.seats[index].token;
    const session = (await api('POST', `/tables/${token}/session`, { body: {} })).body;
    const item = kitchen.items.find((entry) => entry.price_rwf === prices[index]);
    const placed = (await api('POST', `/tables/${token}/orders`, {
      headers: { 'x-dining-session-key': session.session_key },
      body: { items: [{ menu_item_id: String(item._id), quantity: 1 }] },
    })).body;
    seats.push({ token, session, order: placed.order, guestKey: placed.guest_key });
  }
  return { table, seats, sessionId: seats[0].session.table_session_id };
}

const headers = (seat) => ({ 'x-dining-session-key': seat.session.session_key });
const paymentSeats = (seat) => api('GET', `/tables/${seat.token}/payment-seats`, { headers: headers(seat) });
const authorize = (seat) => api('POST', `/tables/${seat.token}/payment-authorizations`, { headers: headers(seat), body: {} });
const join = (seat, code) => api('POST', `/tables/${seat.token}/payment-authorizations/join`, { headers: headers(seat), body: { code } });
const pay = (seat, body) => api('POST', `/tables/${seat.token}/payments`, { headers: headers(seat), body });
const pick = (seat, amount, version) => ({ customer_session_id: seat.session.customer_session_id, amount_rwf: amount, balance_version: version });
const versionOf = (seats, number) => seats.find((s) => s.seat_number === number)?.balance_version;
const PHONE = { phone: '+250781234567' };

/** Runs `fn` with a real (stubbed) payment provider instead of simulated payments. */
async function withProvider({ cashin, transactionStatus }, fn) {
  config.payments.simulated = false;
  if (cashin) paypackService.cashin = cashin;
  if (transactionStatus) paypackService.transactionStatus = transactionStatus;
  try {
    return await fn();
  } finally {
    config.payments.simulated = original.simulated;
    paypackService.cashin = original.cashin;
    paypackService.transactionStatus = original.transactionStatus;
  }
}

before(async () => {
  await start();
  kitchen = await createKitchen({
    name: 'Seat Snapshot Kitchen',
    dishes: [
      { name: 'Meal 180', price_rwf: 180 },
      { name: 'Meal 120', price_rwf: 120 },
      { name: 'Meal 95', price_rwf: 95 },
      { name: 'Meal 150', price_rwf: 150 },
      { name: 'Meal 200', price_rwf: 200 },
    ],
  });
  ownerToken = signToken({ sub: String(kitchen.vendor._id), role: 'vendor' });
  Object.assign(original, {
    simulated: config.payments.simulated,
    cashin: paypackService.cashin,
    transactionStatus: paypackService.transactionStatus,
  });
});

after(async () => {
  Object.assign(config.payments, { simulated: original.simulated });
  paypackService.cashin = original.cashin;
  paypackService.transactionStatus = original.transactionStatus;
  await stop();
});

/* ---------------------------------- flows ---------------------------------- */

test('table payments give exactly the recorded responses and records', async () => {
  // Consent between seats.
  const four = await createTable('Snapshot four', [180, 120, 95, 150]);
  const [payer, second, third, fourth] = four.seats;
  const sid = four.sessionId;
  let seen = await step('payable seats: own only', await paymentSeats(payer), sid);
  await step('pay another seat without consent', await pay(payer, { idempotency_key: 'snapshot-no-consent-01', payment_details: PHONE, seats: [pick(second, 120, '0'.repeat(64))] }), sid);
  const secondGrant = await step('authorize: second seat', await authorize(second), sid);
  const thirdGrant = await step('authorize: third seat', await authorize(third), sid);
  await step('join: code with spaces and a line break', await join(payer, `${secondGrant.code.slice(0, 12)} \n ${secondGrant.code.slice(12)}`), sid);
  await step('join: third', await join(payer, thirdGrant.code), sid);
  await step('join: wrong code', await join(payer, 'NOT-A-REAL-CODE-0000'), sid);
  await step('join: own code', await join(second, secondGrant.code), sid);
  seen = await step('payable seats: three', await paymentSeats(payer), sid);

  // Validation.
  const v = (n) => versionOf(seen.seats, n);
  await step('pay: bad idempotency key', await pay(payer, { idempotency_key: 'short', payment_details: PHONE, seats: [pick(payer, 180, v(1))] }), sid);
  await step('pay: no seats', await pay(payer, { idempotency_key: 'snapshot-no-seats-0001', payment_details: PHONE, seats: [] }), sid);
  await step('pay: amount above balance', await pay(payer, { idempotency_key: 'snapshot-too-much-0001', payment_details: PHONE, seats: [pick(payer, 999, v(1))] }), sid);
  await step('pay: zero amount', await pay(payer, { idempotency_key: 'snapshot-zero-amt-0001', payment_details: PHONE, seats: [pick(payer, 0, v(1))] }), sid);
  await step('pay: stale balance version', await pay(payer, { idempotency_key: 'snapshot-stale-ver-001', payment_details: PHONE, seats: [pick(payer, 180, '1'.repeat(64))] }), sid);
  await step('pay: same seat twice', await pay(payer, { idempotency_key: 'snapshot-dup-seat-0001', payment_details: PHONE, seats: [pick(payer, 100, v(1)), pick(payer, 80, v(1))] }), sid);
  await step('pay: bad phone', await pay(payer, { idempotency_key: 'snapshot-bad-phone-001', payment_details: { phone: '12' }, seats: [pick(payer, 180, v(1))] }), sid);

  // Three seats through the provider, a retry, a changed retry, the callback twice.
  const threeSeats = { idempotency_key: 'snapshot-three-seats-01', payment_details: PHONE, seats: [pick(payer, 180, v(1)), pick(second, 120, v(2)), pick(third, 95, v(3))] };
  const paid = await withProvider({ cashin: async () => ({ reference: 'snapshot-provider-395', status: 'successful' }) }, async () => {
    const first = await step('pay three seats (provider)', await pay(payer, threeSeats), sid);
    await step('same key again', await pay(payer, threeSeats), sid);
    await step('same key, other amounts', await pay(payer, { ...threeSeats, seats: [pick(payer, 179, v(1)), ...threeSeats.seats.slice(1)] }), sid);
    return first;
  });
  const saved = await Payment.findOne({ reference: paid.reference }).lean();
  await step('provider callback', { status: 200, body: await tablePaymentService.settleProviderPayment(saved.provider_reference, 'successful') }, sid);
  await step('provider callback again', { status: 200, body: await tablePaymentService.settleProviderPayment(saved.provider_reference, 'successful') }, sid);
  await step('callback: unknown reference', { status: 200, body: await tablePaymentService.settleProviderPayment('no-such-reference', 'successful') }, sid);
  await step('callback: still processing', { status: 200, body: await tablePaymentService.settleProviderPayment(saved.provider_reference, 'processing') }, sid);

  // Part of the fourth seat's bill.
  const fourthGrant = (await authorize(fourth)).body;
  await join(payer, fourthGrant.code);
  seen = await step('payable seats: fourth added', await paymentSeats(payer), sid);
  await withProvider({ cashin: async () => ({ reference: 'snapshot-provider-70', status: 'successful' }) }, async () => {
    await step('pay part of the fourth seat', await pay(payer, { idempotency_key: 'snapshot-fourth-part-01', payment_details: PHONE, seats: [pick(fourth, 70, versionOf(seen.seats, 4))] }), sid);
  });
  await step('fourth seat bill', await api('GET', `/tables/${fourth.token}/orders/${fourth.order.id}`, { headers: { 'x-guest-key': fourth.guestKey } }), sid);
  await step('revoke: fourth seat consent', await api('DELETE', `/tables/${fourth.token}/payment-authorizations/${fourthGrant.authorization_id}`, { headers: headers(fourth) }), sid);
  await step('revoke: someone else\'s consent', await api('DELETE', `/tables/${payer.token}/payment-authorizations/${fourthGrant.authorization_id}`, { headers: headers(payer) }), sid);
  await step('revoke: unknown', await api('DELETE', `/tables/${fourth.token}/payment-authorizations/000000000000000000000000`, { headers: headers(fourth) }), sid);
  await step('payable seats: after revoke', await paymentSeats(payer), sid);

  // Pending, then failed at the provider.
  const one = await createTable('Snapshot pending', [200]);
  const [lone] = one.seats;
  const loneSeen = await paymentSeats(lone);
  await withProvider({ cashin: async () => ({ reference: 'snapshot-pending-200', status: 'processing' }), transactionStatus: async () => 'failed' }, async () => {
    const pending = await step('pay: provider pending', await pay(lone, { idempotency_key: 'snapshot-pending-0001', payment_details: PHONE, seats: [pick(lone, 200, loneSeen.body.seats[0].balance_version)] }), one.sessionId);
    await step('order while paying', await api('POST', `/tables/${lone.token}/orders`, { headers: headers(lone), body: { items: [{ menu_item_id: String(kitchen.items[0]._id), quantity: 1 }] } }), one.sessionId);
    await step('check: provider says failed', await api('POST', `/tables/${lone.token}/payments/${pending.id}/check`, { headers: headers(lone), body: {} }), one.sessionId);
    await step('check: unknown payment', await api('POST', `/tables/${lone.token}/payments/000000000000000000000000/check`, { headers: headers(lone), body: {} }), one.sessionId);
  });
  await withProvider({ cashin: async () => { throw new Error('provider down'); } }, async () => {
    const fresh = await paymentSeats(lone);
    await step('pay: provider unreachable', await pay(lone, { idempotency_key: 'snapshot-provider-down-1', payment_details: PHONE, seats: [pick(lone, 200, fresh.body.seats[0].balance_version)] }), one.sessionId);
  });

  // Simulated payments (test mode): paid at once.
  const sim = await createTable('Snapshot simulated', [150]);
  const [simSeat] = sim.seats;
  const simSeen = await paymentSeats(simSeat);
  config.payments.simulated = true;
  await step('pay: simulated', await pay(simSeat, { idempotency_key: 'snapshot-simulated-0001', payment_details: PHONE, seats: [pick(simSeat, 150, simSeen.body.seats[0].balance_version)] }), sim.sessionId);
  config.payments.simulated = original.simulated;

  // Staff at the till.
  const till = await createTable('Snapshot till', [200, 150]);
  const balances = await step('staff: seat balances', await api('GET', `/vendor/tables/${till.table.id}/seat-balances`, { token: ownerToken }), till.sessionId);
  const tv = (n) => versionOf(balances.seats, n);
  const cash = { idempotency_key: 'snapshot-till-cash-0001', method: 'cash', reference: 'CASH-RECEIPT-1', seats: [pick(till.seats[0], 200, tv(1))] };
  await step('staff: cash for seat 1', await api('POST', `/vendor/tables/${till.table.id}/seat-payments`, { token: ownerToken, body: cash }), till.sessionId);
  await step('staff: same key again', await api('POST', `/vendor/tables/${till.table.id}/seat-payments`, { token: ownerToken, body: cash }), till.sessionId);
  await step('staff: part of seat 2, other method', await api('POST', `/vendor/tables/${till.table.id}/seat-payments`, { token: ownerToken, body: { idempotency_key: 'snapshot-till-part-0001', method: 'other', seats: [pick(till.seats[1], 50, tv(2))] } }), till.sessionId);
  await step('staff: unknown method', await api('POST', `/vendor/tables/${till.table.id}/seat-payments`, { token: ownerToken, body: { idempotency_key: 'snapshot-till-bad-00001', method: 'gold', seats: [pick(till.seats[1], 50, tv(2))] } }), till.sessionId);
  await step('staff: stale version', await api('POST', `/vendor/tables/${till.table.id}/seat-payments`, { token: ownerToken, body: { idempotency_key: 'snapshot-till-stale-001', method: 'cash', seats: [pick(till.seats[1], 100, tv(2))] } }), till.sessionId);
  await step('staff: balances after', await api('GET', `/vendor/tables/${till.table.id}/seat-balances`, { token: ownerToken }), till.sessionId);
  await step('staff: unknown table', await api('GET', '/vendor/tables/000000000000000000000000/seat-balances', { token: ownerToken }), null);
  await step('staff: refund of a seat payment', await api('POST', `/vendor/invoices/${(await Order.findById(till.seats[0].order.id).lean()).invoice_id}/refunds`, { token: ownerToken, body: { amount_rwf: 50, reason: 'Not supported' } }), till.sessionId);

  /* ------------------------------ compare ------------------------------ */
  const text = (value) => JSON.stringify(value, null, 2);
  if (process.env.UPDATE_SNAPSHOTS === '1') {
    fs.mkdirSync(path.dirname(SNAPSHOT_FILE), { recursive: true });
    fs.writeFileSync(SNAPSHOT_FILE, `${text(steps)}\n`);
    return;
  }
  assert.ok(fs.existsSync(SNAPSHOT_FILE), 'No snapshot recorded yet: run with UPDATE_SNAPSHOTS=1 first.');
  const expected = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'));
  assert.deepEqual(steps.map((s) => s.name), expected.map((s) => s.name), 'the list of steps changed');
  steps.forEach((actual, i) => assert.equal(text(actual), text(expected[i]), `table payment output changed at step "${actual.name}"`));
});
