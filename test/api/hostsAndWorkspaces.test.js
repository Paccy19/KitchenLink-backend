// One number, every account; and the host programme from application to payout.
// - Signing in once with a verified phone shows every account on that phone
//   (customer, businesses, kitchen team) and switches between them without
//   another code or another number. A second business uses the same phone.
// - A kitchen employee never sees or opens the owner's other accounts.
// - Hosts: apply (pending until an admin approves), partner with a business
//   (both sides agree), share a 24-hour code that many customers can use,
//   earn on completed orders only, earn for a verified event without any code,
//   and withdraw; the business sees referrals and events apart.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');
const platformLedgerService = require('../../src/services/platformLedgerService');

const unreconciled = async () => (await platformLedgerService.snapshot()).unreconciled_rwf;
const balanceOf = async (vendorId) => (await models.Vendor.findById(vendorId).lean()).available_balance;

let models;
let signToken;
let adminToken;
let counter = 0;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
// Airtel 073… numbers: never the 078… ones testServer.createCustomer makes.
const phone = () => {
  counter += 1;
  return `+25073${String(process.pid % 10000).padStart(4, '0')}${String(counter).padStart(3, '0')}`;
};

/** The real sign-in: a code to the phone, for the chosen account type. */
async function signIn(identifier, role, name) {
  const sent = ok(await h.api('POST', '/auth/login/send-otp', { body: { identifier, role, ...(name ? { name } : {}) } }));
  return ok(await h.api('POST', '/auth/login/verify-otp', { body: { identifier, role, code: sent.dev_otp, ...(name ? { name } : {}) } }));
}

async function shopWithProduct(name, ownerPhone) {
  const { vendor } = await h.createKitchen({ name, vendor_type: 'fresh_produce', ...(ownerPhone ? { phone: ownerPhone } : {}) });
  await models.KitchenModuleState.create({ vendor_id: vendor._id, enabled: ['store'] });
  const token = signToken({ sub: String(vendor._id), role: 'vendor' });
  const product = ok(await h.api('POST', '/vendor/store/products', { token, body: { status: 'published', name: `${name} honey`, unit: 'piece', unit_amount: 1, price_rwf: 10000, stock: 50 } }), 201);
  return { vendor, token, product };
}

async function buy(shop, customerToken, referralCode) {
  ok(await h.api('POST', '/cart', { token: customerToken, body: { product_id: shop.product.id, quantity: 1 } }));
  return h.api('POST', '/orders/checkout', {
    token: customerToken,
    body: { service: 'grocery', fulfillment: 'pickup', ...h.MOBILE_MONEY, ...(referralCode ? { referral_code: referralCode } : {}) },
  });
}

async function collect(shop, orderId) {
  ok(await h.api('PATCH', `/vendor/store/orders/${orderId}/status`, { token: shop.token, body: { status: 'ready' } }));
  const code = (await models.Order.findById(orderId).select('+pickup_code').lean()).pickup_code;
  ok(await h.api('POST', `/vendor/orders/${orderId}/collect`, { token: shop.token, body: { pickup_code: code } }));
}

const registerBody = (name) => ({
  name,
  vendor_type: 'bakery',
  owner_name: 'Aline Uwase',
  description: 'Fresh bread made every day for our neighbours.',
  location: { address: 'KN 5 Rd', neighborhood: 'Kiyovu', latitude: -1.95, longitude: 30.06 },
  operating_hours: [{ day: 'monday', open_time: '08:00', close_time: '20:00' }],
  payment_information: { payout_method: 'bank_transfer', account_name: 'Aline', account_number: '000123456', bank_name: 'BK' },
  verification_documents: [{ label: 'ID', url: 'https://example.com/id.pdf' }],
});

before(async () => {
  await h.start();
  models = require('../../src/models');
  ({ signToken } = require('../../src/utils/jwt'));
  const { hashPassword } = require('../../src/utils/password');
  const email = `host-admin-${process.pid}@kitchenlink.test`;
  await models.Admin.create({ name: 'Host Admin', email, password_hash: await hashPassword('Admin-Password-2026!'), role: 'super_admin', status: 'active', is_active: true, two_factor_enabled: false, uses_default_password: false });
  adminToken = ok(await h.api('POST', '/admin/auth/login', { body: { email, password: 'Admin-Password-2026!' } })).token;
});
after(h.stop);

