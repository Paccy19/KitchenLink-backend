// Nearby Services, phase 2 (NEARBY_SERVICES_MENU.md, "Quotations and price changes"):
// - a QUOTATION service is requested (answers + a preferred time, nothing paid,
//   no time held), the provider answers with a price, a length and a validity,
//   the customer accepts (the time is checked and held, then paid) or either
//   side cancels;
// - after booking, a provider proposes a different total with a reason; nothing
//   changes until the customer approves: more is paid with mobile money, less
//   is refunded; the provider is paid only what is finally kept.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let adminToken;
let models;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const fails = (res, status, code) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  if (code) assert.equal(res.body.error.code, code);
  return res.body;
};
const ALL_WEEK = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: '06:00', close: '22:00' }));
const tomorrow = () => new Date(Date.now() + 2 * 3600000 + 86400000).toISOString().slice(0, 10);
const PLACE = { label: 'Kacyiru, KG 7 Ave', lat: -1.94, lng: 30.09 };

async function template(token, category, name) {
  const { templates } = ok(await h.api('GET', `/neighbour/services/templates?category=${category}`, { token }));
  const t = templates.find((x) => x.name === name);
  assert.ok(t, `${name} is a ${category} template`);
  return t;
}
async function slots(token, serviceId, query = '') {
  return ok(await h.api('GET', `/neighbour/services/${serviceId}/slots?date=${tomorrow()}${query}`, { token })).slots;
}
/** Answers for every question of a service (numbers, the first choice, yes, text). */
function answersFor(service) {
  return Object.fromEntries(service.requirements.map((r) => [r.id, r.kind === 'number' ? 120 : r.kind === 'choice' ? r.choices[0] : r.kind === 'yes_no' ? true : 'Second floor, ask at the gate']));
}

before(async () => {
  await h.start();
  models = require('../../src/models');
  const { hashPassword } = require('../../src/utils/password');
  const email = `quote-admin-${process.pid}@kitchenlink.test`;
  await models.Admin.create({ name: 'Quote Admin', email, password_hash: await hashPassword('Admin-Password-2026!'), role: 'super_admin', status: 'active', is_active: true, two_factor_enabled: false, uses_default_password: false });
  adminToken = ok(await h.api('POST', '/admin/auth/login', { body: { email, password: 'Admin-Password-2026!' } })).token;
});
after(h.stop);

