// Car rental prices: the cheapest mix of the provider's own periods, the
// discount, extras and the deposit on its own line (rentalPricing.js).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { priceRental, rentalCharge, mileageCharge, fromLabel } = require('../../src/services/neighbour/rentalPricing');

const at = (h) => new Date(Date.UTC(2027, 0, 1) + h * 3600000).toISOString();
const car = (over = {}) => ({
  tariff: { hourly_rwf: 5000, daily_rwf: 30000, weekly_rwf: 150000, custom: [], discounts: [], min_hours: 2, ...(over.tariff || {}) },
  options: { self_drive: true, chauffeur: true, chauffeur_rwf_per_day: 10000, pickup: true, delivery: true, delivery_rwf: 5000, airport: false, mileage_km_per_day: 200, extra_km_rwf: 300, insurance: [], extras: [{ id: 'seat', name: 'Child seat', price_rwf: 2000, per: 'day' }, { id: 'wifi', name: 'Wi-Fi', price_rwf: 3000, per: 'rental' }], ...(over.options || {}) },
  deposit_rwf: 100000,
});

test('rentalCharge: hours, a day when cheaper, a week when cheaper', () => {
  assert.equal(rentalCharge(car().tariff, 3).amount_rwf, 15000);
  assert.equal(rentalCharge(car().tariff, 8).amount_rwf, 30000); // 8 h × 5000 = 40000 > one day
  assert.equal(rentalCharge(car().tariff, 26).amount_rwf, 40000); // a day + 2 h
  assert.equal(rentalCharge(car().tariff, 24 * 6).amount_rwf, 150000); // 6 days cost more than a week
  assert.equal(rentalCharge({}, 5), null);
  assert.match(rentalCharge(car().tariff, 26).label, /1 day × RWF 30,000 \+ 2 hours × RWF 5,000/);
});

test('rentalCharge: a custom period is used when it is cheaper', () => {
  const t = { daily_rwf: 30000, custom: [{ id: 'we', label: 'Weekend', hours: 48, price_rwf: 45000 }] };
  assert.equal(rentalCharge(t, 48).amount_rwf, 45000);
});

test('priceRental: lines, discount, extras and the deposit kept apart', () => {
  const v = car({ tariff: { discounts: [{ min_days: 3, percent: 10 }] } });
  const p = priceRental(v, { pickup_at: at(0), return_at: at(72), driver: 'chauffeur', handover: 'delivery', extras: ['seat', 'wifi'] });
  assert.deepEqual(p.errors, {});
  assert.equal(p.days, 3);
  assert.equal(p.rental_rwf, 90000 - 9000);
  assert.equal(p.extras_rwf, 30000 + 5000 + 6000 + 3000);
  assert.equal(p.charges_rwf, p.rental_rwf + p.extras_rwf);
  assert.equal(p.deposit_rwf, 100000);
  assert.equal(p.total_rwf, p.charges_rwf + 100000);
  assert.equal(p.included_km, 600);
});

test('priceRental: refuses what the vehicle does not offer and the minimum period', () => {
  const p = priceRental(car(), { pickup_at: at(0), return_at: at(1), handover: 'airport', extras: ['nope'] });
  assert.ok(p.errors.return_at);
  assert.ok(p.errors.handover);
  assert.ok(p.errors.extras);
  const req = car({ options: { insurance: [{ id: 'cdw', name: 'Collision cover', rwf_per_day: 4000, required: true }] } });
  const q = priceRental(req, { pickup_at: at(0), return_at: at(24) });
  assert.equal(q.insurance.id, 'cdw');
  assert.equal(q.extras_rwf, 4000);
});

test('mileageCharge and fromLabel', () => {
  assert.equal(mileageCharge({ included_km: 200, extra_km_rwf: 300 }, 1000, 1150), null);
  assert.equal(mileageCharge({ included_km: 200, extra_km_rwf: 300 }, 1000, 1250).amount_rwf, 15000);
  assert.equal(fromLabel(car().tariff), 'RWF 30,000 / day');
});
