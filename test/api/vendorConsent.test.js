// A kitchen's vendor type and its nationwide events change only with the
// kitchen's consent: administrators propose or invite, the kitchen accepts or
// rejects, and only an acceptance changes anything. Direct admin calls are
// refused, even for the platform owner. Every step is recorded.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let signToken;
let adminToken;
let adminId;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const fails = (res, status, code) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  assert.equal(res.body?.error?.code, code, JSON.stringify(res.body));
  return res.body;
};
const ownerToken = (vendor) => signToken({ sub: String(vendor._id), role: 'vendor' });
const admin = (method, path, body) => h.api(method, `/admin${path}`, { token: adminToken, body });
const kitchen = (vendor, method, path, body) => h.api(method, `/vendor${path}`, { token: ownerToken(vendor), body });
const propose = (vendor, body) => admin('POST', `/vendors/${vendor._id}/consent-requests`, body);
const fresh = (vendor) => models.Vendor.findById(vendor._id).lean();
const nationwideOf = async (vendor) => ok(await kitchen(vendor, 'GET', '/nationwide')).nationwide;

before(async () => {
  await h.start();
  models = require('../../src/models');
  ({ signToken } = require('../../src/utils/jwt'));
  const { hashPassword } = require('../../src/utils/password');
  const email = `consent-admin-${process.pid}@kitchenlink.test`;
  // The platform owner: even every permission does not override a kitchen's consent.
  const record = await models.Admin.create({ name: 'Consent Owner', email, password_hash: await hashPassword('Admin-Password-2026!'), role: 'super_admin', status: 'active', is_active: true, two_factor_enabled: false, uses_default_password: false });
  adminId = String(record._id);
  adminToken = ok(await h.api('POST', '/admin/auth/login', { body: { email, password: 'Admin-Password-2026!' } })).token;
});
after(h.stop);

/** A kitchen registered after consent existed: nationwide not given. */
async function newKitchen(name, fields = {}) {
  const { vendor } = await h.createKitchen({ name, verification_status: 'approved', nationwide: { consent: { status: 'not_given' } }, ...fields });
  return vendor;
}

test('scenarios 1–3: a proposed type changes nothing until the kitchen accepts; a rejection keeps it', async () => {
  const vendor = await newKitchen('Type Kitchen');
  const { request } = ok(await propose(vendor, { kind: 'vendor_type', proposed_value: 'caterer', reason: 'You cater weddings every week' }), 201);
  assert.equal(request.status, 'pending');
  assert.equal(request.current_value, 'restaurant');
  assert.equal(request.proposed_value, 'caterer');
  assert.equal((await fresh(vendor)).vendor_type, 'restaurant', '1: the current type stays');

  // The kitchen sees it, with both values and the reason.
  const mine = ok(await kitchen(vendor, 'GET', '/consent-requests'));
  assert.equal(mine.pending.length, 1);
  assert.equal(mine.pending[0].current_label, 'Restaurant');
  assert.equal(mine.pending[0].reason, 'You cater weddings every week');

  const accepted = ok(await kitchen(vendor, 'POST', `/consent-requests/${request.id}/accept`, { note: 'Yes, that is us' }));
  assert.equal(accepted.request.status, 'accepted');
  assert.equal(accepted.vendor_type, 'caterer');
  assert.equal((await fresh(vendor)).vendor_type, 'caterer', '2: the accepted type is active');
  assert.deepEqual(accepted.request.result, { from: 'restaurant', to: 'caterer' });
  assert.equal(accepted.request.responded_by.type, 'vendor');
  // Becoming a Caterer no longer switches nationwide events on by itself.
  assert.equal((await nationwideOf(vendor)).enabled, false);

  const { request: second } = ok(await propose(vendor, { kind: 'vendor_type', proposed_value: 'bakery' }), 201);
  const rejected = ok(await kitchen(vendor, 'POST', `/consent-requests/${second.id}/reject`, { note: 'We do not bake' }));
  assert.equal(rejected.request.status, 'rejected');
  assert.equal((await fresh(vendor)).vendor_type, 'caterer', '3: the existing type stays');
  assert.deepEqual(rejected.request.result, { from: 'caterer', to: 'caterer' });
});