test('a quotation: the customer asks, the provider prices it, the customer accepts and pays; the time is held only then', async () => {
  const p = await h.createCustomer('Office Cleaners Ltd');
  const c = await h.createCustomer('Office Manager');
  const office = ok(await h.api('POST', '/neighbour/services/from-template', { token: p.token, body: { template_id: (await template(p.token, 'home_cleaning', 'Office cleaning')).id, location: PLACE, hours: ALL_WEEK, status: 'active' } }), 201).service;

  // Booking it directly is refused: it has no price yet.
  const slot = (await slots(c.token, office.id))[0];
  fails(await h.api('POST', `/neighbour/services/${office.id}/bookings`, { token: c.token, body: { starts_at: slot.starts_at, phone: '0788123456', selection: { answers: answersFor(office) } } }), 409, 'QUOTE_REQUIRED');

  // The questions must be answered.
  fails(await h.api('POST', `/neighbour/services/${office.id}/quote-requests`, { token: c.token, body: { starts_at: slot.starts_at } }), 400);
  // A service with a price is booked, not quoted.
  const fixed = ok(await h.api('POST', '/neighbour/services', { token: p.token, body: { category: 'home_cleaning', name: 'Window wash', price_rwf: 5000, duration_minutes: 60, location: PLACE, hours: ALL_WEEK } }), 201).service;
  fails(await h.api('POST', `/neighbour/services/${fixed.id}/quote-requests`, { token: c.token, body: { starts_at: slot.starts_at } }), 400);
  // The provider cannot ask themselves.
  fails(await h.api('POST', `/neighbour/services/${office.id}/quote-requests`, { token: p.token, body: { starts_at: slot.starts_at, selection: { answers: answersFor(office) } } }), 400);

  const asked = ok(await h.api('POST', `/neighbour/services/${office.id}/quote-requests`, { token: c.token, body: { starts_at: slot.starts_at, note: 'Before 9 if possible', selection: { answers: answersFor(office) } } }), 201).booking;
  assert.equal(asked.status, 'quote_requested');
  assert.equal(asked.price_status, 'quote');
  assert.equal(asked.payment_status, 'unpaid');
  assert.equal(asked.price_rwf, 0);
  assert.equal(asked.can_accept_quote, false);
  assert.equal(asked.items[0].answers.length, office.requirements.length);
  assert.ok(asked.quote.requested_at);
  // Nothing is held: the time is still free for others.
  assert.ok((await slots(c.token, office.id)).some((s) => s.starts_at === slot.starts_at));
  // Admins can list quotations by their own statuses.
  const waiting = ok(await h.api('GET', `/admin/neighbour/service-bookings?status=quote_requested&q=${asked.reference}`, { token: adminToken })).items;
  assert.ok(waiting.some((x) => x.id === asked.id), 'listed under "Waiting for a price"');

  // Only the provider prices it, within limits.
  fails(await h.api('POST', `/neighbour/bookings/${asked.id}/quote`, { token: c.token, body: { price_rwf: 40000, duration_minutes: 180 } }), 404);
  fails(await h.api('POST', `/neighbour/bookings/${asked.id}/quote`, { token: p.token, body: { price_rwf: 50, duration_minutes: 180 } }), 400);
  fails(await h.api('POST', `/neighbour/bookings/${asked.id}/quote`, { token: p.token, body: { price_rwf: 40000, duration_minutes: 7 } }), 400);
  const providerView = ok(await h.api('GET', `/neighbour/bookings/${asked.id}`, { token: p.token })).booking;
  assert.equal(providerView.can_quote, true);
  const quoted = ok(await h.api('POST', `/neighbour/bookings/${asked.id}/quote`, { token: p.token, body: { price_rwf: 40000, duration_minutes: 180, message: 'Three cleaners, about 3 hours.', valid_days: 2 } })).booking;
  assert.equal(quoted.status, 'quoted');
  assert.equal(quoted.quote.price_rwf, 40000);
  assert.equal(quoted.quote.duration_minutes, 180);
  assert.equal(quoted.quote.message, 'Three cleaners, about 3 hours.');
  assert.ok(new Date(quoted.quote.valid_until).getTime() > Date.now() + 47 * 3600000);

  const customerView = ok(await h.api('GET', `/neighbour/bookings/${asked.id}`, { token: c.token })).booking;
  assert.equal(customerView.can_accept_quote, true);
  assert.equal(customerView.can_cancel, true);
  assert.ok((await h.api('GET', '/neighbour/bookings?when=upcoming', { token: c.token })).body.bookings.some((b) => b.id === asked.id), 'quotations are upcoming');

  // Accept: the 3-hour block is checked, held and paid (simulated in tests).
  fails(await h.api('POST', `/neighbour/bookings/${asked.id}/accept-quote`, { token: p.token, body: { phone: '0788123456' } }), 404);
  const accepted = ok(await h.api('POST', `/neighbour/bookings/${asked.id}/accept-quote`, { token: c.token, body: { phone: '0788123456' } }));
  assert.equal(accepted.booking.status, 'confirmed');
  assert.equal(accepted.booking.payment_status, 'paid');
  assert.equal(accepted.booking.price_rwf, 40000);
  assert.equal(accepted.booking.price_status, 'quoted');
  assert.equal(accepted.booking.duration_minutes, 180);
  assert.equal(accepted.booking.items[0].lines[0].amount_rwf, 40000);
  assert.ok(accepted.booking.confirmation_code);
  // Now the time is taken.
  assert.ok(!(await slots(c.token, office.id)).some((s) => s.starts_at === slot.starts_at));
  // It cannot be accepted twice.
  fails(await h.api('POST', `/neighbour/bookings/${asked.id}/accept-quote`, { token: c.token, body: { phone: '0788123456' } }), 409);
});

