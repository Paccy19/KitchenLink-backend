// My Neighbour → Nearby Services → Car Rental (CAR_RENTAL.md): a provider's
// fleet with per-vehicle tariffs, options and deposits; the customer prices,
// accepts the agreement, books and pays with the services' own payment; the
// car can't be double-booked (rentals, buffer, blocked periods); handover with
// the customer's code; return with extra charges from the deposit; the
// customer accepts or disputes and KitchenLink settles; the owner is paid the
// charges, the rest of the deposit goes back; the books balance.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers/testServer');

let models;
let ledger;
let adminToken;

const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const balanced = async (when) => assert.equal((await ledger.snapshot()).unreconciled_rwf, 0, `the books balance (${when})`);
const hoursFromNow = (h0) => new Date(Math.ceil((Date.now() + h0 * 3600000) / 3600000) * 3600000).toISOString();

async function person(name) {
  const c = await h.createCustomer(name);
  const me = ok(await h.api('GET', '/neighbour/me', { token: c.token })).profile;
  return { ...c, handle: me.handle };
}

const VEHICLE = {
  brand: 'Toyota', model: 'RAV4', year: 2021, category: 'suv', transmission: 'automatic', fuel: 'petrol', seats: 5, registration: 'RAD 123 A',
  location: { label: 'Kimihurura', lat: -1.95, lng: 30.09 },
  tariff: { hourly_rwf: 6000, daily_rwf: 40000, weekly_rwf: 220000, min_hours: 4, discounts: [{ min_days: 3, percent: 10 }] },
  options: {
    self_drive: true, chauffeur: true, chauffeur_rwf_per_day: 15000, pickup: true, delivery: true, delivery_rwf: 5000,
    mileage_km_per_day: 200, extra_km_rwf: 200,
    insurance: [{ name: 'Collision cover', rwf_per_day: 5000 }],
    extras: [{ name: 'Child seat', price_rwf: 2000, per: 'day' }],
  },
  deposit_rwf: 100000,
  buffer_minutes: 120,
  instant_booking: true,
};
const DRIVER = { name: 'Aline Uwase', licence_number: 'RW-12345', age: 30, licence_years: 5 };

async function fleet(over = {}) {
  const owner = await person('Jean Owner');
  ok(await h.api('PUT', '/neighbour/rentals/agreement', { token: owner.token, body: { terms: 'Return the car clean. No smoking.', requirements: { min_age: 23, licence_required: true, licence_years_min: 2 } } }));
  const vehicle = ok(await h.api('POST', '/neighbour/rentals/vehicles', { token: owner.token, body: { ...VEHICLE, ...over } }), 201).vehicle;
  return { owner, vehicle };
}
const book = (token, vehicleId, body = {}) => h.api('POST', `/neighbour/rentals/vehicles/${vehicleId}/bookings`, {
  token,
  body: { pickup_at: hoursFromNow(26), return_at: hoursFromNow(26 + 72), driver: 'self', handover: 'pickup', accept_agreement: true, driver_details: DRIVER, phone: '0788123456', ...body },
});

before(async () => {
  await h.start();
  models = require('../../src/models');
  ledger = require('../../src/services/platformLedgerService');
  const { hashPassword } = require('../../src/utils/password');
  const email = `rental-admin-${process.pid}@kitchenlink.test`;
  await models.Admin.create({ name: 'Rental Admin', email, password_hash: await hashPassword('Admin-Password-2026!'), role: 'super_admin', status: 'active', is_active: true, two_factor_enabled: false, uses_default_password: false });
  adminToken = ok(await h.api('POST', '/admin/auth/login', { body: { email, password: 'Admin-Password-2026!' } })).token;
});
after(h.stop);