test('scenario 4: direct admin changes are refused through the API, even for the platform owner', async () => {
  const vendor = await newKitchen('Direct Kitchen');
  for (const status of ['approved', 'pending']) {
    await models.Vendor.updateOne({ _id: vendor._id }, { $set: { verification_status: status } });
    fails(await admin('PATCH', `/vendors/${vendor._id}/type`, { vendor_type: 'home_cook' }), 403, 'CONSENT_REQUIRED');
  }
  for (const enabled of [true, false, null]) {
    fails(await admin('PATCH', `/vendors/${vendor._id}/nationwide`, { enabled }), 403, 'CONSENT_REQUIRED');
  }
  const after = await fresh(vendor);
  assert.equal(after.vendor_type, 'restaurant');
  assert.equal(after.nationwide.admin_setting, null);
  assert.equal(after.nationwide.consent.status, 'not_given');
  // Consent can't be sent in a body either: unknown fields are ignored, values come from the database.
  ok(await propose(vendor, { kind: 'vendor_type', proposed_value: 'home_cook', status: 'accepted', vendor_id: String(vendor._id) }), 201);
  assert.equal((await fresh(vendor)).vendor_type, 'restaurant');
});

test('scenarios 5–8: nationwide events start only when the kitchen accepts, and stop when it withdraws', async () => {
  const vendor = await newKitchen('Events Kitchen', { vendor_type: 'caterer' });
  assert.equal((await nationwideOf(vendor)).enabled, false, 'a new Caterer is not switched on by type');

  fails(await propose(vendor, { kind: 'nationwide', proposed_value: false }), 400, 'VALIDATION_ERROR');
  const { request } = ok(await propose(vendor, { kind: 'nationwide', proposed_value: true, reason: 'Customers in Musanze ask for you' }), 201);
  assert.equal((await nationwideOf(vendor)).enabled, false, '5: still off while the invitation waits');

  const declined = ok(await kitchen(vendor, 'POST', `/consent-requests/${request.id}/reject`));
  assert.equal(declined.nationwide.enabled, false, '7: declining keeps it off');

  const { request: again } = ok(await propose(vendor, { kind: 'nationwide', proposed_value: true }), 201);
  const accepted = ok(await kitchen(vendor, 'POST', `/consent-requests/${again.id}/accept`));
  assert.equal(accepted.nationwide.enabled, true, '6: on after accepting');
  assert.equal(accepted.nationwide.consent.status, 'opted_in');
  assert.equal(accepted.nationwide.consent.request_id, again.id);
  // Customers see it on the kitchen's card.
  const { serializeVendorCard } = require('../../src/utils/serializers');
  assert.equal(serializeVendorCard(await fresh(vendor)).nationwide, true);
  fails(await propose(vendor, { kind: 'nationwide', proposed_value: true }), 409, 'ALREADY_OPTED_IN');

  const withdrawn = ok(await kitchen(vendor, 'POST', '/nationwide/withdraw', { note: 'Too far for our team' }));
  assert.equal(withdrawn.nationwide.enabled, false, '8: off after withdrawing');
  assert.equal(withdrawn.nationwide.consent.status, 'opted_out');
  assert.equal(withdrawn.request.origin, 'vendor');
  assert.equal(withdrawn.request.status, 'withdrawn');
  fails(await kitchen(vendor, 'POST', '/nationwide/withdraw'), 409, 'NOT_PARTICIPATING');
  // The history keeps every step, newest first.
  const history = ok(await kitchen(vendor, 'GET', '/consent-requests?kind=nationwide')).history;
  assert.deepEqual(history.map((r) => r.status), ['withdrawn', 'accepted', 'rejected']);
});

test('scenario 9: another kitchen can neither see nor answer a request', async () => {
  const mine = await newKitchen('Owner Kitchen');
  const other = await newKitchen('Other Kitchen');
  const { request } = ok(await propose(mine, { kind: 'vendor_type', proposed_value: 'home_cook' }), 201);
  fails(await kitchen(other, 'POST', `/consent-requests/${request.id}/accept`), 404, 'CONSENT_REQUEST_NOT_FOUND');
  fails(await kitchen(other, 'POST', `/consent-requests/${request.id}/reject`), 404, 'CONSENT_REQUEST_NOT_FOUND');
  assert.equal(ok(await kitchen(other, 'GET', '/consent-requests')).pending.length, 0);
  assert.equal((await fresh(mine)).vendor_type, 'restaurant');
  assert.equal((await models.VendorConsentRequest.findById(request.id).lean()).status, 'pending');
  // A staff member without the kitchen-settings permission cannot answer for the kitchen either.
  const { roles } = ok(await kitchen(mine, 'GET', '/roles'));
  const cashierRole = roles.find((r) => r.template_key === 'cashier').id;
  const cashier = ok(await kitchen(mine, 'POST', '/staff', { name: 'Cashier', phone: '0788691001', role_ids: [cashierRole] }), 201);
  const cashierToken = signToken({ sub: String(mine._id), role: 'vendor', staff_id: cashier.id });
  const refused = await h.api('POST', `/vendor/consent-requests/${request.id}/accept`, { token: cashierToken });
  assert.equal(refused.status, 403);
  assert.equal((await fresh(mine)).vendor_type, 'restaurant');
});

