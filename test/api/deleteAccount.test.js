// "Delete my account": a signed-in customer erases their own account.
// - It needs DELETE typed to confirm, and is refused while an order is in progress.
// - The account is erased and signed out; a host profile closes with it.
// - Businesses on the same number keep working, and the same number can sign up
//   again as a new customer and apply as a host again.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let counter = 0;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const phone = () => {
  counter += 1;
  return `+25072${String(process.pid % 10000).padStart(4, '0')}${String(counter).padStart(3, '0')}`;
};

async function signIn(identifier, name) {
  const sent = ok(await h.api('POST', '/auth/login/send-otp', { body: { identifier, role: 'customer', name } }));
  return ok(await h.api('POST', '/auth/login/verify-otp', { body: { identifier, role: 'customer', code: sent.dev_otp, name } }));
}

before(async () => {
  await h.start();
  models = require('../../src/models');
});
after(() => h.stop());

test('a customer deletes their own account; their business stays and the number can join again', async () => {
  const mine = phone();
  await models.Customer.create({ name: 'Eric Mugabo', phone_number: mine, is_verified: true });
  const { vendor: kitchen } = await h.createKitchen({ name: 'Eric Kitchen', phone: mine, owner_name: 'Eric Mugabo' });
  const first = await signIn(mine, 'Eric Mugabo');
  ok(await h.api('POST', '/host/apply', { token: first.token, body: { name: 'Eric Host', location: 'Remera' } }), 201);
  const oldCustomerId = first.user?.id || (await models.Customer.findOne({ phone_number: mine }).lean())._id;

  // Must be confirmed.
  const unconfirmed = await h.api('POST', '/auth/me/delete', { token: first.token, body: {} });
  assert.equal(unconfirmed.status, 400);
  assert.equal(unconfirmed.body.error.code, 'VALIDATION_ERROR');

  const deleted = ok(await h.api('POST', '/auth/me/delete', { token: first.token, body: { confirm: 'DELETE' } }));
  assert.equal(deleted.deleted, true);

  // Signed out, and the personal data is gone.
  assert.equal((await h.api('GET', '/identity/me', { token: first.token })).status, 401);
  const erased = await models.Customer.findById(oldCustomerId).lean();
  assert.ok(erased.erased_at);
  assert.notEqual(erased.phone_number, mine);
  const host = await models.Host.findOne({ name: 'Erased customer' }).lean();
  assert.equal(host.status, 'suspended');

  // The business on the same number is untouched.
  assert.equal((await models.Vendor.findById(kitchen._id).lean()).deleted_at, null);

  // The same number signs up again as a new customer, still sees the business,
  // and can become a host again.
  const sent = ok(await h.api('POST', '/auth/send-otp', { body: { identifier: mine, name: 'Eric Mugabo' } }));
  const again = ok(await h.api('POST', '/auth/verify-otp', { body: { identifier: mine, code: sent.dev_otp, name: 'Eric Mugabo' } }));
  const me = ok(await h.api('GET', '/identity/me', { token: again.token }));
  assert.deepEqual(me.workspaces.map((w) => w.type).sort(), ['customer', 'vendor']);
  const newCustomer = await models.Customer.findOne({ phone_number: mine }).lean();
  assert.notEqual(String(newCustomer._id), String(oldCustomerId));
  const reapplied = ok(await h.api('POST', '/host/apply', { token: again.token, body: { name: 'Eric Host', location: 'Remera' } }), 201);
  assert.equal(reapplied.host.status, 'pending');
});

test('deleting is refused while an order is still in progress', async () => {
  const mine = phone();
  await models.Customer.create({ name: 'Diane Ingabire', phone_number: mine, is_verified: true });
  const { token } = await signIn(mine, 'Diane Ingabire');
  const customer = await models.Customer.findOne({ phone_number: mine }).lean();
  const { vendor } = await h.createKitchen({ name: 'Diane Stop' });
  await models.Order.create({
    order_number: `DEL-${process.pid}-${counter}`,
    customer_id: customer._id,
    vendor_id: vendor._id,
    status: 'placed',
    items: [],
    subtotal_rwf: 1000,
    total_rwf: 1000,
  }).catch(async () => {
    // Fall back to the raw collection if the model needs more fields.
    await models.Order.collection.insertOne({ customer_id: customer._id, vendor_id: vendor._id, status: 'placed', created_at: new Date() });
  });
  const refused = await h.api('POST', '/auth/me/delete', { token, body: { confirm: 'DELETE' } });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, 'ERASURE_BLOCKED');
  assert.equal((await models.Customer.findById(customer._id).lean()).erased_at, null);
});
