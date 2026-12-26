'use strict';

/**
 * NEARBY SERVICES: prices shown also in another currency.
 *
 * Money stays RWF everywhere (bookings, payments, payouts). Super admins turn
 * on display currencies with a rate (`rwf_per_unit`: how many RWF one unit is
 * worth), and every RWF amount in a price label gets an approximate
 * equivalent, written here so every client shows the same text. Pure: no
 * database, unit-tested.
 */

// The currencies an admin may turn on: code → name and the symbol shown.
const KNOWN = {
  USD: { name: 'US dollar', symbol: '$' },
  EUR: { name: 'Euro', symbol: '€' },
  GBP: { name: 'British pound', symbol: '£' },
  KES: { name: 'Kenyan shilling', symbol: 'KSh ' },
  UGX: { name: 'Ugandan shilling', symbol: 'USh ' },
  TZS: { name: 'Tanzanian shilling', symbol: 'TSh ' },
  BIF: { name: 'Burundian franc', symbol: 'FBu ' },
  CDF: { name: 'Congolese franc', symbol: 'FC ' },
  ZAR: { name: 'South African rand', symbol: 'R ' },
  AED: { name: 'UAE dirham', symbol: 'AED ' },
  CNY: { name: 'Chinese yuan', symbol: 'CN¥' },
  INR: { name: 'Indian rupee', symbol: '₹' },
};
const MAX_CURRENCIES = 10;
const MAX_RATE = 1000000;

/** An amount in another currency, e.g. "$4.41", "€0.35", "KSh 512". */
function formatAmount(rwf, currency) {
  const known = KNOWN[currency.code];
  const value = Number(rwf || 0) / currency.rwf_per_unit;
  const decimals = value < 100 ? 2 : 0;
  const text = value.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  return `${known ? known.symbol : `${currency.code} `}${text}`;
}

/**
 * A price label with every "RWF n" replaced by "≈ <amount>":
 * "From RWF 5,000" → "From ≈ $3.45". Null when the label has no amount
 * ("Quotation") or the currency is unusable.
 */
function equivalentLabel(label, currency) {
  if (typeof label !== 'string' || !currency || !(currency.rwf_per_unit > 0)) return null;
  if (!/RWF [\d,]+/.test(label)) return null;
  return label.replace(/RWF ([\d,]+)/g, (_, n) => `≈ ${formatAmount(Number(n.replace(/,/g, '')), currency)}`);
}

/** code → equivalent label, for each active currency (empty object when none). */
function equivalents(label, currencies = []) {
  const out = {};
  for (const c of currencies) {
    const text = equivalentLabel(label, c);
    if (text) out[c.code] = text;
  }
  return out;
}

/** code → "≈ <amount>" for a plain RWF amount. */
function amountEquivalents(rwf, currencies = []) {
  return equivalents(`RWF ${Number(rwf || 0).toLocaleString('en-US')}`, currencies);
}

/** The currencies customers may pick (active ones, for clients). */
function publicCurrencies(currencies = []) {
  return currencies.filter((c) => c.active !== false).map((c) => ({
    code: c.code,
    name: KNOWN[c.code]?.name || c.code,
    symbol: (KNOWN[c.code]?.symbol || `${c.code} `).trim(),
    rwf_per_unit: c.rwf_per_unit,
    rate_label: `1 ${c.code} ≈ RWF ${Number(c.rwf_per_unit).toLocaleString('en-US', { maximumFractionDigits: 2 })}`,
    updated_at: c.updated_at || null,
  }));
}

/**
 * Checks what an admin sends: [{ code, rwf_per_unit, active }].
 * Returns { value } or { error: { field: message } }.
 */
function parseCurrencies(raw, previous = [], now = new Date()) {
  if (!Array.isArray(raw)) return { error: { currencies: 'Send a list of currencies.' } };
  if (raw.length > MAX_CURRENCIES) return { error: { currencies: `At most ${MAX_CURRENCIES} currencies.` } };
  const seen = new Set();
  const value = [];
  for (const [i, row] of raw.entries()) {
    const code = String(row?.code || '').trim().toUpperCase();
    if (!KNOWN[code]) return { error: { [`currencies.${i}.code`]: 'Choose a currency from the list.' } };
    if (seen.has(code)) return { error: { [`currencies.${i}.code`]: 'This currency is in the list twice.' } };
    seen.add(code);
    const rate = Number(row?.rwf_per_unit);
    if (!Number.isFinite(rate) || rate <= 0 || rate > MAX_RATE) return { error: { [`currencies.${i}.rwf_per_unit`]: 'Enter how many RWF one unit is worth.' } };
    const rounded = Math.round(rate * 10000) / 10000;
    const before = previous.find((p) => p.code === code);
    value.push({
      code,
      rwf_per_unit: rounded,
      active: row?.active !== false,
      updated_at: before && before.rwf_per_unit === rounded ? before.updated_at || now : now,
    });
  }
  return { value };
}

module.exports = { KNOWN, MAX_CURRENCIES, formatAmount, equivalentLabel, equivalents, amountEquivalents, publicCurrencies, parseCurrencies };
