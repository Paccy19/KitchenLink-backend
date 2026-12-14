// Marking a department ticket ready deducts the dishes' recipe stock and
// tells whoever serves. Both finish before the call answers: the stock and
// the "ready" alert read straight after are up to date. If deducting stock
// fails, the ticket is still marked ready and the failure is logged.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let signToken;
let kitchen;
let owner;
let flour;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};

before(async () => {
  await h.start();
  models = require('../../src/models');
  ({ signToken } = require('../../src/utils/jwt'));
  // Stock is deducted on "ready" only when the kitchen turned automatic deduction on.
  kitchen = await h.createKitchen({ name: 'Ready Kitchen', operations: { inventory_auto_deduct: true }, dishes: [{ name: 'Chapati', price_rwf: 1500 }] });
  owner = signToken({ sub: String(kitchen.vendor._id), role: 'vendor' });
  flour = ok(await h.api('POST', '/vendor/inventory', { token: owner, body: { name: 'Flour', unit: 'kg', quantity: 10 } }), 201);
  // Each chapati uses 0.25 kg of flour.
  await models.MenuItem.updateOne({ _id: kitchen.items[0]._id }, { $set: { recipe: [{ inventory_item_id: flour.id || flour.item?.id, quantity: 0.25 }] } });
});
after(() => h.stop());

/** A paid pickup order of `quantity` chapatis; returns its id and its kitchen ticket id. */
async function paidOrder(quantity) {
  const { token } = await h.createCustomer('Ready Customer');
  ok(await h.api('POST', '/cart', { token, body: { menu_item_id: String(kitchen.items[0]._id), quantity } }));
  const order = ok(await h.api('POST', '/orders/checkout', { token, body: { fulfillment: 'pickup', ...h.MOBILE_MONEY } }));
  const saved = await models.Order.findById(order.id).lean();
  return { orderId: order.id, ticketId: String(saved.tickets[0]._id) };
}

const markReady = ({ orderId, ticketId }) => h.api('PATCH', `/vendor/kitchen/orders/${orderId}/tickets/${ticketId}`, { token: owner, body: { status: 'ready' } });
const flourLeft = async () => (await models.InventoryItem.findById(flour.id || flour.item?.id).lean()).quantity;

test('a ticket marked ready: its stock is deducted and the "ready" alert saved when the call answers', async () => {
  const order = await paidOrder(4);
  const before = await flourLeft();
  ok(await markReady(order));
  assert.equal(await flourLeft(), before - 1, '4 chapatis use 1 kg of flour');
  assert.ok(await models.StockMovement.exists({ item_id: flour.id || flour.item?.id, delta: -1 }), 'the stock movement is recorded');
  const alerts = await models.StaffNotification.find({ vendor_id: kitchen.vendor._id }).select('title').lean();
  assert.ok(alerts.some((a) => a.title.includes('ready:')), 'the "ready" alert is saved');
});

test('deducting stock fails: the ticket is still marked ready and the failure is logged', async () => {
  const inventoryService = require('../../src/services/kitchen/inventoryService');
  const order = await paidOrder(1);
  const original = inventoryService.deductForTicket;
  const originalError = console.error;
  const logged = [];
  inventoryService.deductForTicket = async () => {
    throw new Error('simulated stock failure');
  };
  console.error = (...args) => logged.push(args.join(' '));
  try {
    ok(await markReady(order));
  } finally {
    inventoryService.deductForTicket = original;
    console.error = originalError;
  }
  const saved = await models.Order.findById(order.orderId).lean();
  assert.equal(saved.tickets[0].status, 'ready');
  assert.ok(logged.some((line) => line.includes('[inventory] could not deduct stock') && line.includes('simulated stock failure')), 'the failure is logged');
});
