const ApiError = require('../../utils/ApiError');

/**
 * NEARBY SERVICES pricing engine: ONE pure function for every category and
 * pricing model. Given a service's stored configuration and what a customer
 * chose, it returns the priced lines, the subtotal, how long it takes and how
 * firm the price is. Clients never send totals; bookings store these lines.
 *
 * A service without `pricing` (made before menus existed) is FIXED at its
 * `price_rwf` and `duration_minutes`.
 *
 * selection = {
 *   options:    { [group_id]: option_id | [option_id] },
 *   add_ons:    { [add_on_id]: quantity } | [add_on_id],
 *   quantity:   n,                       // PER_UNIT
 *   quantities: { [quantity_id]: n },
 *   duration_id: id,                     // DURATION
 *   answers:    { [requirement_id]: value },
 * }
 *
 * A provider's discount (`service.discount`: { kind: 'percent' | 'amount',
 * value, starts_on?, ends_on?, label? }) applies on the days it runs (Rwanda
 * dates, `opts.today`) unless discounts are switched off (`opts.discounts`
 * false). It is one negative line; it never applies to a quotation and never
 * takes an item below MIN_TOTAL_RWF.
 */

const str = (value) => (typeof value === 'string' ? value : value == null ? '' : String(value));
const roundUp5 = (n) => Math.ceil(n / 5) * 5;
const MIN_TOTAL_RWF = 100;
const invalid = (message, field, rule) => ApiError.badRequest(message, { [field]: rule });

const modelOf = (service) => service?.pricing?.model || 'FIXED';

/** Today in Rwanda (UTC+2) as YYYY-MM-DD. */
const rwandaToday = () => new Date(Date.now() + 2 * 3600000).toISOString().slice(0, 10);

/** The service's discount when it runs today (and discounts are on), else null. */
function activeDiscount(service, { today = rwandaToday(), discounts = true } = {}) {
  const d = service?.discount;
  if (!discounts || !d || !(d.value > 0) || modelOf(service) === 'QUOTATION') return null;
  if (d.starts_on && today < d.starts_on) return null;
  if (d.ends_on && today > d.ends_on) return null;
  return d;
}

/** What a discount takes off `amount` (never below MIN_TOTAL_RWF). */
function discountAmount(d, amount) {
  if (!d || amount <= MIN_TOTAL_RWF) return 0;
  const off = d.kind === 'percent' ? Math.round((amount * d.value) / 100) : d.value;
  return Math.max(0, Math.min(off, amount - MIN_TOTAL_RWF));
}

/** The groups a customer sees for the options chosen so far (show_if). */
function visibleGroups(service, chosen) {
  return (service.option_groups || []).filter((g) => {
    if (!g.show_if?.group_id) return true;
    const picked = chosen.get(g.show_if.group_id) || [];
    return picked.some((id) => (g.show_if.option_ids || []).includes(id));
  });
}

function asIds(value) {
  if (value === undefined || value === null || value === '') return [];
  return (Array.isArray(value) ? value : [value]).map(str).filter(Boolean);
}

function readAnswers(service, raw, { strict }) {
  const answers = [];
  const given = raw && typeof raw === 'object' ? raw : {};
  for (const r of service.requirements || []) {
    const value = given[r.id];
    const empty = value === undefined || value === null || str(value).trim() === '';
    if (empty) {
      if (r.required && strict) throw invalid(`Answer: ${r.label}`, `answers.${r.id}`, 'required');
      continue;
    }
    let out;
    if (r.kind === 'number') {
      out = Number(value);
      if (!Number.isFinite(out) || out < 0 || out > 1000000) throw invalid(`${r.label}: enter a number.`, `answers.${r.id}`, 'a number');
    } else if (r.kind === 'yes_no') {
      out = value === true || value === 'yes' || value === 'true';
    } else if (r.kind === 'choice') {
      out = str(value);
      if (!(r.choices || []).includes(out)) throw invalid(`${r.label}: choose one of the answers.`, `answers.${r.id}`, (r.choices || []).join(', '));
    } else {
      out = str(value).replace(/\s+/g, ' ').trim().slice(0, 500);
    }
    answers.push({ id: r.id, label: r.label, value: out });
  }
  return answers;
}