test('scenario 10: one open request per kitchen and setting; answered twice is refused; parallel answers apply once', async () => {
  const vendor = await newKitchen('Busy Kitchen');
  const { request } = ok(await propose(vendor, { kind: 'vendor_type', proposed_value: 'home_cook' }), 201);
  fails(await propose(vendor, { kind: 'vendor_type', proposed_value: 'cafe' }), 409, 'CONSENT_REQUEST_PENDING');
  // Another setting can be asked at the same time.
  ok(await propose(vendor, { kind: 'nationwide', proposed_value: true }), 201);
  // Two proposals at the same moment: the database keeps one.
  const twin = await newKitchen('Twin Kitchen');
  const both = await Promise.all([propose(twin, { kind: 'vendor_type', proposed_value: 'cafe' }), propose(twin, { kind: 'vendor_type', proposed_value: 'home_cook' })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 409]);

  // Accept and reject at the same moment: exactly one wins.
  const answers = await Promise.all([
    kitchen(vendor, 'POST', `/consent-requests/${request.id}/accept`),
    kitchen(vendor, 'POST', `/consent-requests/${request.id}/reject`),
    kitchen(vendor, 'POST', `/consent-requests/${request.id}/accept`),
  ]);
  assert.equal(answers.filter((r) => r.status === 200).length, 1, JSON.stringify(answers.map((r) => r.body)));
  assert.ok(answers.filter((r) => r.status !== 200).every((r) => r.status === 409 && r.body.error.code === 'CONSENT_REQUEST_CLOSED'));
  const stored = await models.VendorConsentRequest.findById(request.id).lean();
  assert.equal(stored.events.filter((e) => e.action === 'accepted' || e.action === 'rejected').length, 1);
  assert.equal((await fresh(vendor)).vendor_type, stored.status === 'accepted' ? 'home_cook' : 'restaurant');
  fails(await kitchen(vendor, 'POST', `/consent-requests/${request.id}/accept`), 409, 'CONSENT_REQUEST_CLOSED');

  // A new request can be made once the last one is answered.
  ok(await propose(vendor, { kind: 'vendor_type', proposed_value: 'cafe' }), 201);
});

test('scenario 11: an expired request cannot be accepted; a withdrawn or outdated one neither', async () => {
  const vendor = await newKitchen('Late Kitchen');
  const { request } = ok(await propose(vendor, { kind: 'vendor_type', proposed_value: 'home_cook', expires_in_days: 1 }), 201);
  await models.VendorConsentRequest.updateOne({ _id: request.id }, { $set: { expires_at: new Date(Date.now() - 1000) } });
  fails(await kitchen(vendor, 'POST', `/consent-requests/${request.id}/accept`), 409, 'CONSENT_REQUEST_EXPIRED');
  assert.equal((await fresh(vendor)).vendor_type, 'restaurant');
  const stored = await models.VendorConsentRequest.findById(request.id).lean();
  assert.equal(stored.status, 'expired');
  assert.equal(stored.closed_reason, 'time_limit');
  fails(await propose(vendor, { kind: 'vendor_type', proposed_value: 'home_cook', expires_in_days: 90 }), 400, 'VALIDATION_ERROR');

  // Withdrawn by the administrator.
  const { request: taken } = ok(await propose(vendor, { kind: 'vendor_type', proposed_value: 'home_cook' }), 201);
  ok(await admin('POST', `/consent-requests/${taken.id}/withdraw`, { note: 'Sent by mistake' }));
  fails(await kitchen(vendor, 'POST', `/consent-requests/${taken.id}/accept`), 409, 'CONSENT_REQUEST_CLOSED');
  fails(await admin('POST', `/consent-requests/${taken.id}/withdraw`), 409, 'CONSENT_REQUEST_CLOSED');

  // Outdated: the type changed another way (the kitchen's own request, approved) before the answer.
  const { request: old } = ok(await propose(vendor, { kind: 'vendor_type', proposed_value: 'home_cook' }), 201);
  await models.Vendor.updateOne({ _id: vendor._id }, { $set: { vendor_type: 'cafe' } });
  fails(await kitchen(vendor, 'POST', `/consent-requests/${old.id}/accept`), 409, 'CONSENT_REQUEST_OUTDATED');
  assert.equal((await fresh(vendor)).vendor_type, 'cafe');
  // The kitchen's own request still works the existing way, and closes the admin's open proposal.
  const { request: open } = ok(await propose(vendor, { kind: 'vendor_type', proposed_value: 'home_cook' }), 201);
  fails(await admin('POST', `/vendors/${vendor._id}/consent-requests`, { kind: 'vendor_type', proposed_value: 'bakery' }), 409, 'CONSENT_REQUEST_PENDING');
  ok(await kitchen(vendor, 'POST', '/profile/type-request', { vendor_type: 'restaurant', reason: 'Back to a restaurant' }));
  ok(await admin('PATCH', `/vendors/${vendor._id}/type`, { decision: 'approve' }));
  assert.equal((await fresh(vendor)).vendor_type, 'restaurant');
  const closed = await models.VendorConsentRequest.findById(open.id).lean();
  assert.equal(closed.status, 'expired');
  assert.equal(closed.closed_reason, 'outdated');
});

