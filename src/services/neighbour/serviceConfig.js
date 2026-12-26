const crypto = require('crypto');
const ApiError = require('../../utils/ApiError');

/**
 * NEARBY SERVICES: the structured configuration of one service (a provider's
 * listing or an admin's template): how it is priced, what can be chosen, the
 * extras, the counted things and the questions asked before booking.
 *
 * `parseServiceConfig(body, existing)` validates what a client sent and
 * returns only the fields it changed; ids inside the configuration are kept
 * when the client sends them back and assigned when new, so bookings and
 * selections always refer to stable ids. See NEARBY_SERVICES_MENU.md.
 */

const MODELS = ['FIXED', 'VARIANT', 'PER_UNIT', 'DURATION', 'PACKAGE', 'STARTING_FROM', 'QUOTATION'];
const UNITS = ['item', 'kg', 'hour', 'room', 'm2', 'load', 'seat', 'vehicle', 'person', 'visit'];
const REQUIREMENT_KINDS = ['text', 'number', 'choice', 'yes_no'];

const PRICE_MAX = 5000000;
const DURATION_MIN = 10;
const DURATION_MAX = 600;
const LIMITS = { option_groups: 10, options: 20, add_ons: 20, quantities: 15, durations: 8, requirements: 10, includes: 15, choices: 12 };
const ID_RE = /^[a-z]{2}_[a-z0-9]{4,16}$/;