/**
 * Prices one service. `strict` (booking) rejects a selection that is not
 * complete; a preview (`strict: false`) prices what is there and lists what
 * is still missing.
 */
function priceService(service, selection = {}, { strict = true, today, discounts = true } = {}) {
  const sel = selection && typeof selection === 'object' ? selection : {};
  const model = modelOf(service);
  const pricing = service.pricing || {};
  const lines = [];
  const missing = [];
  let minutes = 0;
  const need = (message, field, rule) => {
    if (strict) throw invalid(message, field, rule);
    missing.push({ field, message });
  };

  // The base of the price.
  if (model === 'DURATION') {
    const chosen = (pricing.durations || []).find((d) => d.id === str(sel.duration_id));
    if (!chosen) need('Choose how long.', 'duration_id', (pricing.durations || []).map((d) => d.id).join(', '));
    else {
      lines.push({ kind: 'duration', id: chosen.id, name: `${chosen.minutes} min`, quantity: 1, unit_price_rwf: chosen.price_rwf, amount_rwf: chosen.price_rwf, minutes: chosen.minutes });
      minutes += chosen.minutes;
    }
  } else if (model === 'PER_UNIT') {
    const min = pricing.min_quantity || 1;
    const max = pricing.max_quantity || 1000;
    const q = Number(sel.quantity ?? min);
    if (!Number.isInteger(q) || q < min || q > max) need(`Choose a quantity from ${min} to ${max}.`, 'quantity', `${min}-${max}`);
    const qty = Number.isInteger(q) && q >= min && q <= max ? q : min;
    lines.push({ kind: 'base', id: 'base', name: service.name, quantity: qty, unit: pricing.unit_label || pricing.unit || 'item', unit_price_rwf: pricing.price_rwf, amount_rwf: pricing.price_rwf * qty, minutes: service.duration_minutes || 0 });
    minutes += (service.duration_minutes || 0) + (pricing.minutes_per_unit || 0) * qty;
  } else if (model === 'QUOTATION') {
    minutes += service.duration_minutes || 0;
  } else {
    const base = model === 'FIXED' && !service.pricing ? service.price_rwf : pricing.price_rwf || 0;
    lines.push({ kind: 'base', id: 'base', name: service.name, quantity: 1, unit_price_rwf: base, amount_rwf: base, minutes: service.duration_minutes || 0 });
    minutes += service.duration_minutes || 0;
  }

  // Options (VARIANT, STARTING_FROM, and any model that has choice groups).
  const chosen = new Map();
  const rawOptions = sel.options && typeof sel.options === 'object' ? sel.options : {};
  for (const g of service.option_groups || []) chosen.set(g.id, asIds(rawOptions[g.id]));
  const visible = visibleGroups(service, chosen);
  for (const g of visible) {
    const ids = [...new Set(chosen.get(g.id) || [])];
    const unknown = ids.find((id) => !g.options.some((o) => o.id === id));
    if (unknown) throw invalid(`${g.name}: that choice is not offered.`, `options.${g.id}`, 'one of the group\'s option ids');
    if (g.kind === 'single' && ids.length > 1) throw invalid(`${g.name}: choose one.`, `options.${g.id}`, 'one option');
    const min = g.required ? Math.max(1, g.min || 1) : g.min || 0;
    if (ids.length < min) need(min === 1 ? `Choose ${g.name.toLowerCase()}.` : `${g.name}: choose at least ${min}.`, `options.${g.id}`, `at least ${min}`);
    if (g.max && ids.length > g.max) throw invalid(`${g.name}: choose up to ${g.max}.`, `options.${g.id}`, `at most ${g.max}`);
    for (const id of ids) {
      const o = g.options.find((x) => x.id === id);
      lines.push({ kind: 'option', id: o.id, group_id: g.id, group: g.name, name: o.name, quantity: 1, unit_price_rwf: o.price_rwf, amount_rwf: o.price_rwf, minutes: o.duration_minutes || 0 });
      minutes += o.duration_minutes || 0;
    }
  }

  // Counted things (bedrooms, shirts…), each beyond what is included.
  const rawQty = sel.quantities && typeof sel.quantities === 'object' ? sel.quantities : {};
  for (const q of service.quantities || []) {
    const n = rawQty[q.id] === undefined ? q.min || 0 : Number(rawQty[q.id]);
    if (!Number.isInteger(n) || n < (q.min || 0) || n > (q.max || 1000)) {
      need(`${q.name}: choose from ${q.min || 0} to ${q.max || 1000}.`, `quantities.${q.id}`, `${q.min || 0}-${q.max || 1000}`);
      continue;
    }
    if (n === 0) continue;
    const charged = Math.max(0, n - (q.included || 0));
    lines.push({ kind: 'quantity', id: q.id, name: q.name, quantity: n, included: q.included || 0, unit: q.unit || 'item', unit_price_rwf: q.price_rwf, amount_rwf: q.price_rwf * charged, minutes: (q.minutes_per_unit || 0) * n });
    minutes += (q.minutes_per_unit || 0) * n;
  }

  // Extras.
  let rawAddOns = sel.add_ons || {};
  if (Array.isArray(rawAddOns)) rawAddOns = Object.fromEntries(rawAddOns.map((id) => [str(id), 1]));
  for (const [id, qtyRaw] of Object.entries(rawAddOns)) {
    const a = (service.add_ons || []).find((x) => x.id === id);
    if (!a) throw invalid('That extra is not offered.', `add_ons.${id}`, 'one of the service\'s add-on ids');
    const qty = Number(qtyRaw);
    if (qty === 0) continue;
    if (!Number.isInteger(qty) || qty < 1 || qty > (a.max_quantity || 1)) throw invalid(`${a.name}: up to ${a.max_quantity || 1}.`, `add_ons.${id}`, `1-${a.max_quantity || 1}`);
    lines.push({ kind: 'add_on', id: a.id, name: a.name, quantity: qty, unit_price_rwf: a.price_rwf, amount_rwf: a.price_rwf * qty, minutes: (a.duration_minutes || 0) * qty });
    minutes += (a.duration_minutes || 0) * qty;
  }

  const answers = readAnswers(service, sel.answers, { strict });

  let subtotal = lines.reduce((sum, l) => sum + l.amount_rwf, 0);
  const minimum = pricing.minimum_charge_rwf || 0;
  if (model !== 'QUOTATION' && minimum > subtotal) {
    lines.push({ kind: 'minimum', id: 'minimum', name: 'Minimum charge', quantity: 1, unit_price_rwf: minimum - subtotal, amount_rwf: minimum - subtotal, minutes: 0 });
    subtotal = minimum;
  }
  const status = model === 'QUOTATION' ? 'quote' : model === 'STARTING_FROM' ? 'estimated' : 'confirmed';
  const discount = activeDiscount(service, { today, discounts });
  const off = model === 'QUOTATION' ? 0 : discountAmount(discount, subtotal);
  if (off > 0) {
    const name = discount.label || (discount.kind === 'percent' ? `Discount ${discount.value}%` : 'Discount');
    lines.push({ kind: 'discount', id: 'discount', name, quantity: 1, unit_price_rwf: -off, amount_rwf: -off, minutes: 0, rule: discount.kind });
  }
  return {
    listing_id: service._id ? String(service._id) : undefined,
    name: service.name,
    pricing_model: model,
    lines,
    answers,
    subtotal_rwf: model === 'QUOTATION' ? 0 : subtotal,
    discount_rwf: off,
    total_rwf: model === 'QUOTATION' ? 0 : subtotal - off,
    price_from_rwf: model === 'QUOTATION' ? pricing.price_from_rwf || 0 : undefined,
    duration_minutes: Math.max(5, roundUp5(minutes || service.duration_minutes || 5)),
    price_status: status,
    missing,
  };
}

