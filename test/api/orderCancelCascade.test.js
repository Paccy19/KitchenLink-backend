// Cancelling an order stops its kitchen tickets, puts reserved store stock
// back and takes its lines off the bill (the Order model's cancel hook).
// That work is finished when the cancel answers (bug #20): reading the
// order straight after the response finds its tickets and items cancelled.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let kitchen;

before(async () => {
  await h.start();
  models = require('../../src/models');
  kitchen = await h.createKitchen({ name: 'Cancel Kitchen', delivery_available: true, dishes: [{ name: 'Pilau', price_rwf: 4000 }, { name: 'Tea', price_rwf: 800 }] });
});
after(() => h.stop());

test('a customer cancels a paid order: its tickets and items are cancelled when the response returns', async () => {
  const { token } = await h.createCustomer('Cancelling Customer');
  for (const item of kitchen.items) await h.api('POST', '/cart', { token, body: { menu_item_id: String(item._id), quantity: 1 } });
  const paid = await h.api('POST', '/orders/checkout', { token, body: { delivery_location: h.NEARBY_ADDRESS, ...h.MOBILE_MONEY } });
  assert.equal(paid.body.payment_status, 'paid', JSON.stringify(paid.body));

  const cancelled = await h.api('POST', `/orders/${paid.body.id}/cancel`, { token, body: { reason: 'Changed my mind' } });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));

  // Read straight away: no waiting.
  const order = await models.Order.findById(paid.body.id).lean();
  assert.equal(order.status, 'cancelled');
  assert.ok(order.tickets.length > 0);
  assert.deepEqual(order.tickets.map((t) => t.status), order.tickets.map(() => 'cancelled'), 'every ticket is cancelled');
  assert.deepEqual(order.items.map((i) => i.service_status), order.items.map(() => 'cancelled'), 'every item is cancelled');
});

/** A paid two-dish order, ready to cancel. */
async function paidOrder(name) {
  const { token } = await h.createCustomer(name);
  for (const item of kitchen.items) await h.api('POST', '/cart', { token, body: { menu_item_id: String(item._id), quantity: 1 } });
  const paid = await h.api('POST', '/orders/checkout', { token, body: { delivery_location: h.NEARBY_ADDRESS, ...h.MOBILE_MONEY } });
  return { token, id: paid.body.id };
}

test('one cancel step failing never stops the others: the bill is still updated and the failure is logged', async () => {
  const ticketService = require('../../src/services/kitchen/ticketService');
  const { token, id } = await paidOrder('Failing Ticket Customer');
  const original = ticketService.cascadeFromOrder;
  const originalError = console.error;
  const logged = [];
  ticketService.cascadeFromOrder = async () => {
    throw new Error('simulated ticket failure');
  };
  console.error = (...args) => logged.push(args.join(' '));
  try {
    const cancelled = await h.api('POST', `/orders/${id}/cancel`, { token, body: {} });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  } finally {
    ticketService.cascadeFromOrder = original;
    console.error = originalError;
  }
  assert.ok(logged.some((line) => line.includes('[tickets] could not cancel') && line.includes('simulated ticket failure')), 'the failure is logged');
  const order = await models.Order.findById(id).lean();
  const invoice = await models.Invoice.findById(order.invoice_id).lean();
  assert.equal(invoice.status, 'void', 'the invoice step still ran');
});

test('an update that does not cancel the order never waits for the cancel work', async () => {
  const ticketService = require('../../src/services/kitchen/ticketService');
  const { token, id } = await paidOrder('Later Update Customer');
  await h.api('POST', `/orders/${id}/cancel`, { token, body: {} });
  // Re-open a ticket so a later update of this cancelled order has leftover work, then make that work slow.
  await models.Order.updateOne({ _id: id }, { $set: { 'tickets.0.status': 'pending' } });
  const original = ticketService.cascadeFromOrder;
  ticketService.cascadeFromOrder = () => new Promise((resolve) => setTimeout(resolve, 2000));
  try {
    const startedAt = Date.now();
    await models.Order.findOneAndUpdate({ _id: id }, { $set: { special_text: 'a later note' } });
    assert.ok(Date.now() - startedAt < 1000, `a non-cancelling update took ${Date.now() - startedAt} ms`);
  } finally {
    ticketService.cascadeFromOrder = original;
  }
});