test('quotations can be cancelled by either side, run out, and are closed by the platform switch', async () => {
  const p = await h.createCustomer('Office Cleaners Two');
  const c = await h.createCustomer('Office Manager Two');
  const office = ok(await h.api('POST', '/neighbour/services/from-template', { token: p.token, body: { template_id: (await template(p.token, 'home_cleaning', 'Office cleaning')).id, location: PLACE, hours: ALL_WEEK, status: 'active' } }), 201).service;
  const free = await slots(c.token, office.id);
  const ask = async (i) => ok(await h.api('POST', `/neighbour/services/${office.id}/quote-requests`, { token: c.token, body: { starts_at: free[i].starts_at, selection: { answers: answersFor(office) } } }), 201).booking;

  // The provider declines.
  const a = await ask(0);
  const declined = ok(await h.api('POST', `/neighbour/bookings/${a.id}/cancel`, { token: p.token, body: { reason: 'Too far for us' } }));
  assert.equal(declined.booking.status, 'cancelled');
  assert.equal(declined.refund_rwf, 0);

  // The customer withdraws after the price came.
  const b = await ask(1);
  ok(await h.api('POST', `/neighbour/bookings/${b.id}/quote`, { token: p.token, body: { price_rwf: 30000, duration_minutes: 120 } }));
  assert.equal(ok(await h.api('POST', `/neighbour/bookings/${b.id}/cancel`, { token: c.token, body: {} })).booking.status, 'cancelled');

  // A quotation past its validity cannot be accepted any more.
  const d = await ask(2);
  ok(await h.api('POST', `/neighbour/bookings/${d.id}/quote`, { token: p.token, body: { price_rwf: 30000, duration_minutes: 120, valid_days: 1 } }));
  await models.NeighbourBooking.updateOne({ _id: d.id }, { $set: { 'quote.valid_until': new Date(Date.now() - 60000) } });
  fails(await h.api('POST', `/neighbour/bookings/${d.id}/accept-quote`, { token: c.token, body: { phone: '0788123456' } }), 409, 'QUOTE_EXPIRED');
  assert.equal(ok(await h.api('GET', `/neighbour/bookings/${d.id}`, { token: c.token })).booking.status, 'expired');

  // Switched off by a super admin: no new requests.
  ok(await h.api('PUT', '/admin/neighbour/service-settings', { token: adminToken, body: { quotations: false } }));
  fails(await h.api('POST', `/neighbour/services/${office.id}/quote-requests`, { token: c.token, body: { starts_at: free[3].starts_at, selection: { answers: answersFor(office) } } }), 403, 'QUOTATIONS_CLOSED');
  ok(await h.api('PUT', '/admin/neighbour/service-settings', { token: adminToken, body: { quotations: true } }));
});