test('a vehicle is validated, listed for customers, and only its owner changes it', async () => {
  const { owner, vehicle } = await fleet();
  const other = await person('Other Person');
  assert.equal((await h.api('POST', '/neighbour/rentals/vehicles', { token: owner.token, body: { ...VEHICLE, tariff: {} } })).status, 400, 'a price is needed');
  assert.equal((await h.api('POST', '/neighbour/rentals/vehicles', { token: owner.token, body: { ...VEHICLE, registration: '' } })).status, 400);
  assert.equal((await h.api('POST', '/neighbour/rentals/vehicles', { token: owner.token, body: { ...VEHICLE, options: { ...VEHICLE.options, self_drive: false, chauffeur: false } } })).status, 400);
  assert.equal(vehicle.title, 'Toyota RAV4 2021');
  assert.equal(vehicle.from_label, 'RWF 40,000 / day');
  assert.equal(vehicle.registration, 'RAD 123 A');
  assert.equal(vehicle.status, 'available');

  const found = ok(await h.api('GET', '/neighbour/rentals/vehicles?category=suv&seats_min=4&transmission=automatic', { token: other.token }));
  const card = found.vehicles.find((v) => v.id === vehicle.id);
  assert.ok(card, 'customers see the car');
  assert.equal(card.registration, undefined, 'the plate stays private');
  assert.equal(ok(await h.api('GET', '/neighbour/rentals/vehicles?category=van', { token: other.token })).vehicles.some((v) => v.id === vehicle.id), false);
  assert.equal(ok(await h.api('GET', '/neighbour/rentals/vehicles?price_max=30000', { token: other.token })).vehicles.some((v) => v.id === vehicle.id), false);
  assert.equal(ok(await h.api('GET', '/neighbour/rentals/vehicles', { token: owner.token })).vehicles.some((v) => v.id === vehicle.id), false, 'not my own car in browse');

  const detail = ok(await h.api('GET', `/neighbour/rentals/vehicles/${vehicle.id}`, { token: other.token }));
  assert.match(detail.agreement.terms, /No smoking/);
  assert.equal(detail.agreement.requirements.min_age, 23);
  assert.equal((await h.api('PUT', `/neighbour/rentals/vehicles/${vehicle.id}`, { token: other.token, body: { brand: 'Nope' } })).status, 404);
  const edited = ok(await h.api('PUT', `/neighbour/rentals/vehicles/${vehicle.id}`, { token: owner.token, body: { status: 'maintenance' } })).vehicle;
  assert.equal(edited.status, 'maintenance');
  assert.equal(edited.brand, 'Toyota', 'other fields are kept');
  assert.equal((await book(other.token, vehicle.id)).status, 409, 'a car in maintenance is not rented');

  const mine = ok(await h.api('GET', '/neighbour/rentals/mine', { token: owner.token }));
  assert.equal(mine.vehicles.length, 1);
  assert.equal(mine.agreement.requirements.licence_years_min, 2);
});

test('the price is the server\'s: cheapest periods, discount, extras, deposit apart', async () => {
  const { vehicle } = await fleet();
  const c = await person('Price Checker');
  const res = ok(await h.api('POST', `/neighbour/rentals/vehicles/${vehicle.id}/price`, {
    token: c.token,
    body: { pickup_at: hoursFromNow(26), return_at: hoursFromNow(26 + 72), driver: 'chauffeur', handover: 'delivery', insurance_id: detailIns(vehicle), extras: [vehicle.options.extras[0].id] },
  }));
  assert.equal(res.available, true);
  const p = res.price;
  assert.equal(p.days, 3);
  assert.equal(p.rental_rwf, 120000 - 12000);
  assert.equal(p.extras_rwf, 45000 + 5000 + 15000 + 6000);
  assert.equal(p.deposit_rwf, 100000);
  assert.equal(p.total_rwf, p.charges_rwf + 100000);
  assert.ok(p.lines.some((l) => l.kind === 'discount' && l.amount_rwf === -12000));
});
function detailIns(vehicle) {
  return vehicle.options.insurance[0].id;
}

