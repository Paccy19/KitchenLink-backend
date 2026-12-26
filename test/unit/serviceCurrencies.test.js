// Prices also shown in another currency (NEARBY_SERVICES_MENU.md, "Other currencies").
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { formatAmount, equivalentLabel, equivalents, amountEquivalents, publicCurrencies, parseCurrencies } = require('../../src/services/neighbour/serviceCurrencies');

const USD = { code: 'USD', rwf_per_unit: 1450, active: true };
const KES = { code: 'KES', rwf_per_unit: 11.2, active: true };

test('amounts: two decimals under 100, whole numbers above, with the symbol', () => {
  assert.equal(formatAmount(8000, USD), '$5.52');
  assert.equal(formatAmount(500, USD), '$0.34');
  assert.equal(formatAmount(8000, KES), 'KSh 714');
  assert.equal(formatAmount(8000000, USD), '$5,517');
});

test('every RWF amount in a label gets its equivalent; labels without an amount get none', () => {
  assert.equal(equivalentLabel('RWF 8,000', USD), '≈ $5.52');
  assert.equal(equivalentLabel('From RWF 5,000', USD), 'From ≈ $3.45');
  assert.equal(equivalentLabel('RWF 2,000 per kg, RWF 500 off', USD), '≈ $1.38 per kg, ≈ $0.34 off');
  assert.equal(equivalentLabel('Quotation (from RWF 20,000)', USD), 'Quotation (from ≈ $13.79)');
  assert.equal(equivalentLabel('Quotation', USD), null);
  assert.equal(equivalentLabel('RWF 8,000', { code: 'USD', rwf_per_unit: 0 }), null);
  assert.deepEqual(equivalents('RWF 8,000', [USD, KES]), { USD: '≈ $5.52', KES: '≈ KSh 714' });
  assert.deepEqual(equivalents('RWF 8,000', []), {});
  assert.deepEqual(amountEquivalents(14500, [USD]), { USD: '≈ $10.00' });
});

test('only active currencies are offered to customers, with their rate', () => {
  const list = publicCurrencies([USD, { ...KES, active: false }]);
  assert.equal(list.length, 1);
  assert.deepEqual({ ...list[0], updated_at: undefined }, { code: 'USD', name: 'US dollar', symbol: '$', rwf_per_unit: 1450, rate_label: '1 USD ≈ RWF 1,450', updated_at: undefined });
});

test('what an admin sends is checked; a rate keeps its date until it changes', () => {
  const then = new Date('2026-12-01T00:00:00Z');
  const now = new Date('2026-12-26T00:00:00Z');
  const ok = parseCurrencies([{ code: 'usd', rwf_per_unit: '1450' }, { code: 'EUR', rwf_per_unit: 1580.5, active: false }], [{ code: 'USD', rwf_per_unit: 1450, updated_at: then }], now);
  assert.deepEqual(ok.value, [
    { code: 'USD', rwf_per_unit: 1450, active: true, updated_at: then },
    { code: 'EUR', rwf_per_unit: 1580.5, active: false, updated_at: now },
  ]);
  assert.equal(parseCurrencies([{ code: 'USD', rwf_per_unit: 1500 }], [{ code: 'USD', rwf_per_unit: 1450, updated_at: then }], now).value[0].updated_at, now);
  assert.ok(parseCurrencies('USD').error);
  assert.ok(parseCurrencies([{ code: 'XYZ', rwf_per_unit: 1 }]).error['currencies.0.code']);
  assert.ok(parseCurrencies([{ code: 'RWF', rwf_per_unit: 1 }]).error['currencies.0.code']);
  assert.ok(parseCurrencies([{ code: 'USD', rwf_per_unit: 1 }, { code: 'USD', rwf_per_unit: 2 }]).error['currencies.1.code']);
  assert.ok(parseCurrencies([{ code: 'USD', rwf_per_unit: 0 }]).error['currencies.0.rwf_per_unit']);
  assert.ok(parseCurrencies([{ code: 'USD', rwf_per_unit: 'abc' }]).error['currencies.0.rwf_per_unit']);
  assert.deepEqual(parseCurrencies([]).value, []);
});