/** The lowest price a customer can pay (shown as "From …" on cards). */
function fromPrice(service) {
  const model = modelOf(service);
  const pricing = service.pricing || {};
  if (!service.pricing) return service.price_rwf || 0;
  if (model === 'QUOTATION') return pricing.price_from_rwf || 0;
  if (model === 'DURATION') return Math.min(...(pricing.durations || [{ price_rwf: 0 }]).map((d) => d.price_rwf));
  let low = model === 'PER_UNIT' ? pricing.price_rwf * (pricing.min_quantity || 1) : pricing.price_rwf || 0;
  for (const g of service.option_groups || []) {
    if (g.show_if?.group_id || !(g.required || g.min > 0)) continue;
    const prices = g.options.map((o) => o.price_rwf).sort((a, b) => a - b);
    low += prices.slice(0, Math.max(1, g.min || 1)).reduce((s, p) => s + p, 0);
  }
  for (const q of service.quantities || []) low += q.price_rwf * Math.max(0, (q.min || 0) - (q.included || 0));
  return Math.max(low, pricing.minimum_charge_rwf || 0);
}

/** The lowest price with today's discount taken off (the regular one without a running discount). */
function discountedFromPrice(service, opts) {
  const low = fromPrice(service);
  return low - discountAmount(activeDiscount(service, opts), low);
}

