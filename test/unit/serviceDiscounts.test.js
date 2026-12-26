// Nearby Services discounts (Dec 26): a provider's discount on one service,
// a percentage or an amount off, optionally between two Rwanda dates. The one
// pricing engine applies it as a negative line; it never applies to a
// quotation, never takes an item below RWF 100, and stops when the platform
// switch is off.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { priceService, priceBooking, priceLabel, discountedFromPrice } = require('../../src/services/neighbour/servicePricing');
const { parseServiceConfig, parseDiscount } = require('../../src/services/neighbour/serviceConfig');

const configured = (body, extra = {}) => ({ name: 'Service', duration_minutes: body.duration_minutes ?? 30, ...extra, ...parseServiceConfig(body) });
const TODAY = '2026-12-26';
const on = { today: TODAY };

const wash = (discount) => configured({
  duration_minutes: 30,
  pricing: { model: 'VARIANT', price_rwf: 0 },
  option_groups: [{ name: 'Vehicle type', required: true, options: [{ name: 'Saloon', price_rwf: 5000 }, { name: 'SUV', price_rwf: 7000 }] }],
  add_ons: [{ name: 'Engine wash', price_rwf: 3000 }],
}, { discount });

test('a percentage comes off the whole item, as one negative line; the subtotal stays what it was', () => {
  const s = wash({ kind: 'percent', value: 20 });
  const suv = s.option_groups[0].options[1];
  const r = priceService(s, { options: { [s.option_groups[0].id]: suv.id }, add_ons: [s.add_ons[0].id] }, on);
  assert.equal(r.subtotal_rwf, 10000);
  assert.equal(r.discount_rwf, 2000);
  assert.equal(r.total_rwf, 8000);
  const line = r.lines.at(-1);
  assert.deepEqual([line.kind, line.amount_rwf, line.name, line.rule], ['discount', -2000, 'Discount 20%', 'percent']);
  assert.equal(r.lines.reduce((sum, l) => sum + l.amount_rwf, 0), r.total_rwf);
});

test('an amount off, with its own label; never below RWF 100', () => {
  const fixed = configured({ duration_minutes: 30, pricing: { model: 'FIXED', price_rwf: 3000 } }, { discount: { kind: 'amount', value: 500, label: 'Opening week' } });
  const r = priceService(fixed, {}, on);
  assert.equal(r.total_rwf, 2500);
  assert.equal(r.lines.at(-1).name, 'Opening week');
  const big = { ...fixed, discount: { kind: 'amount', value: 5000 } };
  assert.equal(priceService(big, {}, on).total_rwf, 100);
  assert.equal(priceService(big, {}, on).discount_rwf, 2900);
});

test('dates: only from starts_on to ends_on (Rwanda dates, both days included)', () => {
  const s = (d) => configured({ duration_minutes: 30, pricing: { model: 'FIXED', price_rwf: 4000 } }, { discount: { kind: 'percent', value: 25, ...d } });
  assert.equal(priceService(s({ starts_on: '2026-12-27' }), {}, on).total_rwf, 4000, 'not started yet');
  assert.equal(priceService(s({ ends_on: '2026-12-25' }), {}, on).total_rwf, 4000, 'already over');
  assert.equal(priceService(s({ starts_on: TODAY, ends_on: TODAY }), {}, on).total_rwf, 3000, 'runs today');
});

test('switched off by the platform, or a quotation: no discount', () => {
  const fixed = configured({ duration_minutes: 30, pricing: { model: 'FIXED', price_rwf: 4000 } }, { discount: { kind: 'percent', value: 25 } });
  assert.equal(priceService(fixed, {}, { ...on, discounts: false }).total_rwf, 4000);
  const quote = configured({ duration_minutes: 60, pricing: { model: 'QUOTATION', price_from_rwf: 20000 }, requirements: [{ label: 'Rooms?', kind: 'number', required: true }] }, { discount: { kind: 'percent', value: 25 } });
  const q = priceService(quote, {}, { ...on, strict: false });
  assert.equal(q.discount_rwf, 0);
  assert.equal(q.price_status, 'quote');
});

test('several services: each item has its own discount, the booking adds them up', () => {
  const a = configured({ duration_minutes: 30, pricing: { model: 'FIXED', price_rwf: 4000 } }, { discount: { kind: 'percent', value: 50 } });
  const b = configured({ duration_minutes: 30, pricing: { model: 'FIXED', price_rwf: 3000 } });
  const r = priceBooking([a, b], [{}, {}], on);
  assert.deepEqual([r.subtotal_rwf, r.discount_rwf, r.total_rwf], [7000, 2000, 5000]);
});

test('cards show the discounted price; without today\'s options, the regular one', () => {
  const s = wash({ kind: 'percent', value: 20 });
  assert.equal(priceLabel(s), 'From RWF 5,000');
  assert.equal(priceLabel(s, on), 'From RWF 4,000');
  assert.equal(discountedFromPrice(s, on), 4000);
  assert.equal(priceLabel(s, { ...on, discounts: false }), 'From RWF 5,000');
  const kg = configured({ duration_minutes: 60, pricing: { model: 'PER_UNIT', price_rwf: 1000, unit: 'kg', min_quantity: 2 } }, { discount: { kind: 'percent', value: 10 } });
  assert.equal(priceLabel(kg, on), 'RWF 900 per kg');
});

test('discounts are validated', () => {
  assert.equal(parseDiscount(null), null);
  assert.equal(parseDiscount({}), null);
  assert.deepEqual(parseDiscount({ kind: 'percent', value: 15, starts_on: '2026-12-26', ends_on: '2026-12-31', label: '  Holiday  ' }), { kind: 'percent', value: 15, starts_on: '2026-12-26', ends_on: '2026-12-31', label: 'Holiday' });
  assert.throws(() => parseDiscount({ kind: 'percent', value: 95 }), /1% to 90%/);
  assert.throws(() => parseDiscount({ kind: 'amount', value: 50 }), /100 to/);
  assert.throws(() => parseDiscount({ kind: 'half', value: 10 }), /percentage or an amount/);
  assert.throws(() => parseDiscount({ kind: 'percent', value: 10, starts_on: '2026-12-31', ends_on: '2026-12-01' }), /on or after/);
  assert.throws(() => parseDiscount({ kind: 'percent', value: 10, ends_on: '2026-02-30' }), /date again/);
  assert.throws(() => parseDiscount({ kind: 'percent', value: 10 }, { model: 'QUOTATION' }), /quotation has no discount/);
});