test('scenario 12: notifications and audit records follow every step', async () => {
  const vendor = await newKitchen('Told Kitchen');
  const { request } = ok(await propose(vendor, { kind: 'nationwide', proposed_value: true, reason: 'Big wedding season' }), 201);
  await new Promise((resolve) => setTimeout(resolve, 200)); // notifications are sent in the background
  const told = ok(await kitchen(vendor, 'GET', '/notifications'));
  const invite = told.notifications.find((n) => n.data?.consent_request_id === request.id);
  assert.ok(invite, 'the kitchen is told (its notifications: the bell and Inbox)');
  assert.equal(invite.title, 'Invitation: nationwide events');
  assert.equal(invite.data.link, '/vendor-dashboard/big-events');
  assert.ok(told.unread_count >= 1);

  ok(await kitchen(vendor, 'POST', `/consent-requests/${request.id}/accept`, { note: 'Happy to' }));
  await new Promise((resolve) => setTimeout(resolve, 200));
  const feed = ok(await admin('GET', '/notifications?limit=50'));
  const answer = feed.notifications.find((n) => n.data?.consent_request_id === request.id);
  assert.ok(answer, 'the administrators are told');
  assert.equal(answer.type, 'vendor_consent');
  assert.equal(answer.data.decision, 'accept');
  assert.equal(answer.data.requested_by, adminId, 'naming the administrator who asked');

  // The record: who asked, what, who answered, when, before and after.
  const record = await models.VendorConsentRequest.findById(request.id).lean();
  assert.equal(record.requested_by.id, adminId);
  assert.equal(record.responded_by.type, 'vendor');
  assert.ok(record.responded_at);
  assert.deepEqual(record.result, { from: false, to: true });
  assert.deepEqual(record.events.map((e) => e.action), ['requested', 'accepted']);
  const logged = await models.AdminActionLog.find({ target_id: String(vendor._id) }).lean();
  assert.ok(logged.some((l) => l.action === 'vendor.nationwide_invited' && l.metadata.consent_request_id === request.id));

  // The administrators' view: current, proposed and approved apart.
  const list = ok(await admin('GET', `/vendors/${vendor._id}/consent-requests`));
  assert.equal(list.requests[0].status, 'accepted');
  assert.equal(list.requests[0].responded_by.name, record.responded_by.name);
  const detail = ok(await admin('GET', `/vendors/${vendor._id}`));
  assert.equal(detail.vendor.nationwide.enabled, true);
  assert.equal(detail.vendor.nationwide.consent.status, 'opted_in');
  // A new request does not overwrite the old record.
  ok(await kitchen(vendor, 'POST', '/nationwide/withdraw'));
  assert.equal((await models.VendorConsentRequest.findById(request.id).lean()).status, 'accepted');
  assert.equal(await models.VendorConsentRequest.countDocuments({ vendor_id: vendor._id }), 2);
});

