/**
 * Car rental prices, worked out by the server from the provider's own tariff
 * (CAR_RENTAL.md). Nothing here is a default price: a period the provider
 * did not price is never used.
 *
 * The rental charge covers the hours asked for with the cheapest mix of the
 * provider's periods (hours, days, weeks, months and their own periods, like
 * "Weekend, 48 h"), so a long rental never costs more than the next period
 * up. Then the biggest discount whose min_days the rental reaches, the
 * extras the customer chose, and, on its own line, the refundable deposit.
 */

const HOUR_MS = 3600000;
const fmt = (n) => `RWF ${Math.round(n).toLocaleString('en-US')}`;
const positive = (n) => Number.isInteger(n) && n > 0;

/** Whole hours from pickup to return (a started hour counts). */
const hoursBetween = (from, to) => Math.ceil((new Date(to).getTime() - new Date(from).getTime()) / HOUR_MS);
/** Days for per-day prices (a started day counts). */
const daysOf = (hours) => Math.max(1, Math.ceil(hours / 24));

/** The provider's priced periods. */
function periodsOf(tariff = {}) {
  const out = [];
  if (positive(tariff.hourly_rwf)) out.push({ key: 'hour', hours: 1, price: tariff.hourly_rwf, one: 'hour', many: 'hours' });
  if (positive(tariff.daily_rwf)) out.push({ key: 'day', hours: 24, price: tariff.daily_rwf, one: 'day', many: 'days' });
  if (positive(tariff.weekly_rwf)) out.push({ key: 'week', hours: 168, price: tariff.weekly_rwf, one: 'week', many: 'weeks' });
  if (positive(tariff.monthly_rwf)) out.push({ key: 'month', hours: 720, price: tariff.monthly_rwf, one: 'month (30 days)', many: 'months (30 days)' });
  for (const c of tariff.custom || []) {
    if (positive(c.hours) && positive(c.price_rwf)) out.push({ key: `custom:${c.id}`, hours: c.hours, price: c.price_rwf, one: c.label, many: c.label });
  }
  return out;
}

/**
 * The cheapest way to cover `hours` with the periods (each used any number
 * of times; covering a little more is allowed). Null when nothing is priced.
 */
function rentalCharge(tariff, hours) {
  const periods = periodsOf(tariff);
  if (!periods.length || hours < 1) return null;
  const best = new Array(hours + 1).fill(Infinity);
  const pick = new Array(hours + 1).fill(-1);
  best[0] = 0;
  for (let h = 1; h <= hours; h += 1) {
    periods.forEach((p, i) => {
      const cost = best[Math.max(0, h - p.hours)] + p.price;
      if (cost < best[h]) {
        best[h] = cost;
        pick[h] = i;
      }
    });
  }
  const counts = new Map();
  for (let h = hours; h > 0; h = Math.max(0, h - periods[pick[h]].hours)) {
    const p = periods[pick[h]];
    counts.set(p, (counts.get(p) || 0) + 1);
  }
  const parts = [...counts.entries()].sort((a, b) => b[0].hours - a[0].hours);
  return {
    amount_rwf: best[hours],
    parts: parts.map(([p, n]) => ({ period: p.key, count: n, price_rwf: p.price })),
    label: parts.map(([p, n]) => `${n} ${n === 1 ? p.one : p.many} × ${fmt(p.price)}`).join(' + '),
  };
}

/** The lowest price customers see on a card ("From RWF 25,000 / day"). */
function fromLabel(tariff = {}) {
  if (positive(tariff.daily_rwf)) return `${fmt(tariff.daily_rwf)} / day`;
  if (positive(tariff.hourly_rwf)) return `${fmt(tariff.hourly_rwf)} / hour`;
  if (positive(tariff.weekly_rwf)) return `${fmt(tariff.weekly_rwf)} / week`;
  if (positive(tariff.monthly_rwf)) return `${fmt(tariff.monthly_rwf)} / month`;
  const c = (tariff.custom || []).find((x) => positive(x.price_rwf));
  return c ? `${fmt(c.price_rwf)} / ${c.label}` : '';
}

/** A comparable daily price for filters and sorting (null when not priced by day or longer). */
function dailyPrice(tariff = {}) {
  const priced = rentalCharge(tariff, 24);
  return priced ? priced.amount_rwf : null;
}

/**
 * The full price of a rental: rental charge, discount, extras (each a line),
 * the deposit on its own. `errors` says what was chosen that the vehicle
 * does not offer. Choices: { driver: self | chauffeur, handover: pickup |
 * delivery | airport, insurance_id, extras: [id] }.
 */
