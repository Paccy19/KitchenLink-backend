// Admin approval on or off (Settings → Approvals, super admin).
// - On (as before): new businesses, hosts and taxi drivers wait for an admin.
// - Switching it off lets everything already waiting through, with the effects
//   of an approval, and new ones go straight through.
// - Switching it back on makes new ones wait again; approved ones stay approved.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let adminToken;
let plainAdminToken;
let counter = 0;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const phone = () => {
  counter += 1;
  return `+25079${String(process.pid % 10000).padStart(4, '0')}${String(counter).padStart(3, '0')}`;
};
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');

const registerBody = (name, ownerPhone) => ({
  name,
  vendor_type: 'bakery',
  owner_name: 'Aline Uwase',
  phone: ownerPhone,
  description: 'Fresh bread made every day for our neighbours.',
  location: { address: 'KN 5 Rd', neighborhood: 'Kiyovu', latitude: -1.95, longitude: 30.06 },
  operating_hours: [{ day: 'monday', open_time: '08:00', close_time: '20:00' }],
  payment_information: { payout_method: 'bank_transfer', account_name: 'Aline', account_number: '000123456', bank_name: 'BK' },
  verification_documents: [{ label: 'ID', url: 'https://example.com/id.pdf' }],
});

async function register(name) {
  const created = ok(await h.api('POST', '/vendor/auth/register', { body: registerBody(name, phone()) }), 201);
  return models.Vendor.findById(created.vendor.id).lean();
}

async function applyHost(name) {
  const c = await h.createCustomer(name);
  return ok(await h.api('POST', '/host/apply', { token: c.token, body: { name, location: 'Remera' } }), 201).host;
}

async function applyTaxi(name) {
  const c = await h.createCustomer(name);
  const form = new FormData();
  form.append('full_name', name);
  form.append('vehicle', JSON.stringify({ make: 'Toyota Corolla', colour: 'Silver', plate_number: `RAB ${100 + counter} C`, seats: 3 }));
  form.append('licence', new Blob([PDF], { type: 'application/pdf' }), 'licence.pdf');
  const res = await fetch(`${h.baseUrl()}/taxi/driver`, { method: 'POST', headers: { Authorization: `Bearer ${c.token}` }, body: form });
  assert.equal(res.status, 201, JSON.stringify(await res.clone().json()));
  return models.TaxiDriver.findOne({ customer_id: c.customer.id }).lean();
}

before(async () => {
  await h.start();
  models = require('../../src/models');
  require('../../src/config').services.taxiEnabled = true;
  const { hashPassword } = require('../../src/utils/password');
  for (const [email, role] of [[`approvals-super-${process.pid}@kitchenlink.test`, 'super_admin'], [`approvals-plain-${process.pid}@kitchenlink.test`, 'support_agent']]) {
    await models.Admin.create({ name: 'Approvals Admin', email, password_hash: await hashPassword('Admin-Password-2026!'), role, status: 'active', is_active: true, two_factor_enabled: false, uses_default_password: false });
  }
  adminToken = ok(await h.api('POST', '/admin/auth/login', { body: { email: `approvals-super-${process.pid}@kitchenlink.test`, password: 'Admin-Password-2026!' } })).token;
  plainAdminToken = ok(await h.api('POST', '/admin/auth/login', { body: { email: `approvals-plain-${process.pid}@kitchenlink.test`, password: 'Admin-Password-2026!' } })).token;
});
after(h.stop);

test('admin approval can be switched off and on, and nothing is left waiting while it is off', async () => {
  // On (tests start with it on): everything waits for an admin.
  assert.equal(ok(await h.api('GET', '/admin/settings/approvals', { token: adminToken })).required, true);
  const waitingShop = await register('Waiting Bakery');
  assert.equal(waitingShop.verification_status, 'pending');
  assert.equal(waitingShop.is_active, false);
  const waitingHost = await applyHost('Waiting Host');
  assert.equal(waitingHost.status, 'pending');
  const waitingTaxi = await applyTaxi('Waiting Driver');
  assert.equal(waitingTaxi.status, 'pending');

  // Only a super admin switches it; it must be a real true/false.
  assert.equal((await h.api('PUT', '/admin/settings/approvals', { token: plainAdminToken, body: { required: false } })).status, 403);
  assert.equal((await h.api('PUT', '/admin/settings/approvals', { token: adminToken, body: { required: 'no' } })).status, 400);

  // Off: what was waiting goes through, with the effects of an approval.
  const off = ok(await h.api('PUT', '/admin/settings/approvals', { token: adminToken, body: { required: false } }));
  assert.equal(off.required, false);
  assert.ok(off.released.businesses >= 1 && off.released.hosts >= 1 && off.released.taxi_drivers >= 1, JSON.stringify(off.released));
  const shop = await models.Vendor.findById(waitingShop._id).lean();
  assert.equal(shop.verification_status, 'approved');
  assert.equal(shop.is_active, true);
  assert.equal((await models.Host.findById(waitingHost.id).lean()).status, 'approved');
  assert.ok(await models.WorkspaceMembership.exists({ workspace_type: 'host', workspace_id: waitingHost.id, status: 'active' }), 'the host workspace opens');
  assert.equal((await models.TaxiDriver.findById(waitingTaxi._id).lean()).status, 'approved');
  assert.ok(await models.AdminActionLog.exists({ action: 'settings.approvals_off' }), 'the switch is in the admin log');

  // New ones go straight through while it is off.
  const newShop = await register('Open Bakery');
  assert.equal(newShop.verification_status, 'approved');
  assert.equal(newShop.is_active, true);
  assert.equal((await applyHost('Open Host')).status, 'approved');
  assert.equal((await applyTaxi('Open Driver')).status, 'approved');

  // Back on: new ones wait again; the approved ones stay approved.
  assert.equal(ok(await h.api('PUT', '/admin/settings/approvals', { token: adminToken, body: { required: true } })).required, true);
  assert.equal((await register('Later Bakery')).verification_status, 'pending');
  assert.equal((await applyHost('Later Host')).status, 'pending');
  assert.equal((await models.Vendor.findById(newShop._id).lean()).verification_status, 'approved');
});

test('while approval is off, a kitchen\'s type change goes through at once', async () => {
  const approvalSettingsService = require('../../src/services/approvalSettingsService');
  const vendorProfileService = require('../../src/services/vendorProfileService');
  const { vendor } = await h.createKitchen({ name: 'Turns Caterer', verification_status: 'approved' });
  approvalSettingsService.setForTests(false);
  try {
    const { vendor: shown } = await vendorProfileService.requestTypeChange(await models.Vendor.findById(vendor._id), { vendor_type: 'caterer', reason: 'We now cook for weddings' });
    assert.equal(shown.vendor_type, 'caterer');
    assert.equal(shown.vendor_type_request, null, 'nothing is left waiting');
    assert.equal((await models.Vendor.findById(vendor._id).lean()).vendor_type, 'caterer');
  } finally {
    approvalSettingsService.setForTests(true);
  }
});
