// Nearby Services menus (Dec 26): one pricing engine for every category and
// model. The server prices what the customer chose; totals sent by clients are
// never used. Configurations are validated and keep stable ids.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { priceService, priceBooking, fromPrice, priceLabel } = require('../../src/services/neighbour/servicePricing');
const { parseServiceConfig } = require('../../src/services/neighbour/serviceConfig');

const configured = (body, extra = {}) => ({ name: 'Service', duration_minutes: body.duration_minutes ?? 30, ...extra, ...parseServiceConfig(body) });

test('a service made before menus is FIXED at its price and length', () => {
  const old = { name: 'Haircut', price_rwf: 3000, duration_minutes: 30 };
  const r = priceService(old, {});
  assert.equal(r.subtotal_rwf, 3000);
  assert.equal(r.duration_minutes, 30);
  assert.equal(r.price_status, 'confirmed');
  assert.equal(priceLabel(old), 'RWF 3,000');
});

test('VARIANT: the vehicle type sets the price; a required choice must be made; unknown choices are refused', () => {
  const wash = configured({
    duration_minutes: 30,
    pricing: { model: 'VARIANT', price_rwf: 0 },
    option_groups: [{ name: 'Vehicle type', required: true, options: [{ name: 'Saloon', price_rwf: 5000 }, { name: 'SUV', price_rwf: 7000, duration_minutes: 15 }] }],
    add_ons: [{ name: 'Engine wash', price_rwf: 3000, duration_minutes: 20 }],
  });
  const g = wash.option_groups[0];
  const suv = g.options[1];
  assert.match(g.id, /^og_/);
  assert.match(suv.id, /^op_/);
  assert.throws(() => priceService(wash, {}), /Choose vehicle type/);
  const preview = priceService(wash, {}, { strict: false });
  assert.equal(preview.missing[0].field, `options.${g.id}`);
  const r = priceService(wash, { options: { [g.id]: suv.id }, add_ons: [wash.add_ons[0].id] });
  assert.equal(r.subtotal_rwf, 10000);
  assert.equal(r.duration_minutes, 65);
  assert.deepEqual(r.lines.map((l) => l.kind), ['base', 'option', 'add_on']);
  assert.throws(() => priceService(wash, { options: { [g.id]: 'op_nothere' } }), /not offered/);
  assert.throws(() => priceService(wash, { options: { [g.id]: [g.options[0].id, suv.id] } }), /choose one/);
  assert.equal(fromPrice(wash), 5000);
  assert.equal(priceLabel(wash), 'From RWF 5,000');
});

test('PER_UNIT laundry by the kg with garments priced per item and a minimum charge', () => {
  const laundry = configured({
    duration_minutes: 60,
    pricing: { model: 'PER_UNIT', price_rwf: 800, unit: 'kg', unit_label: 'kg', min_quantity: 1, max_quantity: 30, minimum_charge_rwf: 3000 },
    quantities: [{ name: 'Suits (dry clean)', price_rwf: 4000, max: 10 }, { name: 'Shirts ironed', price_rwf: 300, max: 40 }],
  });
  const [suits, shirts] = laundry.quantities;
  assert.equal(priceService(laundry, { quantity: 2 }).subtotal_rwf, 3000, 'below the minimum charge');
  const r = priceService(laundry, { quantity: 5, quantities: { [suits.id]: 1, [shirts.id]: 4 } });
  assert.equal(r.subtotal_rwf, 5 * 800 + 4000 + 4 * 300);
  assert.throws(() => priceService(laundry, { quantity: 31 }), /from 1 to 30/);
  assert.throws(() => priceService(laundry, { quantity: 2.5 }), /from 1 to 30/);
  assert.equal(priceLabel(laundry), 'RWF 800 per kg');
});

test('DURATION massage: the chosen length sets price and time', () => {
  const massage = configured({ pricing: { model: 'DURATION', durations: [{ minutes: 60, price_rwf: 20000 }, { minutes: 90, price_rwf: 28000 }] } }, { duration_minutes: 60 });
  const long = massage.pricing.durations[1];
  const r = priceService(massage, { duration_id: long.id });
  assert.equal(r.subtotal_rwf, 28000);
  assert.equal(r.duration_minutes, 90);
  assert.throws(() => priceService(massage, {}), /how long/);
  assert.equal(priceLabel(massage), 'From RWF 20,000');
});