const str = (value) => (typeof value === 'string' ? value : value == null ? '' : String(value));
const clean = (value, max) => str(value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const newId = (prefix) => `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
const bad = (message, field, rule) => ApiError.badRequest(message, { [field]: rule });

function money(value, field, { min = 0, label = 'Price' } = {}) {
  const n = Number(value ?? 0);
  if (!Number.isInteger(n) || n < min || n > PRICE_MAX) throw bad(`${label} must be whole RWF from ${min} to ${PRICE_MAX}.`, field, `whole RWF, ${min}-${PRICE_MAX}`);
  return n;
}

function minutes(value, field, { min = 0, max = DURATION_MAX } = {}) {
  const n = Number(value ?? 0);
  if (!Number.isInteger(n) || n < min || n > max || n % 5 !== 0) throw bad(`Minutes go in steps of 5, from ${min} to ${max}.`, field, `${min}-${max}, steps of 5`);
  return n;
}

function count(value, field, { min = 0, max = 1000, fallback = 0 } = {}) {
  const n = value === undefined || value === null || value === '' ? fallback : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw bad(`Use a whole number from ${min} to ${max}.`, field, `${min}-${max}`);
  return n;
}

/** Keeps a sent id when it is well formed and unused, otherwise makes a new one. */
function idFor(raw, prefix, used) {
  const id = str(raw);
  if (ID_RE.test(id) && id.startsWith(`${prefix}_`) && !used.has(id)) {
    used.add(id);
    return id;
  }
  let fresh = newId(prefix);
  while (used.has(fresh)) fresh = newId(prefix);
  used.add(fresh);
  return fresh;
}

function list(raw, field, max) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw bad('Send a list.', field, 'a list');
  if (raw.length > max) throw bad(`Up to ${max} here.`, field, `at most ${max}`);
  return raw;
}

function name(value, field, max = 60) {
  const n = clean(value, max);
  if (n.length < 1) throw bad('Every choice needs a name.', field, `1-${max} characters`);
  return n;
}

function parseOptionGroups(raw, used) {
  const groups = list(raw, 'option_groups', LIMITS.option_groups).map((g, gi) => {
    const field = `option_groups[${gi}]`;
    const kind = g?.kind === 'multiple' ? 'multiple' : 'single';
    const options = list(g?.options, `${field}.options`, LIMITS.options).map((o, oi) => ({
      id: idFor(o?.id, 'op', used),
      name: name(o?.name, `${field}.options[${oi}].name`),
      price_rwf: money(o?.price_rwf, `${field}.options[${oi}].price_rwf`),
      duration_minutes: minutes(o?.duration_minutes, `${field}.options[${oi}].duration_minutes`, { max: 480 }),
    }));
    if (!options.length) throw bad('Each choice group needs at least one option.', `${field}.options`, 'at least one option');
    const required = Boolean(g?.required);
    const min = kind === 'single' ? (required ? 1 : 0) : count(g?.min, `${field}.min`, { max: options.length, fallback: required ? 1 : 0 });
    const max = kind === 'single' ? 1 : count(g?.max, `${field}.max`, { min: Math.max(1, min), max: options.length, fallback: options.length });
    return { id: idFor(g?.id, 'og', used), name: name(g?.name, `${field}.name`), kind, required: required || min > 0, min, max, options, show_if: g?.show_if || null };
  });
  // show_if may only point at an earlier group and its options.
  groups.forEach((g, gi) => {
    if (!g.show_if) return;
    const target = groups.slice(0, gi).find((x) => x.id === str(g.show_if.group_id));
    const optionIds = Array.isArray(g.show_if.option_ids) ? g.show_if.option_ids.map(str) : [];
    if (!target || !optionIds.length || !optionIds.every((id) => target.options.some((o) => o.id === id))) {
      throw bad('A choice that depends on another must name an earlier choice and its options.', `option_groups[${gi}].show_if`, 'group_id of an earlier group and some of its option_ids');
    }
    g.show_if = { group_id: target.id, option_ids: optionIds };
  });
  return groups;
}

function parseAddOns(raw, used) {
  return list(raw, 'add_ons', LIMITS.add_ons).map((a, i) => ({
    id: idFor(a?.id, 'ad', used),
    name: name(a?.name, `add_ons[${i}].name`),
    price_rwf: money(a?.price_rwf, `add_ons[${i}].price_rwf`),
    duration_minutes: minutes(a?.duration_minutes, `add_ons[${i}].duration_minutes`, { max: 240 }),
    max_quantity: count(a?.max_quantity, `add_ons[${i}].max_quantity`, { min: 1, max: 50, fallback: 1 }),
  }));
}

function parseQuantities(raw, used) {
  return list(raw, 'quantities', LIMITS.quantities).map((q, i) => {
    const field = `quantities[${i}]`;
    const min = count(q?.min, `${field}.min`, { max: 500 });
    const max = count(q?.max, `${field}.max`, { min: Math.max(1, min), max: 1000, fallback: Math.max(20, min) });
    return {
      id: idFor(q?.id, 'qt', used),
      name: name(q?.name, `${field}.name`),
      unit: UNITS.includes(q?.unit) ? q.unit : 'item',
      price_rwf: money(q?.price_rwf, `${field}.price_rwf`),
      minutes_per_unit: minutes(q?.minutes_per_unit, `${field}.minutes_per_unit`, { max: 120 }),
      included: count(q?.included, `${field}.included`, { max }),
      min,
      max,
    };
  });
}

function parseRequirements(raw, used) {
  return list(raw, 'requirements', LIMITS.requirements).map((r, i) => {
    const field = `requirements[${i}]`;
    const kind = REQUIREMENT_KINDS.includes(r?.kind) ? r.kind : 'text';
    const choices = kind === 'choice' ? list(r?.choices, `${field}.choices`, LIMITS.choices).map((c, ci) => name(c, `${field}.choices[${ci}]`, 40)) : [];
    if (kind === 'choice' && choices.length < 2) throw bad('A question with choices needs at least two.', `${field}.choices`, 'at least 2');
    const label = clean(r?.label, 120);
    if (label.length < 2) throw bad('Write the question.', `${field}.label`, '2-120 characters');
    return { id: idFor(r?.id, 'rq', used), label, kind, choices, required: Boolean(r?.required) };
  });
}

function parsePricing(raw, { duration }) {
  const p = raw && typeof raw === 'object' ? raw : {};
  const model = MODELS.includes(p.model) ? p.model : null;
  if (!model) throw bad('Choose how the service is priced.', 'pricing.model', MODELS.join(', '));
  const out = { model };
  const needsPrice = ['FIXED', 'PER_UNIT', 'PACKAGE', 'STARTING_FROM'].includes(model);
  out.price_rwf = needsPrice ? money(p.price_rwf, 'pricing.price_rwf', { min: 100 }) : money(p.price_rwf, 'pricing.price_rwf');
  out.minimum_charge_rwf = money(p.minimum_charge_rwf, 'pricing.minimum_charge_rwf', { label: 'The minimum charge' });
  if (model === 'PER_UNIT') {
    out.unit = UNITS.includes(p.unit) ? p.unit : 'item';
    out.unit_label = clean(p.unit_label, 30) || out.unit;
    out.min_quantity = count(p.min_quantity, 'pricing.min_quantity', { min: 1, max: 500, fallback: 1 });
    out.max_quantity = count(p.max_quantity, 'pricing.max_quantity', { min: out.min_quantity, max: 1000, fallback: Math.max(50, out.min_quantity) });
    out.minutes_per_unit = minutes(p.minutes_per_unit, 'pricing.minutes_per_unit', { max: 120 });
  }
  if (model === 'DURATION') {
    const used = new Set();
    out.durations = list(p.durations, 'pricing.durations', LIMITS.durations).map((d, i) => ({
      id: idFor(d?.id, 'du', used),
      minutes: minutes(d?.minutes, `pricing.durations[${i}].minutes`, { min: DURATION_MIN }),
      price_rwf: money(d?.price_rwf, `pricing.durations[${i}].price_rwf`, { min: 100 }),
    }));
    if (!out.durations.length) throw bad('Add at least one length and its price.', 'pricing.durations', 'at least one { minutes, price_rwf }');
  }
  if (model === 'PACKAGE') {
    out.includes = list(p.includes, 'pricing.includes', LIMITS.includes).map((x, i) => name(x, `pricing.includes[${i}]`, 60));
    if (!out.includes.length) throw bad('Say what the package includes.', 'pricing.includes', 'at least one item');
  }
  if (model === 'QUOTATION') out.price_from_rwf = money(p.price_from_rwf, 'pricing.price_from_rwf', { label: 'The guide price' });
  if (duration === undefined && model !== 'DURATION') throw bad('Say how long it takes.', 'duration_minutes', 'required');
  return out;
}

/**
 * Validates the pricing part of a service. `body` holds any of pricing,
 * option_groups, add_ons, quantities, requirements; `existing` is the stored
 * service (or null). Returns the fields to save.
 */
function parseServiceConfig(body = {}, existing = null) {
  const has = (key) => body[key] !== undefined;
  const out = {};
  const used = new Set();
  // Ids already in use elsewhere in the sent configuration are collected as we go.
  if (has('option_groups')) out.option_groups = parseOptionGroups(body.option_groups, used);
  if (has('add_ons')) out.add_ons = parseAddOns(body.add_ons, used);
  if (has('quantities')) out.quantities = parseQuantities(body.quantities, used);
  if (has('requirements')) out.requirements = parseRequirements(body.requirements, used);
  if (has('pricing')) out.pricing = parsePricing(body.pricing, { duration: body.duration_minutes ?? existing?.duration_minutes });
  const final = { ...existing, ...out };
  const model = final.pricing?.model || 'FIXED';
  if (model === 'QUOTATION' && (has('requirements') || has('pricing')) && !(final.requirements || []).length) {
    throw bad('Ask at least one question so you can price the job.', 'requirements', 'at least one');
  }
  return out;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (v) => DATE_RE.test(v) && !Number.isNaN(new Date(`${v}T00:00:00Z`).getTime()) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;

/**
 * A provider's discount on one service: { kind: 'percent' (1-90) | 'amount'
 * (whole RWF), value, starts_on?, ends_on? (YYYY-MM-DD, Rwanda dates),
 * label? }. null or {} removes it. Not for quotations.
 */
function parseDiscount(raw, { model = 'FIXED' } = {}) {
  if (raw === null || raw === '' || (typeof raw === 'object' && !Array.isArray(raw) && !raw.value && !raw.kind)) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw bad('Set the discount again.', 'discount', 'an object or null');
  if (model === 'QUOTATION') throw bad('A quotation has no discount: lower the price in your quotation instead.', 'discount', 'not for quotations');
  const kind = raw.kind === 'amount' ? 'amount' : raw.kind === 'percent' ? 'percent' : null;
  if (!kind) throw bad('Choose a percentage or an amount off.', 'discount.kind', 'percent or amount');
  const value = Number(raw.value);
  if (kind === 'percent' && (!Number.isInteger(value) || value < 1 || value > 90)) throw bad('A percentage discount goes from 1% to 90%.', 'discount.value', '1-90');
  if (kind === 'amount' && (!Number.isInteger(value) || value < 100 || value > PRICE_MAX)) throw bad(`An amount off goes from 100 to ${PRICE_MAX} RWF.`, 'discount.value', `whole RWF, 100-${PRICE_MAX}`);
  const date = (v, field) => {
    const d = str(v).trim();
    if (!d) return null;
    if (!validDate(d)) throw bad('Pick the date again.', field, 'YYYY-MM-DD');
    return d;
  };
  const starts = date(raw.starts_on, 'discount.starts_on');
  const ends = date(raw.ends_on, 'discount.ends_on');
  if (starts && ends && ends < starts) throw bad('The discount must end on or after the day it starts.', 'discount.ends_on', 'on or after starts_on');
  return { kind, value, starts_on: starts, ends_on: ends, label: clean(raw.label, 40) };
}

module.exports = { parseServiceConfig, parseDiscount, MODELS, UNITS, REQUIREMENT_KINDS, LIMITS, DURATION_MIN, DURATION_MAX, PRICE_MAX };