test('instant booking: requirements, agreement, payment, no double booking, buffer and blocked periods', async () => {
  const { owner, vehicle } = await fleet();
  const a = await person('Aline Renter');
  const b = await person('Bosco Renter');
  assert.equal((await book(a.token, vehicle.id, { accept_agreement: false })).status, 400);
  assert.equal((await book(a.token, vehicle.id, { driver_details: { ...DRIVER, age: 20 } })).status, 400, 'too young for this owner');
  assert.equal((await book(a.token, vehicle.id, { driver_details: { ...DRIVER, licence_number: '' } })).status, 400);
  assert.equal((await book(a.token, vehicle.id, { return_at: hoursFromNow(28) })).status, 400, 'shorter than the minimum');
  assert.equal((await book(a.token, vehicle.id, { pickup_at: hoursFromNow(0) })).status, 400, 'too soon');
  assert.equal((await book(owner.token, vehicle.id)).status, 400, 'not your own car');

  const res = ok(await book(a.token, vehicle.id), 201);
  assert.equal(res.payment.payment_status, 'paid');
  const r = res.booking;
  assert.equal(r.kind, 'rental');
  assert.equal(r.status, 'confirmed');
  assert.equal(r.rental.deposit_rwf, 100000);
  assert.equal(r.price_rwf, r.rental.charges_rwf + 100000);
  assert.match(r.confirmation_code, /^\d{4}$/);
  assert.equal(r.rental.vehicle.registration, 'RAD 123 A', 'the plate is shown once confirmed');
  await balanced('rental paid');

  // The same car, overlapping times or inside the cleaning buffer: refused.
  assert.equal((await book(b.token, vehicle.id, { pickup_at: hoursFromNow(50), return_at: hoursFromNow(130) })).status, 409);
  assert.equal((await book(b.token, vehicle.id, { pickup_at: hoursFromNow(26 + 73), return_at: hoursFromNow(26 + 80) })).status, 409, 'inside the 2-hour buffer');
  const price = ok(await h.api('POST', `/neighbour/rentals/vehicles/${vehicle.id}/price`, { token: b.token, body: { pickup_at: hoursFromNow(60), return_at: hoursFromNow(70) } }));
  assert.equal(price.available, false);
  // After the buffer it is free.
  const later = ok(await book(b.token, vehicle.id, { pickup_at: hoursFromNow(26 + 74), return_at: hoursFromNow(26 + 80) }), 201).booking;
  assert.equal(later.status, 'confirmed');
  ok(await h.api('POST', `/neighbour/bookings/${later.id}/cancel`, { token: b.token }));

  // Blocked for maintenance: refused; a block over a rental is refused too.
  ok(await h.api('POST', `/neighbour/rentals/vehicles/${vehicle.id}/blocks`, { token: owner.token, body: { from: hoursFromNow(200), to: hoursFromNow(240), reason: 'maintenance', note: 'Service' } }), 201);
  assert.equal((await book(b.token, vehicle.id, { pickup_at: hoursFromNow(190), return_at: hoursFromNow(210) })).status, 409);
  assert.equal((await h.api('POST', `/neighbour/rentals/vehicles/${vehicle.id}/blocks`, { token: owner.token, body: { from: hoursFromNow(30), to: hoursFromNow(40) } })).status, 409);
  const detail = ok(await h.api('GET', `/neighbour/rentals/vehicles/${vehicle.id}`, { token: b.token }));
  assert.ok(detail.busy.some((x) => x.reason === 'booked'));
  assert.ok(detail.busy.some((x) => x.reason === 'maintenance'));
  // Search for those dates leaves the car out.
  const free = ok(await h.api('GET', `/neighbour/rentals/vehicles?pickup_at=${encodeURIComponent(hoursFromNow(30))}&return_at=${encodeURIComponent(hoursFromNow(40))}`, { token: b.token }));
  assert.equal(free.vehicles.some((v) => v.id === vehicle.id), false);
  // Service bookings and listings are untouched by rentals.
  assert.equal(ok(await h.api('GET', '/neighbour/bookings?kind=rental', { token: a.token })).bookings.length, 1);
  assert.equal(ok(await h.api('GET', '/neighbour/bookings?kind=service', { token: a.token })).bookings.length, 0);
  assert.equal((await h.api('POST', `/neighbour/bookings/${r.id}/complete`, { token: owner.token, body: { code: r.confirmation_code } })).status, 409, 'rentals finish by their return');
});