test('STARTING_FROM cleaning: bedrooms beyond the included one cost extra, a dependent choice shows only when relevant, the price is an estimate', () => {
  const clean = configured({
    duration_minutes: 120,
    pricing: { model: 'STARTING_FROM', price_rwf: 15000 },
    option_groups: [
      { name: 'Property type', required: true, options: [{ name: 'Apartment', price_rwf: 0 }, { name: 'House', price_rwf: 5000 }] },
    ],
    quantities: [{ name: 'Bedrooms', unit: 'room', price_rwf: 3000, included: 1, min: 1, max: 10, minutes_per_unit: 30 }],
  });
  // A dependent group: garden size only for a house.
  const house = clean.option_groups[0].options[1];
  const withGarden = configured({
    duration_minutes: 120,
    pricing: { model: 'STARTING_FROM', price_rwf: 15000 },
    option_groups: [
      { id: clean.option_groups[0].id, name: 'Property type', required: true, options: clean.option_groups[0].options },
      { name: 'Garden', required: true, show_if: { group_id: clean.option_groups[0].id, option_ids: [house.id] }, options: [{ name: 'Small', price_rwf: 2000 }, { name: 'Large', price_rwf: 6000 }] },
    ],
    quantities: clean.quantities,
  });
  const [type, garden] = withGarden.option_groups;
  assert.equal(type.id, clean.option_groups[0].id, 'ids sent back are kept');
  const bedrooms = withGarden.quantities[0];
  const apartment = priceService(withGarden, { options: { [type.id]: type.options[0].id }, quantities: { [bedrooms.id]: 3 } });
  assert.equal(apartment.subtotal_rwf, 15000 + 2 * 3000, 'the garden is not asked for an apartment');
  assert.equal(apartment.price_status, 'estimated');
  assert.equal(apartment.duration_minutes, 120 + 90);
  assert.throws(() => priceService(withGarden, { options: { [type.id]: house.id } }), /Choose garden/);
  const big = priceService(withGarden, { options: { [type.id]: house.id, [garden.id]: garden.options[1].id } });
  assert.equal(big.subtotal_rwf, 15000 + 5000 + 6000);
});

test('PACKAGE and QUOTATION, and several services in one booking', () => {
  const pack = configured({ duration_minutes: 60, pricing: { model: 'PACKAGE', price_rwf: 9000, includes: ['Haircut', 'Beard trim', 'Hair wash'] } });
  assert.equal(priceService(pack, {}).subtotal_rwf, 9000);
  const quote = configured({
    duration_minutes: 180,
    pricing: { model: 'QUOTATION', price_from_rwf: 30000 },
    requirements: [{ label: 'How many square metres?', kind: 'number', required: true }, { label: 'Furnished?', kind: 'yes_no' }],
  });
  assert.throws(() => priceService(quote, {}), /square metres/);
  const q = priceService(quote, { answers: { [quote.requirements[0].id]: '120', [quote.requirements[1].id]: 'yes' } });
  assert.equal(q.price_status, 'quote');
  assert.equal(q.subtotal_rwf, 0);
  assert.deepEqual(q.answers.map((a) => a.value), [120, true]);
  assert.equal(priceLabel(quote), 'Quotation (from RWF 30,000)');

  const both = priceBooking([pack, { name: 'Shave', price_rwf: 2000, duration_minutes: 20 }], [{}, {}]);
  assert.equal(both.subtotal_rwf, 11000);
  assert.equal(both.duration_minutes, 80);
  assert.equal(both.price_status, 'confirmed');
});

test('configurations are validated', () => {
  assert.throws(() => parseServiceConfig({ pricing: { model: 'CHEAP' } }), /how the service is priced/);
  assert.throws(() => parseServiceConfig({ pricing: { model: 'FIXED', price_rwf: 50 }, duration_minutes: 30 }), /whole RWF from 100/);
  assert.throws(() => parseServiceConfig({ duration_minutes: 30, pricing: { model: 'PACKAGE', price_rwf: 9000 } }), /includes/);
  assert.throws(() => parseServiceConfig({ pricing: { model: 'DURATION' } }), /at least one length/);
  assert.throws(() => parseServiceConfig({ duration_minutes: 60, pricing: { model: 'QUOTATION' } }), /Ask at least one question/);
  assert.throws(() => parseServiceConfig({ option_groups: [{ name: 'Empty', options: [] }] }), /at least one option/);
  assert.throws(() => parseServiceConfig({ option_groups: [{ name: 'A', options: [{ name: 'x', price_rwf: 1.5 }] }] }), /whole RWF/);
  assert.throws(() => parseServiceConfig({ option_groups: [{ name: 'A', options: [{ name: 'x' }], show_if: { group_id: 'og_none', option_ids: ['op_none'] } }] }), /earlier choice/);
  assert.throws(() => parseServiceConfig({ requirements: [{ label: 'Pick', kind: 'choice', choices: ['one'] }] }), /at least two/);
  assert.throws(() => parseServiceConfig({ add_ons: new Array(21).fill({ name: 'x' }) }), /Up to 20/);
});