function priceRental(vehicle, { pickup_at, return_at, driver = 'self', handover = 'pickup', insurance_id = '', extras = [] } = {}) {
  const o = vehicle.options || {};
  const t = vehicle.tariff || {};
  const hours = hoursBetween(pickup_at, return_at);
  const days = daysOf(hours);
  const lines = [];
  const errors = {};
  const charge = rentalCharge(t, hours);
  if (!charge) errors.tariff = 'This vehicle has no price for that period.';
  if (hours < (t.min_hours || 1)) errors.return_at = `The shortest rental is ${t.min_hours} hours.`;
  if (charge) lines.push({ kind: 'rental', label: `Rental: ${charge.label}`, amount_rwf: charge.amount_rwf });
  const discount = charge
    ? (t.discounts || []).filter((d) => days >= d.min_days).reduce((m, d) => Math.max(m, d.percent || 0), 0)
    : 0;
  const discountRwf = charge && discount > 0 ? Math.round((charge.amount_rwf * discount) / 100) : 0;
  if (discountRwf > 0) lines.push({ kind: 'discount', label: `${discount}% off (${days} days or more)`, amount_rwf: -discountRwf });

  if (driver === 'chauffeur') {
    if (!o.chauffeur || !positive(o.chauffeur_rwf_per_day)) errors.driver = 'This vehicle is not offered with a driver.';
    else lines.push({ kind: 'extra', label: `Driver: ${days} ${days === 1 ? 'day' : 'days'} × ${fmt(o.chauffeur_rwf_per_day)}`, amount_rwf: o.chauffeur_rwf_per_day * days });
  } else if (driver === 'self') {
    if (o.self_drive === false) errors.driver = 'This vehicle comes with a driver only.';
  } else errors.driver = 'Choose self-drive or with a driver.';

  if (handover === 'delivery') {
    if (!o.delivery) errors.handover = 'This vehicle is not delivered.';
    else if (positive(o.delivery_rwf)) lines.push({ kind: 'extra', label: 'Delivery to you', amount_rwf: o.delivery_rwf });
  } else if (handover === 'airport') {
    if (!o.airport) errors.handover = 'Airport pickup is not offered for this vehicle.';
    else if (positive(o.airport_rwf)) lines.push({ kind: 'extra', label: 'Airport pickup', amount_rwf: o.airport_rwf });
  } else if (handover === 'pickup') {
    if (o.pickup === false) errors.handover = 'This vehicle is only delivered.';
  } else errors.handover = 'Choose how you get the car.';

  const insurance = o.insurance || [];
  const required = insurance.find((i) => i.required);
  const chosen = insurance_id ? insurance.find((i) => i.id === insurance_id) : required || null;
  if (insurance_id && !chosen) errors.insurance_id = 'Choose one of the insurance options.';
  if (chosen && positive(chosen.rwf_per_day)) lines.push({ kind: 'extra', label: `${chosen.name}: ${days} ${days === 1 ? 'day' : 'days'} × ${fmt(chosen.rwf_per_day)}`, amount_rwf: chosen.rwf_per_day * days });

  const wanted = [...new Set((Array.isArray(extras) ? extras : []).map(String))];
  for (const id of wanted) {
    const extra = (o.extras || []).find((e) => e.id === id);
    if (!extra) {
      errors.extras = 'Choose extras this vehicle offers.';
      continue;
    }
    const amount = extra.per === 'day' ? extra.price_rwf * days : extra.price_rwf;
    lines.push({ kind: 'extra', label: extra.per === 'day' ? `${extra.name}: ${days} ${days === 1 ? 'day' : 'days'} × ${fmt(extra.price_rwf)}` : extra.name, amount_rwf: amount });
  }

  const rentalRwf = lines.filter((l) => l.kind === 'rental' || l.kind === 'discount').reduce((s, l) => s + l.amount_rwf, 0);
  const extrasRwf = lines.filter((l) => l.kind === 'extra').reduce((s, l) => s + l.amount_rwf, 0);
  const deposit = positive(vehicle.deposit_rwf) ? vehicle.deposit_rwf : 0;
  const includedKm = positive(o.mileage_km_per_day) ? o.mileage_km_per_day * days : null;
  return {
    hours,
    days,
    lines,
    rental_rwf: rentalRwf,
    extras_rwf: extrasRwf,
    discount_rwf: discountRwf,
    charges_rwf: rentalRwf + extrasRwf,
    deposit_rwf: deposit,
    total_rwf: rentalRwf + extrasRwf + deposit,
    insurance: chosen ? { id: chosen.id, name: chosen.name } : null,
    included_km: includedKm,
    extra_km_rwf: positive(o.extra_km_rwf) ? o.extra_km_rwf : null,
    errors,
  };
}

/** The extra-mileage charge at return (null when the vehicle has no limit or it was not passed). */
function mileageCharge(rental, pickupKm, returnKm) {
  if (!positive(rental.included_km) || !positive(rental.extra_km_rwf)) return null;
  const over = returnKm - pickupKm - rental.included_km;
  if (over <= 0) return null;
  return { label: `Extra mileage: ${over} km × ${fmt(rental.extra_km_rwf)}`, amount_rwf: over * rental.extra_km_rwf, note: `${returnKm - pickupKm} km driven, ${rental.included_km} km included.` };
}

module.exports = { priceRental, rentalCharge, fromLabel, dailyPrice, mileageCharge, hoursBetween, daysOf, fmt };