/**
 * "RWF 3,000", "From RWF 3,000", "RWF 800 per kg" or "Quotation". With
 * `opts` (today, discounts) a running discount is taken off the shown price;
 * without, the regular price.
 */
function priceLabel(service, opts = null) {
  const model = modelOf(service);
  const fmt = (n) => `RWF ${Number(n || 0).toLocaleString('en-US')}`;
  const pricing = service.pricing || {};
  const d = opts ? activeDiscount(service, opts) : null;
  const less = (n) => n - discountAmount(d, n);
  if (model === 'QUOTATION') return pricing.price_from_rwf ? `Quotation (from ${fmt(pricing.price_from_rwf)})` : 'Quotation';
  if (model === 'PER_UNIT') return `${fmt(d?.kind === 'percent' ? less(pricing.price_rwf) : pricing.price_rwf)} per ${pricing.unit_label || pricing.unit || 'item'}${d && d.kind !== 'percent' ? `, ${fmt(d.value)} off` : ''}`;
  const low = less(fromPrice(service));
  const varies = model === 'STARTING_FROM' || model === 'DURATION'
    || (service.option_groups || []).some((g) => g.options.some((o) => o.price_rwf > 0))
    || (service.quantities || []).length > 0;
  return varies ? `From ${fmt(low)}` : fmt(low);
}

/** Several services booked together, one after another. */
function priceBooking(services, selections, opts = {}) {
  const items = services.map((s, i) => priceService(s, selections[i] || {}, opts));
  return {
    items,
    subtotal_rwf: items.reduce((sum, it) => sum + it.subtotal_rwf, 0),
    discount_rwf: items.reduce((sum, it) => sum + it.discount_rwf, 0),
    total_rwf: items.reduce((sum, it) => sum + it.total_rwf, 0),
    duration_minutes: items.reduce((sum, it) => sum + it.duration_minutes, 0),
    price_status: items.some((it) => it.price_status === 'quote') ? 'quote' : items.some((it) => it.price_status === 'estimated') ? 'estimated' : 'confirmed',
    missing: items.flatMap((it, i) => it.missing.map((m) => ({ ...m, item: i }))),
  };
}

module.exports = { priceService, priceBooking, fromPrice, priceLabel, modelOf, visibleGroups, activeDiscount, discountAmount, discountedFromPrice, rwandaToday, MIN_TOTAL_RWF };