test('one phone number opens every account: customer, businesses and a new business, no other number', async () => {
  const mine = phone();
  await models.Customer.create({ name: 'Aline Uwase', phone_number: mine, is_verified: true });
  const { vendor: kitchen } = await h.createKitchen({ name: 'Aline Kitchen', phone: mine, owner_name: 'Aline Uwase' });

  // One sign-in as a customer: the business on the same phone is already there.
  const customer = await signIn(mine, 'customer', 'Aline Uwase');
  const me = ok(await h.api('GET', '/identity/me', { token: customer.token }));
  assert.deepEqual(me.workspaces.map((w) => w.type).sort(), ['customer', 'vendor']);
  assert.equal(me.workspaces.find((w) => w.type === 'customer').current, true);
  const kitchenSpace = me.workspaces.find((w) => w.type === 'vendor');
  assert.equal(kitchenSpace.name, 'Aline Kitchen');
  assert.equal(kitchenSpace.label, 'Restaurant');

  // Switch without a code: a kitchen session for that business.
  const switched = ok(await h.api('POST', `/identity/workspaces/${kitchenSpace.id}/switch`, { token: customer.token, body: {} }));
  assert.equal(switched.workspace.type, 'vendor');
  assert.equal(switched.vendor.id, String(kitchen._id));
  ok(await h.api('GET', '/vendor/auth/me', { token: switched.token }));
  const fromKitchen = ok(await h.api('GET', '/identity/me', { token: switched.token }));
  assert.equal(fromKitchen.workspaces.find((w) => w.type === 'vendor').current, true);
  // And back to the customer account.
  const back = ok(await h.api('POST', `/identity/workspaces/${me.workspaces.find((w) => w.type === 'customer').id}/switch`, { token: switched.token, body: {} }));
  assert.equal(back.customer.phone_number, mine);

  // A second business on the same phone (no new number), from the signed-in account.
  const added = ok(await h.api('POST', '/identity/businesses', { token: customer.token, body: registerBody('Aline Bakery') }), 201);
  assert.equal(added.vendor.name, 'Aline Bakery');
  assert.deepEqual(added.workspaces.filter((w) => w.type === 'vendor').map((w) => w.name).sort(), ['Aline Bakery', 'Aline Kitchen']);
  const bakery = await models.Vendor.findById(added.vendor.id).lean();
  assert.equal(bakery.phone, mine, 'the same phone');
  assert.equal(bakery.verification_status, 'pending', 'checked by an admin like any new business');
  // A stranger still cannot register a business on someone else's number.
  assert.equal((await h.api('POST', '/vendor/auth/register', { body: { ...registerBody('Not Mine'), phone: mine } })).status, 409);

  // Signing in as a business with that phone opens the first one; the switcher has both.
  await models.OtpCode.deleteMany({}); // a minute later (codes are 60 s apart)
  const asKitchen = await signIn(mine, 'vendor');
  assert.equal(asKitchen.vendor.id, String(kitchen._id));
  const list = ok(await h.api('GET', '/identity/me', { token: asKitchen.token })).workspaces;
  ok(await h.api('POST', `/identity/workspaces/${list.find((w) => w.name === 'Aline Bakery').id}/switch`, { token: asKitchen.token, body: {} }));

  // A wrong membership id is refused.
  const other = await h.createCustomer('Someone Else');
  const theirs = ok(await h.api('GET', '/identity/me', { token: other.token })).workspaces[0];
  assert.equal((await h.api('POST', `/identity/workspaces/${theirs.id}/switch`, { token: customer.token, body: {} })).status, 403);
});

test("a kitchen employee sees only their own accounts, never the owner's", async () => {
  const ownerPhone = phone();
  await models.Customer.create({ name: 'Owner Person', phone_number: ownerPhone, is_verified: true });
  const { vendor } = await h.createKitchen({ name: 'Owner Kitchen', phone: ownerPhone, owner_name: 'Owner Person' });
  const ownerToken = signToken({ sub: String(vendor._id), role: 'vendor' });
  await signIn(ownerPhone, 'customer', 'Owner Person'); // links the owner's identity

  const staffPhone = phone();
  const role = ok(await h.api('POST', '/vendor/roles', { token: ownerToken, body: { name: 'Waiter', permissions: ['orders.view'] } }), 201);
  ok(await h.api('POST', '/vendor/staff', { token: ownerToken, body: { name: 'Eric Waiter', phone: staffPhone, role_ids: [role.id] } }), 201);
  const staff = await signIn(staffPhone, 'vendor');
  const seen = ok(await h.api('GET', '/identity/me', { token: staff.token })).workspaces;
  assert.deepEqual(seen.map((w) => [w.type, w.role]), [['vendor', 'employee']]);
  assert.equal(seen[0].label, 'Restaurant · team');

  const ownerSpaces = await models.WorkspaceMembership.find({ workspace_type: 'customer' }).lean();
  for (const space of ownerSpaces) {
    assert.equal((await h.api('POST', `/identity/workspaces/${space._id}/switch`, { token: staff.token, body: {} })).status, 403);
  }
  // The owner cannot be added a business by an employee.
  assert.equal((await h.api('POST', '/identity/businesses', { token: staff.token, body: registerBody('Sneaky') })).status, 403);
});