test('a price change after booking: nothing changes until the customer approves; more is paid, less is refunded', async () => {
  const p = await h.createCustomer('Deep Cleaner');
  const c = await h.createCustomer('Big House Owner');
  const house = ok(await h.api('POST', '/neighbour/services', { token: p.token, body: { category: 'home_cleaning', name: 'Garden clean', price_rwf: 10000, duration_minutes: 60, location: PLACE, hours: ALL_WEEK } }), 201).service;
  const free = await slots(c.token, house.id);
  const book = async (i) => ok(await h.api('POST', `/neighbour/services/${house.id}/bookings`, { token: c.token, body: { starts_at: free[i].starts_at, phone: '0788123456' } }), 201).booking;

  // Up: the provider proposes, the customer approves and pays the difference.
  const up = await book(0);
  fails(await h.api('POST', `/neighbour/bookings/${up.id}/adjustments`, { token: c.token, body: { price_rwf: 15000, reason: 'Bigger garden' } }), 404);
  fails(await h.api('POST', `/neighbour/bookings/${up.id}/adjustments`, { token: p.token, body: { price_rwf: 15000 } }), 400);
  fails(await h.api('POST', `/neighbour/bookings/${up.id}/adjustments`, { token: p.token, body: { price_rwf: 10000, reason: 'Same' } }), 400);
  const proposed = ok(await h.api('POST', `/neighbour/bookings/${up.id}/adjustments`, { token: p.token, body: { price_rwf: 15000, reason: 'The garden is twice as big as described.' } }), 201).booking;
  assert.equal(proposed.price_rwf, 10000, 'nothing changes before the customer says yes');
  assert.equal(proposed.pending_adjustment.to_rwf, 15000);
  assert.equal(proposed.pending_adjustment.from_rwf, 10000);
  fails(await h.api('POST', `/neighbour/bookings/${up.id}/adjustments`, { token: p.token, body: { price_rwf: 16000, reason: 'Again' } }), 409, 'ADJUSTMENT_PENDING');
  // The job cannot be finished while the change waits.
  fails(await h.api('POST', `/neighbour/bookings/${up.id}/complete`, { token: c.token, body: {} }), 409, 'ADJUSTMENT_PENDING');
  const forProvider = ok(await h.api('GET', `/neighbour/bookings/${up.id}`, { token: p.token })).booking;
  assert.equal(forProvider.can_complete, false);
  assert.match(forProvider.complete_blocked, /change of price is waiting/, 'the provider is told why the code box waits');
  const forCustomer = ok(await h.api('GET', `/neighbour/bookings/${up.id}`, { token: c.token })).booking;
  assert.equal(forCustomer.can_answer_adjustment, true);
  fails(await h.api('POST', `/neighbour/bookings/${up.id}/adjustments/${proposed.pending_adjustment.id}/answer`, { token: p.token, body: { decision: 'accept' } }), 404);
  const paidMore = ok(await h.api('POST', `/neighbour/bookings/${up.id}/adjustments/${proposed.pending_adjustment.id}/answer`, { token: c.token, body: { decision: 'accept', phone: '0788123456' } }));
  assert.equal(paidMore.booking.price_rwf, 15000);
  assert.equal(paidMore.booking.paid_rwf, 15000);
  assert.equal(paidMore.booking.pending_adjustment, null);
  assert.equal(paidMore.booking.adjustments[0].status, 'accepted');
  assert.equal(paidMore.payment.payment_status, 'paid');
  const done = ok(await h.api('POST', `/neighbour/bookings/${up.id}/complete`, { token: c.token, body: {} })).booking;
  assert.equal(done.status, 'completed');
  const settledUp = await models.NeighbourBooking.findById(up.id).lean();
  assert.equal(settledUp.provider_earning_rwf + settledUp.platform_fee_rwf, 15000, 'the provider is paid on the new total');

  // Down: approved, the difference is refunded; at the end the provider is paid on what was kept.
  const down = await book(2);
  const lower = ok(await h.api('POST', `/neighbour/bookings/${down.id}/adjustments`, { token: p.token, body: { price_rwf: 6000, reason: 'Only half the garden needed work.' } }), 201).booking;
  const refunded = ok(await h.api('POST', `/neighbour/bookings/${down.id}/adjustments/${lower.pending_adjustment.id}/answer`, { token: c.token, body: { decision: 'accept' } })).booking;
  assert.equal(refunded.price_rwf, 6000);
  assert.equal(refunded.refunded_rwf, 4000);
  const refund = await models.Refund.findOne({ neighbour_booking_id: down.id }).lean();
  assert.equal(refund.amount_rwf, 4000);
  // The refund is sent: the booking stays paid and can still be finished.
  ok(await h.api('PATCH', `/admin/refunds/${refund._id}`, { token: adminToken, body: { status: 'completed', reference: 'RF-ADJ-1' } }));
  const stillPaid = ok(await h.api('GET', `/neighbour/bookings/${down.id}`, { token: c.token })).booking;
  assert.equal(stillPaid.payment_status, 'paid');
  ok(await h.api('POST', `/neighbour/bookings/${down.id}/complete`, { token: c.token, body: {} }));
  const settledDown = await models.NeighbourBooking.findById(down.id).lean();
  assert.equal(settledDown.provider_earning_rwf + settledDown.platform_fee_rwf, 6000);

  // Declined: the booking stays as it was; cancelling then refunds only what is held.
  const kept = await book(4);
  const ask = ok(await h.api('POST', `/neighbour/bookings/${kept.id}/adjustments`, { token: p.token, body: { price_rwf: 20000, reason: 'Extra trees.' } }), 201).booking;
  const no = ok(await h.api('POST', `/neighbour/bookings/${kept.id}/adjustments/${ask.pending_adjustment.id}/answer`, { token: c.token, body: { decision: 'decline' } })).booking;
  assert.equal(no.price_rwf, 10000);
  assert.equal(no.adjustments[0].status, 'declined');
  const cancelled = ok(await h.api('POST', `/neighbour/bookings/${kept.id}/cancel`, { token: c.token, body: {} }));
  assert.equal(cancelled.refund_rwf, 10000);
});