test('the full rental: handover with the code, return with charges, the customer accepts, the deposit comes back', async () => {
  const { owner, vehicle } = await fleet();
  const c = await person('Claire Renter');
  const r = ok(await book(c.token, vehicle.id), 201).booking;
  const charges = r.rental.charges_rwf;
  const own = ok(await h.api('GET', `/neighbour/bookings/${r.id}`, { token: owner.token })).booking;
  assert.equal(own.can_handover, true);
  assert.equal(own.confirmation_code, undefined, 'the owner never sees the code');

  ok(await h.api('POST', `/neighbour/rentals/bookings/${r.id}/photos?stage=pickup`, { token: owner.token, body: { image_base64: h.pngDataUri ? h.pngDataUri() : 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' } }), 201);
  assert.equal((await h.api('POST', `/neighbour/rentals/bookings/${r.id}/handover`, { token: owner.token, body: { code: '0000', mileage_km: 50000, fuel_level: 'full' } })).status, 400);
  const out = ok(await h.api('POST', `/neighbour/rentals/bookings/${r.id}/handover`, { token: owner.token, body: { code: r.confirmation_code, mileage_km: 50000, fuel_level: 'full', condition: 'Clean', damage: 'Small scratch rear bumper' } })).booking;
  assert.equal(out.status, 'active');
  assert.equal(out.rental.pickup.mileage_km, 50000);
  assert.equal(out.rental.pickup.photos.length, 1);
  assert.equal(out.can_return, true);
  assert.equal((await h.api('POST', `/neighbour/bookings/${r.id}/cancel`, { token: c.token })).status, 409, 'a car that is out is not cancelled');

  // 3 days × 200 km included; 700 km driven = 100 km × 200 extra, plus a cleaning fee.
  assert.equal((await h.api('POST', `/neighbour/rentals/bookings/${r.id}/return`, { token: owner.token, body: { mileage_km: 49000, fuel_level: 'half' } })).status, 400, 'mileage below pickup');
  assert.equal((await h.api('POST', `/neighbour/rentals/bookings/${r.id}/return`, { token: owner.token, body: { mileage_km: 50700, fuel_level: 'half', charges: [{ label: 'Big damage', amount_rwf: 500000 }] } })).status, 400, 'charges are at most the deposit');
  const back = ok(await h.api('POST', `/neighbour/rentals/bookings/${r.id}/return`, { token: owner.token, body: { mileage_km: 50700, fuel_level: 'half', condition: 'Muddy', charges: [{ label: 'Cleaning', amount_rwf: 10000 }] } })).booking;
  assert.equal(back.status, 'returned');
  assert.equal(back.rental.extra_charges_rwf, 30000);
  assert.ok(back.rental.extra_charges.some((x) => x.kind === 'mileage' && x.amount_rwf === 20000));
  const seen = ok(await h.api('GET', `/neighbour/bookings/${r.id}`, { token: c.token })).booking;
  assert.equal(seen.can_answer_charges, true);
  const done = ok(await h.api('POST', `/neighbour/rentals/bookings/${r.id}/charges`, { token: c.token, body: { decision: 'accept' } })).booking;
  assert.equal(done.status, 'completed');
  assert.equal(done.rental.deposit_refund_rwf, 70000);
  const fee = Math.round(((charges + 30000) * 10) / 100);
  assert.equal(ok(await h.api('GET', `/neighbour/bookings/${r.id}`, { token: owner.token })).booking.provider_earning_rwf, charges + 30000 - fee);
  const refund = await models.Refund.findOne({ neighbour_booking_id: r.id }).lean();
  assert.equal(refund.amount_rwf, 70000);
  const earnings = ok(await h.api('GET', '/neighbour/services/earnings', { token: owner.token }));
  assert.equal(earnings.balance_rwf, charges + 30000 - fee);
  await balanced('rental settled');
});

test('a request the owner accepts or declines; disputed charges settled by KitchenLink; no charges settles at once', async () => {
  const { owner, vehicle } = await fleet({ instant_booking: false, registration: 'RAE 555 B' });
  const c = await person('Dan Requester');
  const req = ok(await book(c.token, vehicle.id), 201).booking;
  assert.equal(req.status, 'requested');
  assert.equal(req.can_pay, false);
  assert.equal(req.rental.vehicle.registration, undefined, 'no plate before it is confirmed');
  assert.ok(req.expires_at);
  const accepted = ok(await h.api('POST', `/neighbour/rentals/bookings/${req.id}/accept`, { token: owner.token })).booking;
  assert.equal(accepted.status, 'pending_payment');
  assert.equal((await h.api('POST', `/neighbour/rentals/bookings/${req.id}/accept`, { token: c.token })).status, 404, 'only the owner accepts');
  const paid = ok(await h.api('POST', `/neighbour/bookings/${req.id}/pay`, { token: c.token, body: { phone: '0788123456' } }));
  assert.equal(paid.booking.status, 'confirmed');

  ok(await h.api('POST', `/neighbour/rentals/bookings/${req.id}/handover`, { token: owner.token, body: { code: paid.booking.confirmation_code, mileage_km: 1000, fuel_level: 'full' } }));
  ok(await h.api('POST', `/neighbour/rentals/bookings/${req.id}/return`, { token: owner.token, body: { mileage_km: 1100, fuel_level: 'full', charges: [{ label: 'Broken mirror', amount_rwf: 40000 }] } }));
  assert.equal((await h.api('POST', `/neighbour/rentals/bookings/${req.id}/charges`, { token: c.token, body: { decision: 'dispute', note: '' } })).status, 400);
  const disputed = ok(await h.api('POST', `/neighbour/rentals/bookings/${req.id}/charges`, { token: c.token, body: { decision: 'dispute', note: 'The mirror was already broken' } })).booking;
  assert.equal(disputed.rental.charges_status, 'disputed');
  const list = ok(await h.api('GET', '/admin/neighbour/service-bookings?kind=rental&disputed=true', { token: adminToken }));
  assert.ok(list.items.some((b) => b.id === req.id));
  assert.equal((await h.api('POST', `/admin/neighbour/rentals/bookings/${req.id}/resolve`, { token: adminToken, body: { charges_rwf: 50000, note: 'Too much' } })).status, 400);
  const resolved = ok(await h.api('POST', `/admin/neighbour/rentals/bookings/${req.id}/resolve`, { token: adminToken, body: { charges_rwf: 20000, note: 'Half: the pickup photos are unclear' } })).booking;
  assert.equal(resolved.status, 'completed');
  assert.equal(resolved.rental.deposit_refund_rwf, 80000);
  await balanced('dispute resolved');

  // Declined: nothing paid, the car is free again.
  const second = ok(await book(c.token, vehicle.id, { pickup_at: hoursFromNow(300), return_at: hoursFromNow(330) }), 201).booking;
  const declined = ok(await h.api('POST', `/neighbour/bookings/${second.id}/cancel`, { token: owner.token, body: { reason: 'Not available' } })).booking;
  assert.equal(declined.status, 'cancelled');
  const again = ok(await book(c.token, vehicle.id, { pickup_at: hoursFromNow(300), return_at: hoursFromNow(330) }), 201).booking;
  ok(await h.api('POST', `/neighbour/rentals/bookings/${again.id}/accept`, { token: owner.token }));
  const p2 = ok(await h.api('POST', `/neighbour/bookings/${again.id}/pay`, { token: c.token, body: { phone: '0788123456' } })).booking;
  ok(await h.api('POST', `/neighbour/rentals/bookings/${again.id}/handover`, { token: owner.token, body: { code: p2.confirmation_code, mileage_km: 2000, fuel_level: 'full' } }));
  const clean = ok(await h.api('POST', `/neighbour/rentals/bookings/${again.id}/return`, { token: owner.token, body: { mileage_km: 2100, fuel_level: 'full' } })).booking;
  assert.equal(clean.status, 'completed', 'no charges: finished at once');
  assert.equal(clean.rental.deposit_refund_rwf, 100000);
  await balanced('clean return');

  // A request not answered in time expires and frees the car.
  const third = ok(await book(c.token, vehicle.id, { pickup_at: hoursFromNow(400), return_at: hoursFromNow(430) }), 201).booking;
  await models.NeighbourBooking.updateOne({ _id: third.id }, { $set: { expires_at: new Date(Date.now() - 1000) } });
  assert.equal(ok(await h.api('GET', `/neighbour/bookings/${third.id}`, { token: c.token })).booking.status, 'expired');
});

test('late cancellation costs part of the rental charges, never the deposit', async () => {
  const { vehicle } = await fleet();
  const c = await person('Late Canceller');
  const r = ok(await book(c.token, vehicle.id), 201).booking;
  await models.NeighbourBooking.updateOne({ _id: r.id }, { $set: { starts_at: new Date(Date.now() + 20 * 60000) } });
  const view = ok(await h.api('GET', `/neighbour/bookings/${r.id}`, { token: c.token })).booking;
  assert.equal(view.cancellation_fee_rwf, Math.round(r.rental.charges_rwf / 2));
  const res = ok(await h.api('POST', `/neighbour/bookings/${r.id}/cancel`, { token: c.token }));
  assert.equal(res.refund_rwf, r.price_rwf - Math.round(r.rental.charges_rwf / 2));
  await balanced('late cancel');
});

test('admin: review switch, pause and activate, reports, and the car rental switch', async () => {
  ok(await h.api('PUT', '/admin/neighbour/service-settings', { token: adminToken, body: { car_rental_review: true } }));
  const { owner, vehicle } = await fleet({ registration: 'RAF 777 C' });
  const c = await person('Admin Watcher');
  assert.equal(vehicle.review.status, 'pending');
  assert.equal(ok(await h.api('GET', '/neighbour/rentals/vehicles', { token: c.token })).vehicles.some((v) => v.id === vehicle.id), false, 'waiting for review');
  const pending = ok(await h.api('GET', '/admin/neighbour/rentals/vehicles?review=pending', { token: adminToken }));
  assert.ok(pending.items.some((v) => v.id === vehicle.id && v.registration === 'RAF 777 C'));
  ok(await h.api('POST', `/admin/neighbour/rentals/vehicles/${vehicle.id}/review`, { token: adminToken, body: { decision: 'activate' } }));
  assert.ok(ok(await h.api('GET', '/neighbour/rentals/vehicles', { token: c.token })).vehicles.some((v) => v.id === vehicle.id));
  assert.equal((await h.api('POST', `/admin/neighbour/rentals/vehicles/${vehicle.id}/review`, { token: adminToken, body: { decision: 'pause' } })).status, 400, 'a reason is needed');
  ok(await h.api('POST', `/admin/neighbour/rentals/vehicles/${vehicle.id}/review`, { token: adminToken, body: { decision: 'pause', note: 'Photos do not match' } }));
  assert.equal((await book(c.token, vehicle.id)).status, 404);
  const mine = ok(await h.api('GET', '/neighbour/rentals/mine', { token: owner.token }));
  assert.equal(mine.vehicles[0].review.note, 'Photos do not match');
  ok(await h.api('PUT', '/admin/neighbour/service-settings', { token: adminToken, body: { car_rental_review: false } }));

  // Reporting a vehicle reaches the admin's reports with a copy of the car.
  ok(await h.api('POST', '/neighbour/reports', { token: c.token, body: { handle: owner.handle, vehicle_id: vehicle.id, reason: 'scam', details: 'Fake photos' } }), 201);
  const reports = ok(await h.api('GET', '/admin/neighbour/reports', { token: adminToken }));
  const list = reports.reports || reports.items;
  assert.ok(list.some((x) => x.message_snapshot?.kind === 'vehicle' || x.snapshot?.kind === 'vehicle' || JSON.stringify(x).includes('RAF 777 C')));

  // The switch off: no browsing, no listing; the categories say so.
  ok(await h.api('PUT', '/admin/neighbour/service-settings', { token: adminToken, body: { car_rental: false } }));
  assert.equal((await h.api('GET', '/neighbour/rentals/vehicles', { token: c.token })).status, 403);
  assert.equal((await h.api('POST', '/neighbour/rentals/vehicles', { token: owner.token, body: VEHICLE })).status, 403);
  assert.equal(ok(await h.api('GET', '/neighbour/services/categories', { token: c.token })).car_rental.enabled, false);
  ok(await h.api('PUT', '/admin/neighbour/service-settings', { token: adminToken, body: { car_rental: true } }));
  assert.equal(ok(await h.api('GET', '/neighbour/services/categories', { token: c.token })).car_rental.enabled, true);
});
