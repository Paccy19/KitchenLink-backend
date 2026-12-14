// A stock change that takes an item to its alert level raises a "running
// low" staff alert, saved before the change answers (#22): the team inbox
// read straight after already has it. The vendor's in-app/SMS notification
// still goes out in the background.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let signToken;
let kitchen;
let owner;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};

before(async () => {
  await h.start();
  models = require('../../src/models');
  ({ signToken } = require('../../src/utils/jwt'));
  kitchen = await h.createKitchen({ name: 'Low Stock Kitchen' });
  owner = signToken({ sub: String(kitchen.vendor._id), role: 'vendor' });
});
after(() => h.stop());

test('stock taken down to its alert level: the "running low" alert is saved when the change answers', async () => {
  const item = ok(await h.api('POST', '/vendor/inventory', { token: owner, body: { name: 'Rice', unit: 'kg', quantity: 8, low_stock_threshold: 5 } }), 201);
  const id = item.id || item.item?.id;
  ok(await h.api('POST', `/vendor/inventory/${id}/adjust`, { token: owner, body: { delta: -4, reason: 'adjustment', note: 'Counted' } }));
  const alerts = await models.StaffNotification.find({ vendor_id: kitchen.vendor._id }).select('title').lean();
  assert.ok(alerts.some((a) => a.title === 'Rice is running low'), JSON.stringify(alerts.map((a) => a.title)));
});