test('hosts: approval, partnership, a shared 24-hour code, earnings on completed orders, events without codes, payout', async () => {
  const booksBefore = await unreconciled();
  const shop = await shopWithProduct('Gisozi Farm');
  const hostPhone = phone();
  await models.Customer.create({ name: 'Grace Host', phone_number: hostPhone, is_verified: true });
  const host = await signIn(hostPhone, 'customer');

  // Apply: pending, and nothing works until an admin approves.
  const applied = ok(await h.api('POST', '/host/apply', { token: host.token, body: { name: 'Grace Host', location: 'Kimironko', payout_details: { account_name: 'Grace', account_number: '0788000111' } } }), 201);
  assert.equal(applied.host.status, 'pending');
  assert.equal((await h.api('POST', `/host/partners/${shop.vendor._id}/request`, { token: host.token, body: { referral_type: 'percent', referral_amount: 10 } })).status, 403);
  const hostId = applied.host.id;
  assert.equal((await h.api('POST', `/admin/hosts/${hostId}/status`, { token: adminToken, body: { status: 'rejected' } })).status, 400, 'a reason is required');
  ok(await h.api('POST', `/admin/hosts/${hostId}/status`, { token: adminToken, body: { status: 'rejected', reason: 'Add your experience' } }));
  const again = ok(await h.api('POST', '/host/apply', { token: host.token, body: { name: 'Grace Host', experience: 'Five years of birthday parties' } }), 201);
  assert.equal(again.host.status, 'pending', 'a rejected host applies again');
  ok(await h.api('POST', `/admin/hosts/${hostId}/status`, { token: adminToken, body: { status: 'approved' } }));
  const spaces = ok(await h.api('GET', '/identity/me', { token: host.token }));
  assert.equal(spaces.host.status, 'approved');
  assert.ok(spaces.workspaces.some((w) => w.type === 'host' && w.status === 'approved'));
  const audit = await models.AdminActionLog.find({ target_type: 'host', target_id: hostId }).lean();
  assert.deepEqual(audit.map((a) => a.action), ['host.rejected', 'host.approved']);

  // Partnership: the host asks, the business accepts (both agree).
  const asked = ok(await h.api('POST', `/host/partners/${shop.vendor._id}/request`, { token: host.token, body: { referral_type: 'percent', referral_amount: 10 } }), 201).partnership;
  assert.equal(asked.status, 'pending_vendor');
  const vendorView = ok(await h.api('GET', '/vendor/host/partners', { token: shop.token })).partnerships[0];
  assert.equal(vendorView.host_name, 'Grace Host');
  ok(await h.api('POST', `/vendor/host/partners/${asked.id}/accept`, { token: shop.token, body: {} }));
  const active = ok(await h.api('GET', '/host/partners', { token: host.token })).partnerships[0];
  assert.equal(active.status, 'active');
  assert.equal(active.vendor_name, 'Gisozi Farm');

  // A code anyone can use for 24 hours; the host sees the whole code.
  const code = ok(await h.api('POST', '/host/referrals/generate', { token: host.token, body: { vendor_id: String(shop.vendor._id), partnership_id: active.id } }), 201);
  assert.match(code.code, /^[A-Z0-9]{10}$/);
  assert.equal(new Date(code.expires_at) - new Date(code.created_at), 24 * 60 * 60 * 1000);
  const listed = ok(await h.api('GET', '/host/referrals', { token: host.token })).codes[0];
  assert.equal(listed.code, code.code);
  assert.equal(listed.vendor_name, 'Gisozi Farm');

  // Two customers use it; the host is not there. Earnings wait for completion.
  const a = await h.createCustomer('Customer A');
  const b = await h.createCustomer('Customer B');
  const orderA = ok(await buy(shop, a.token, code.code.toLowerCase()));
  const orderB = ok(await buy(shop, b.token, code.code));
  assert.equal((await models.Order.findById(orderA.id).lean()).host_referral.referral_code_id.toString(), code.id, 'the referral is kept on the order');
  let earnings = ok(await h.api('GET', '/host/earnings', { token: host.token }));
  assert.equal(earnings.summary.pending_rwf, 2000, '10% of two 10,000 orders, pending');
  assert.equal(earnings.summary.available_rwf, 0);
  await collect(shop, orderA.id);
  // The business pays its host from what it earned: its net minus the host's share.
  const netA = (await models.Order.findById(orderA.id).lean()).vendor_payout_rwf;
  assert.equal(await balanceOf(shop.vendor._id), netA - 1000, 'the host share is taken from the business balance');
  earnings = ok(await h.api('GET', '/host/earnings', { token: host.token }));
  assert.equal(earnings.summary.available_rwf, 1000, 'completed order: withdrawable');
  assert.equal(earnings.summary.pending_rwf, 1000);
  assert.equal(earnings.earnings[0].business_name, 'Gisozi Farm');
  assert.equal((await models.HostReferralCode.findById(code.id).lean()).redemption_count, 2);

  // Wrong uses of a code.
  const err = async (token, value) => (await buy(shop, token, value)).body.error.code;
  assert.equal(await err(host.token, code.code), 'SELF_REFERRAL');
  assert.equal(await err((await h.createCustomer('C')).token, 'NOTACODE00'), 'REFERRAL_CODE_INVALID');
  const otherShop = await shopWithProduct('Nyamirambo Bakes');
  ok(await h.api('POST', '/cart', { token: (await h.createCustomer('D')).token, body: { product_id: otherShop.product.id, quantity: 1 } }));
  const e = await h.createCustomer('E');
  assert.equal((await buy(otherShop, e.token, code.code)).body.error.code, 'REFERRAL_CODE_RESTAURANT_MISMATCH');
  await models.HostReferralCode.updateOne({ _id: code.id }, { $set: { expires_at: new Date(Date.now() - 1000) } });
  assert.equal(await err((await h.createCustomer('F')).token, code.code), 'REFERRAL_CODE_EXPIRED');

  // An event pays the host without any code: a second host who never shares one.
  const eventPhone = phone();
  await models.Customer.create({ name: 'Eric Events', phone_number: eventPhone, is_verified: true });
  const eventHost = await signIn(eventPhone, 'customer');
  const eventHostId = ok(await h.api('POST', '/host/apply', { token: eventHost.token, body: { name: 'Eric Events' } }), 201).host.id;
  ok(await h.api('POST', `/admin/hosts/${eventHostId}/status`, { token: adminToken, body: { status: 'approved' } }));
  // This time the business invites, the host accepts.
  const invite = ok(await h.api('POST', `/vendor/host/partners/${eventHostId}/invite`, { token: shop.token, body: { referral_type: 'percent', referral_amount: 5, event_type: 'fixed', event_amount: 12000 } }), 201).partnership;
  assert.equal(invite.status, 'pending_host');
  ok(await h.api('POST', `/host/partners/${invite.id}/accept`, { token: eventHost.token, body: {} }));
  const proposed = ok(await h.api('POST', '/host/events', { token: eventHost.token, body: { vendor_id: String(shop.vendor._id), title: 'Friday tasting', scheduled_for: new Date(Date.now() + 86400000).toISOString(), expected_attendance: 25 } }), 201).event;
  ok(await h.api('POST', `/vendor/host/events/${proposed.id}/approve`, { token: shop.token, body: {} }));
  ok(await h.api('POST', `/vendor/host/events/${proposed.id}/complete`, { token: shop.token, body: { actual_attendance: 22 } }));
  assert.equal(ok(await h.api('GET', '/host/earnings', { token: eventHost.token })).summary.available_rwf, 0, 'not before the admin verifies');
  ok(await h.api('POST', `/admin/hosts/events/${proposed.id}/verify`, { token: adminToken, body: {} }));
  // The business has less than 12,000 on its balance: all of it goes to the host,
  // and the host waits for the rest.
  assert.equal(await balanceOf(shop.vendor._id), 0);
  let eventEarnings = ok(await h.api('GET', '/host/earnings', { token: eventHost.token }));
  assert.equal(eventEarnings.summary.available_rwf, 0, 'waiting for the business');
  assert.equal(eventEarnings.summary.awaiting_business_rwf, 12000);
  assert.equal(eventEarnings.earnings[0].waiting_for_business, true);
  const stillOwed = ok(await h.api('GET', '/vendor/host/earnings', { token: shop.token })).summary.owed_rwf;
  assert.equal(stillOwed, 12000 - (netA - 1000));
  // The next completed order pays the rest (and order B's host share first).
  await collect(shop, orderB.id);
  const netB = (await models.Order.findById(orderB.id).lean()).vendor_payout_rwf;
  assert.equal(await balanceOf(shop.vendor._id), netB - 1000 - stillOwed);
  eventEarnings = ok(await h.api('GET', '/host/earnings', { token: eventHost.token }));
  assert.equal(eventEarnings.summary.available_rwf, 12000);
  assert.equal(eventEarnings.earnings[0].source_type, 'event_hosting');
  assert.equal(await models.HostReferralCode.countDocuments({ host_id: eventHostId }), 0, 'no code was ever made');

  // The business sees referrals and events apart.
  const owed = ok(await h.api('GET', '/vendor/host/earnings', { token: shop.token }));
  assert.equal(owed.summary.referral_rwf, 2000);
  assert.equal(owed.summary.referral_count, 2);
  assert.equal(owed.summary.events_rwf, 12000);
  assert.equal(owed.summary.owed_rwf, 0);
  assert.equal(owed.summary.paid_from_balance_rwf, 14000);

  // Payout: the host asks, an admin pays; recorded in the audit log.
  const withdrawal = ok(await h.api('POST', '/host/withdrawals', { token: eventHost.token, body: { amount_rwf: 12000 } }), 201).withdrawal;
  assert.equal(ok(await h.api('GET', '/host/earnings', { token: eventHost.token })).summary.available_rwf, 0, 'reserved');
  ok(await h.api('POST', `/admin/host-withdrawals/${withdrawal.id}/status`, { token: adminToken, body: { status: 'completed', reference: 'MM-123' } }));
  assert.equal(ok(await h.api('GET', '/host/earnings', { token: eventHost.token })).summary.paid_rwf, 12000);
  assert.equal(await models.AdminActionLog.countDocuments({ action: 'host_withdrawal.completed' }), 1);

  // A refund after the host was paid: the host's next payout keeps it back,
  // and it goes back to the business.
  ok(await h.api('POST', '/host/withdrawals', { token: host.token, body: { amount_rwf: 2000 } }), 201);
  const graceWd = await models.HostWithdrawal.findOne({ host_id: hostId }).lean();
  ok(await h.api('POST', `/admin/host-withdrawals/${graceWd._id}/status`, { token: adminToken, body: { status: 'completed' } }));
  await require('../../src/services/referralService').reverseEarning('customer_referral', orderA.id, 'Order refunded');
  assert.equal(ok(await h.api('GET', '/host/earnings', { token: host.token })).summary.recovery_due_rwf, 1000);
  const code2 = ok(await h.api('POST', '/host/referrals/generate', { token: host.token, body: { vendor_id: String(shop.vendor._id), partnership_id: active.id } }), 201);
  for (const name of ['Customer G', 'Customer H']) {
    const buyer = await h.createCustomer(name);
    await collect(shop, ok(await buy(shop, buyer.token, code2.code)).id);
  }
  const graceNow = ok(await h.api('GET', '/host/earnings', { token: host.token })).summary;
  assert.equal(graceNow.available_rwf, 1000, '2,000 earned minus the 1,000 owed');
  const beforeRecovery = await balanceOf(shop.vendor._id);
  const kept = ok(await h.api('POST', '/host/withdrawals', { token: host.token, body: { amount_rwf: 1000 } }), 201).withdrawal;
  assert.equal(kept.recovery_rwf, 1000);
  ok(await h.api('POST', `/admin/host-withdrawals/${kept.id}/status`, { token: adminToken, body: { status: 'completed' } }));
  assert.equal(await balanceOf(shop.vendor._id), beforeRecovery + 1000, 'the business gets the refunded share back');
  assert.equal(ok(await h.api('GET', '/host/earnings', { token: host.token })).summary.recovery_due_rwf, 0);

  // Not a franc appears or disappears in the platform's books.
  assert.equal(await unreconciled(), booksBefore);

  // One host cannot see another's data: each sees only their own.
  assert.equal(ok(await h.api('GET', '/host/partners', { token: eventHost.token })).partnerships.length, 1);
  assert.equal(ok(await h.api('GET', '/host/referrals', { token: eventHost.token })).codes.length, 0);
});