test('scenario 13 and existing kitchens: nobody is switched off silently; orders stay as they were', async () => {
  const recordNationwideConsent = require('../../src/scripts/recordNationwideConsent');
  const mongoose = require('mongoose');
  // Kitchens from before consent existed: no consent recorded.
  const { vendor: caterer } = await h.createKitchen({ name: 'Old Caterer', vendor_type: 'caterer', verification_status: 'approved' });
  const { vendor: switched } = await h.createKitchen({ name: 'Switched On', vendor_type: 'restaurant', verification_status: 'approved', nationwide: { admin_setting: true } });
  const { vendor: plain } = await h.createKitchen({ name: 'Plain Kitchen', vendor_type: 'restaurant', verification_status: 'approved' });
  // A nationwide order the caterer already took (stored as placed).
  const orderId = new mongoose.Types.ObjectId();
  await models.Order.collection.insertOne({ _id: orderId, vendor_id: caterer._id, order_number: 'KL-NW-1', status: 'confirmed', fulfillment: 'vendor_delivery', delivery_distance_km: 140, delivery_fee_rwf: 47000, total_rwf: 347000, created_at: new Date() });
  const orderBefore = await models.Order.collection.findOne({ _id: orderId });

  const counts = await recordNationwideConsent(mongoose.connection.db, { log: () => {} });
  assert.ok(counts.legacy_unconfirmed >= 2);
  assert.equal((await fresh(caterer)).nationwide.consent.status, 'legacy_unconfirmed');
  assert.equal((await fresh(switched)).nationwide.consent.status, 'legacy_unconfirmed');
  assert.equal((await fresh(plain)).nationwide.consent.status, 'not_given');
  assert.deepEqual(await recordNationwideConsent(mongoose.connection.db, { log: () => {} }), { legacy_unconfirmed: 0, not_given: 0 }, 'safe to run again');

  // Still on, flagged for review rather than assumed agreed.
  const state = await nationwideOf(caterer);
  assert.equal(state.enabled, true);
  assert.equal(state.consent.needs_review, true);
  const review = ok(await admin('GET', '/consent-requests')).needs_review.map((r) => r.vendor_id);
  assert.ok(review.includes(String(caterer._id)) && review.includes(String(switched._id)));
  assert.ok(!review.includes(String(plain._id)));

  // A type change no longer switches it off (or on) by itself.
  const { request: typeChange } = ok(await propose(caterer, { kind: 'vendor_type', proposed_value: 'restaurant' }), 201);
  ok(await kitchen(caterer, 'POST', `/consent-requests/${typeChange.id}/accept`));
  assert.equal((await nationwideOf(caterer)).enabled, true);

  // Asked to confirm: confirming makes it the kitchen's own choice; declining stops it.
  const { request: confirm } = ok(await propose(caterer, { kind: 'nationwide', proposed_value: true }), 201);
  assert.equal(confirm.current_value, true);
  ok(await kitchen(caterer, 'POST', `/consent-requests/${confirm.id}/accept`));
  assert.equal((await nationwideOf(caterer)).consent.status, 'opted_in');
  const { request: confirm2 } = ok(await propose(switched, { kind: 'nationwide', proposed_value: true }), 201);
  const declined = ok(await kitchen(switched, 'POST', `/consent-requests/${confirm2.id}/reject`));
  assert.equal(declined.nationwide.enabled, false);
  assert.deepEqual(declined.request.result, { from: true, to: false });

  // Withdrawing and changing the type left the order exactly as it was.
  ok(await kitchen(caterer, 'POST', '/nationwide/withdraw'));
  assert.deepEqual(await models.Order.collection.findOne({ _id: orderId }), orderBefore);
  // Other kitchen data (name, location, categories) untouched by nationwide answers.
  const after = await fresh(switched);
  assert.equal(after.name, 'Switched On');
  assert.equal(after.vendor_type, 'restaurant');
});

test('a kitchen registered from now on starts without nationwide events, whatever its type', async () => {
  const res = await h.api('POST', '/vendor/auth/register', {
    body: {
      name: 'Registered Caterer',
      vendor_type: 'caterer',
      owner_name: 'Aline Uwase',
      phone: `073${String(process.pid % 10000).padStart(4, '0')}901`,
      description: 'Weddings and office events across Kigali.',
      location: { address: 'KN 5 Rd', neighborhood: 'Kiyovu', latitude: -1.95, longitude: 30.06 },
      operating_hours: [{ day: 'monday', open_time: '08:00', close_time: '20:00' }],
      payment_information: { payout_method: 'bank_transfer', account_name: 'Aline', account_number: '000123456', bank_name: 'BK' },
      verification_documents: [{ label: 'ID', url: 'https://example.com/id.pdf' }],
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const vendor = await models.Vendor.findOne({ name: 'Registered Caterer' }).lean();
  assert.equal(vendor.nationwide.consent.status, 'not_given');
  const state = await nationwideOf(vendor);
  assert.equal(state.enabled, false);
  assert.equal(state.by_type, true, 'Caterers are still suggested for it');
});
