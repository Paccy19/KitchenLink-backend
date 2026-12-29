const crypto = require('crypto');
const config = require('../config');
const ApiError = require('../utils/ApiError');
const { escapeRegex } = require('../utils/regex');
const { parseObjectId } = require('../utils/adminValidators');
const { normalizePhone } = require('../utils/validators');
const { runInBackground } = require('../utils/background');
const { resolveImageUrl } = require('../utils/uploads');
const { RentalVehicle, NeighbourBooking, NeighbourProvider, NeighbourBlock, AccountIdentity } = require('../models');
const { VEHICLE_CATEGORIES, TRANSMISSIONS, FUELS, VEHICLE_STATUSES } = require('../models/RentalVehicle');
const neighbourService = require('./neighbourService');
const nearby = require('./nearbyServicesService');
const notificationService = require('./notificationService');
const catalogue = require('./neighbour/serviceCatalogService');
const { priceRental, fromLabel, dailyPrice, mileageCharge, fmt } = require('./neighbour/rentalPricing');

/**
 * MY NEIGHBOUR → NEARBY SERVICES → CAR RENTAL (CAR_RENTAL.md).
 *
 * A provider keeps a fleet of vehicles, each with its own tariff, options,
 * deposit and unavailable periods, and one rental agreement for all of them.
 * A customer picks a vehicle and a period; the server prices it
 * (rentalPricing.js), checks the car is free (other rentals plus the
 * cleaning buffer, maintenance and blocked periods) and books it as a
 * NeighbourBooking of kind 'rental'. Payment, the held money, refunds,
 * earnings and payouts are the nearby services' own (nearby.rentalKit()):
 * one system, not a copy.
 *
 *   requested (not instant: the owner accepts, or declines = cancel)
 *   → pending_payment (pay with mobile money; charges + refundable deposit)
 *   → confirmed → active (handover: the customer's code, mileage, fuel,
 *   condition, photos) → returned (return: mileage, fuel, condition, photos,
 *   extra charges) → completed (the customer accepts the charges, or there
 *   are none, or KitchenLink settles a dispute): the rental charges plus the
 *   agreed extra charges go to the owner (less the platform fee), the rest of
 *   the deposit goes back to the customer.
 *
 * Extra charges are taken from the deposit held, so they can be at most the
 * deposit: anything more is settled outside the app.
 */

const PRICE_MAX = 50000000;
const LEAD_MINUTES = 60;
const MAX_DAYS = 90;
const DAYS_AHEAD = 180;
const REQUEST_ANSWER_HOURS = 24;
const ACCEPTED_PAY_MINUTES = 120;
const VEHICLES_PER_PROVIDER = 30;
const IMAGES_MAX = 8;
const PHOTOS_MAX = 10;
const UNPAID_PER_CUSTOMER = 3;
const FUEL_LEVELS = ['empty', 'quarter', 'half', 'three_quarters', 'full'];
const BLOCK_REASONS = ['maintenance', 'unavailable'];
const OPEN_RENTAL = ['requested', 'pending_payment', 'confirmed', 'active', 'returned'];
const HOLDING = ['requested', 'pending_payment', 'confirmed', 'active', 'returned'];
const CATEGORY_LABELS = { sedan: 'Sedan', suv: 'SUV', hatchback: 'Hatchback', pickup: 'Pickup', van: 'Van', minibus: 'Minibus', luxury: 'Luxury', coupe: 'Coupe', convertible: 'Convertible', other: 'Other' };

const kit = () => nearby.rentalKit();
const P = () => config.neighbourServices;
const str = (value) => (typeof value === 'string' ? value : value == null ? '' : String(value));
const clean = (value, max) => str(value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const longText = (value, max) => str(value).replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim().slice(0, max);
const newId = () => crypto.randomBytes(5).toString('hex');
const idOf = (raw) => (/^[a-z0-9-]{1,24}$/.test(str(raw)) ? str(raw) : newId());
const titleOf = (v) => `${v.brand} ${v.model} ${v.year}`;

function money(value, field, { required = false, min = 0 } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw ApiError.badRequest('Enter a price.', { [field]: 'a whole number of RWF' });
    return null;
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > PRICE_MAX) throw ApiError.badRequest('Enter prices as whole numbers of RWF.', { [field]: `a whole number from ${min}` });
  return n;
}
function int(value, field, min, max, { allowNull = true, message } = {}) {
  if (value === undefined || value === null || value === '') {
    if (allowNull) return null;
    throw ApiError.badRequest(message || 'This is needed.', { [field]: `a whole number from ${min} to ${max}` });
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw ApiError.badRequest(message || `Enter a whole number from ${min} to ${max}.`, { [field]: `a whole number from ${min} to ${max}` });
  return n;
}
function dateOf(value, field, message) {
  const d = new Date(str(value));
  if (!value || Number.isNaN(d.getTime())) throw ApiError.badRequest(message, { [field]: 'a date and time' });
  return d;
}
const distanceKm = (a, b) => {
  const rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
};
const personOf = (identity) => (identity ? { handle: identity.neighbour?.handle || null, display_name: identity.neighbour?.display_name || 'Someone' } : null);

/** A vehicle as the provider sends it (whole object; on edit, missing parts keep their value). */
function parseVehicle(body, existing = null) {
  const pick = (key) => (body[key] !== undefined ? body[key] : existing?.[key]);
  const brand = clean(pick('brand'), 40);
  const model = clean(pick('model'), 40);
  if (!brand) throw ApiError.badRequest('Enter the make of the car (for example Toyota).', { brand: 'required' });
  if (!model) throw ApiError.badRequest('Enter the model (for example RAV4).', { model: 'required' });
  const year = int(pick('year'), 'year', 1980, new Date().getFullYear() + 1, { allowNull: false, message: 'Enter the year the car was made.' });
  const category = str(pick('category') || 'other');
  if (!VEHICLE_CATEGORIES.includes(category)) throw ApiError.badRequest('Choose the kind of car.', { category: VEHICLE_CATEGORIES.join(', ') });
  const transmission = str(pick('transmission') || 'automatic');
  if (!TRANSMISSIONS.includes(transmission)) throw ApiError.badRequest('Choose automatic or manual.', { transmission: TRANSMISSIONS.join(', ') });
  const fuel = str(pick('fuel') || 'petrol');
  if (!FUELS.includes(fuel)) throw ApiError.badRequest('Choose the fuel.', { fuel: FUELS.join(', ') });
  const seats = int(pick('seats') ?? 5, 'seats', 1, 60, { allowNull: false, message: 'Enter the number of seats.' });
  const registration = clean(pick('registration'), 20).toUpperCase();
  if (registration.length < 3) throw ApiError.badRequest('Enter the plate number.', { registration: 'the plate number' });
  const loc = pick('location') || {};
  const lat = loc.lat === null || loc.lat === undefined || loc.lat === '' ? null : Number(loc.lat);
  const lng = loc.lng === null || loc.lng === undefined || loc.lng === '' ? null : Number(loc.lng);
  if ((lat !== null && (!Number.isFinite(lat) || Math.abs(lat) > 90)) || (lng !== null && (!Number.isFinite(lng) || Math.abs(lng) > 180))) {
    throw ApiError.badRequest('Pin the place on the map again.', { location: 'lat and lng' });
  }

  const t = pick('tariff') || {};
  const custom = (Array.isArray(t.custom) ? t.custom : []).slice(0, 6).map((c, i) => {
    const label = clean(c.label, 30);
    if (!label) throw ApiError.badRequest('Name each of your own periods (for example Weekend).', { [`tariff.custom.${i}.label`]: 'required' });
    return { id: idOf(c.id), label, hours: int(c.hours, `tariff.custom.${i}.hours`, 1, 24 * MAX_DAYS, { allowNull: false, message: 'Say how many hours your period lasts.' }), price_rwf: money(c.price_rwf, `tariff.custom.${i}.price_rwf`, { required: true, min: 100 }) };
  });
  const tariff = {
    hourly_rwf: money(t.hourly_rwf, 'tariff.hourly_rwf', { min: 100 }),
    daily_rwf: money(t.daily_rwf, 'tariff.daily_rwf', { min: 100 }),
    weekly_rwf: money(t.weekly_rwf, 'tariff.weekly_rwf', { min: 100 }),
    monthly_rwf: money(t.monthly_rwf, 'tariff.monthly_rwf', { min: 100 }),
    custom,
    min_hours: int(t.min_hours ?? 1, 'tariff.min_hours', 1, 24 * 30) || 1,
    discounts: (Array.isArray(t.discounts) ? t.discounts : []).slice(0, 5).map((d, i) => ({
      min_days: int(d.min_days, `tariff.discounts.${i}.min_days`, 1, MAX_DAYS, { allowNull: false, message: 'Say from how many days the discount starts.' }),
      percent: int(d.percent, `tariff.discounts.${i}.percent`, 1, 90, { allowNull: false, message: 'A discount is 1 to 90 percent.' }),
    })),
  };
  if (![tariff.hourly_rwf, tariff.daily_rwf, tariff.weekly_rwf, tariff.monthly_rwf].some(Boolean) && !custom.length) {
    throw ApiError.badRequest('Enter at least one price (per hour, day, week or month).', { tariff: 'at least one price' });
  }

  const o = pick('options') || {};
  const insurance = (Array.isArray(o.insurance) ? o.insurance : []).slice(0, 5).map((x, i) => {
    const name = clean(x.name, 60);
    if (!name) throw ApiError.badRequest('Name each insurance option.', { [`options.insurance.${i}.name`]: 'required' });
    return { id: idOf(x.id), name, description: clean(x.description, 200), rwf_per_day: money(x.rwf_per_day, `options.insurance.${i}.rwf_per_day`) || 0, required: x.required === true };
  });
  if (insurance.filter((x) => x.required).length > 1) throw ApiError.badRequest('Only one insurance option can be required.', { 'options.insurance': 'one required at most' });
  const extras = (Array.isArray(o.extras) ? o.extras : []).slice(0, 10).map((x, i) => {
    const name = clean(x.name, 60);
    if (!name) throw ApiError.badRequest('Name each extra.', { [`options.extras.${i}.name`]: 'required' });
    return { id: idOf(x.id), name, price_rwf: money(x.price_rwf, `options.extras.${i}.price_rwf`, { required: true }), per: x.per === 'day' ? 'day' : 'rental' };
  });
  const options = {
    self_drive: o.self_drive !== false,
    chauffeur: o.chauffeur === true,
    chauffeur_rwf_per_day: money(o.chauffeur_rwf_per_day, 'options.chauffeur_rwf_per_day'),
    pickup: o.pickup !== false,
    delivery: o.delivery === true,
    delivery_rwf: money(o.delivery_rwf, 'options.delivery_rwf'),
    airport: o.airport === true,
    airport_rwf: money(o.airport_rwf, 'options.airport_rwf'),
    mileage_km_per_day: int(o.mileage_km_per_day, 'options.mileage_km_per_day', 1, 5000),
    extra_km_rwf: money(o.extra_km_rwf, 'options.extra_km_rwf'),
    insurance,
    extras,
  };
  if (!options.self_drive && !options.chauffeur) throw ApiError.badRequest('Offer the car self-drive, with a driver, or both.', { 'options.self_drive': 'one of the two' });
  if (options.chauffeur && !options.chauffeur_rwf_per_day) throw ApiError.badRequest('Enter the driver\'s price per day.', { 'options.chauffeur_rwf_per_day': 'required with a driver' });
  if (!options.pickup && !options.delivery && !options.airport) throw ApiError.badRequest('Say how customers get the car: they collect it, or you bring it.', { 'options.pickup': 'one way at least' });

  const status = str(pick('status') || 'available');
  if (!VEHICLE_STATUSES.includes(status)) throw ApiError.badRequest('Choose available, in maintenance or not offered.', { status: VEHICLE_STATUSES.join(', ') });
  const out = {
    brand, model, year, category, transmission, fuel, seats, registration,
    description: longText(pick('description'), 1000),
    location: { label: clean(loc.label, 120), lat, lng },
    tariff,
    options,
    deposit_rwf: money(pick('deposit_rwf'), 'deposit_rwf') || 0,
    buffer_minutes: int(pick('buffer_minutes') ?? 120, 'buffer_minutes', 0, 2880) ?? 120,
    instant_booking: pick('instant_booking') === true,
    status,
    published: pick('published') !== false,
  };
  out.search = [brand, model, year, CATEGORY_LABELS[category], out.location.label, out.description].join(' ').toLowerCase();
  return out;
}

/** The provider's rental agreement and what drivers need. */
function parseAgreement(body = {}) {
  const r = body.requirements || {};
  return {
    terms: longText(body.terms, 4000),
    fuel_policy: clean(body.fuel_policy, 200),
    late_return: clean(body.late_return, 200),
    requirements: {
      min_age: int(r.min_age, 'requirements.min_age', 18, 99),
      licence_years_min: int(r.licence_years_min, 'requirements.licence_years_min', 0, 40),
      licence_required: r.licence_required !== false,
      id_required: r.id_required === true,
      other: clean(r.other, 300),
    },
    updated_at: new Date(),
  };
}
const agreementView = (a) => ({
  terms: a?.terms || '',
  fuel_policy: a?.fuel_policy || '',
  late_return: a?.late_return || '',
  requirements: {
    min_age: a?.requirements?.min_age ?? null,
    licence_years_min: a?.requirements?.licence_years_min ?? null,
    licence_required: a?.requirements?.licence_required !== false,
    id_required: a?.requirements?.id_required === true,
    other: a?.requirements?.other || '',
  },
  updated_at: a?.updated_at || null,
});

class CarRentalService {
  /* ------------------------------- helpers ------------------------------- */

  async #on() {
    const settings = await catalogue.settings();
    if (settings.car_rental === false) throw ApiError.forbidden('Car rental is not available right now.', 'CAR_RENTAL_OFF');
    return settings;
  }

  /** Who I blocked and who blocked me: we never see each other's cars. */
  async #hidden(meId) {
    const blocks = await NeighbourBlock.find({ $or: [{ blocker_identity_id: meId }, { blocked_identity_id: meId }] }).lean();
    return blocks.map((b) => (String(b.blocker_identity_id) === String(meId) ? b.blocked_identity_id : b.blocker_identity_id));
  }

  /** Rentals holding each vehicle now or later (for the shown status). */
  async #holdsOf(ids) {
    if (!ids.length) return new Map();
    const now = new Date();
    const list = await NeighbourBooking.find({ vehicle_id: { $in: ids }, slot_hold: true, status: { $in: HOLDING }, block_end: { $gt: now } })
      .select('vehicle_id status starts_at ends_at block_end').lean();
    const out = new Map();
    for (const b of list) {
      const key = String(b.vehicle_id);
      if (!out.has(key)) out.set(key, []);
      out.get(key).push(b);
    }
    return out;
  }

  /** What customers see: in maintenance, not offered, rented (out now), reserved (an upcoming rental) or available. */
  #shownStatus(v, holds = []) {
    const now = Date.now();
    if (v.status !== 'available') return v.status;
    if ((v.blocked || []).some((b) => b.reason === 'maintenance' && new Date(b.from).getTime() <= now && new Date(b.to).getTime() > now)) return 'maintenance';
    if (holds.some((b) => ['active', 'returned'].includes(b.status))) return 'rented';
    if (holds.some((b) => ['confirmed', 'pending_payment', 'requested'].includes(b.status))) return 'reserved';
    return 'available';
  }

  #serialize(v, { owner = null, mine = false, holds = [], here = null } = {}) {
    const out = {
      id: String(v._id),
      title: titleOf(v),
      brand: v.brand,
      model: v.model,
      year: v.year,
      category: v.category,
      category_label: CATEGORY_LABELS[v.category] || 'Other',
      transmission: v.transmission,
      fuel: v.fuel,
      seats: v.seats,
      description: v.description || '',
      images: (v.images || []).map((i) => ({ id: i.id, url: i.url })),
      image_url: v.images?.[0]?.url || '',
      location: { label: v.location?.label || '', lat: v.location?.lat ?? null, lng: v.location?.lng ?? null },
      tariff: v.tariff,
      from_label: fromLabel(v.tariff),
      daily_price_rwf: dailyPrice(v.tariff),
      options: v.options,
      deposit_rwf: v.deposit_rwf || 0,
      deposit_label: v.deposit_rwf ? `${fmt(v.deposit_rwf)} refundable deposit` : '',
      buffer_minutes: v.buffer_minutes,
      instant_booking: v.instant_booking === true,
      status: this.#shownStatus(v, holds),
      provider: personOf(owner),
      distance_km: here && v.location?.lat != null ? Math.round(distanceKm(here, v.location) * 10) / 10 : null,
    };
    if (mine) {
      out.registration = v.registration;
      out.own_status = v.status;
      out.published = v.published !== false;
      out.review = { status: v.review?.status || 'active', note: v.review?.note || '', at: v.review?.at || null };
      out.blocked = (v.blocked || []).filter((b) => new Date(b.to).getTime() > Date.now()).map((b) => ({ id: b.id, from: b.from, to: b.to, reason: b.reason, note: b.note || '' }));
      out.upcoming_rentals = holds.filter((b) => ['confirmed', 'active', 'returned'].includes(b.status)).length;
      out.requests = holds.filter((b) => b.status === 'requested').length;
    }
    return out;
  }

  #visible() {
    return { published: true, deleted_at: null, 'review.status': 'active', status: { $ne: 'inactive' } };
  }

  async #ownVehicle(me, id) {
    const v = await RentalVehicle.findOne({ _id: parseObjectId(id, 'id'), provider_identity_id: me._id, deleted_at: null }).lean();
    if (!v) throw ApiError.notFound('Vehicle not found.');
    return v;
  }

  async #viewMine(v, me) {
    const holds = await this.#holdsOf([v._id]);
    return this.#serialize(v, { owner: me, mine: true, holds: holds.get(String(v._id)) || [] });
  }

  /** Why [from, to + buffer) is not free for this vehicle, or null. */
  async #conflict(v, from, to, { except = null } = {}) {
    const end = new Date(to.getTime() + (v.buffer_minutes || 0) * 60000);
    const block = (v.blocked || []).find((b) => new Date(b.from) < end && new Date(b.to) > from);
    if (block) return block.reason === 'maintenance' ? 'The car is in maintenance then.' : 'The car is not available then.';
    const taken = await NeighbourBooking.findOne({
      vehicle_id: v._id,
      slot_hold: true,
      status: { $in: HOLDING },
      ...(except ? { _id: { $ne: except } } : {}),
      starts_at: { $lt: end },
      block_end: { $gt: from },
    }).select('_id').lean();
    return taken ? 'The car is already booked then. Choose other times.' : null;
  }

  /** The period asked for, checked. */
  #period(body) {
    const pickup = dateOf(body.pickup_at, 'pickup_at', 'Choose when you collect the car.');
    const ret = dateOf(body.return_at, 'return_at', 'Choose when you bring it back.');
    if (pickup.getTime() < Date.now() + LEAD_MINUTES * 60000) throw ApiError.badRequest(`Choose a pickup time at least ${LEAD_MINUTES} minutes from now.`, { pickup_at: 'later' });
    if (pickup.getTime() > Date.now() + DAYS_AHEAD * 86400000) throw ApiError.badRequest(`You can book up to ${DAYS_AHEAD} days ahead.`, { pickup_at: 'sooner' });
    if (ret <= pickup) throw ApiError.badRequest('The return must be after the pickup.', { return_at: 'after the pickup' });
    if (ret.getTime() - pickup.getTime() > MAX_DAYS * 86400000) throw ApiError.badRequest(`One rental lasts up to ${MAX_DAYS} days.`, { return_at: 'sooner' });
    return { pickup, ret };
  }

  async #bookable(id, me) {
    const v = await RentalVehicle.findOne({ _id: parseObjectId(id, 'id'), ...this.#visible() }).lean();
    if (!v || (await this.#hidden(me._id)).some((x) => String(x) === String(v.provider_identity_id))) throw ApiError.notFound('Vehicle not found.');
    return v;
  }

  /* ------------------------------- customers ------------------------------- */

  async vehicles(actor, query = {}) {
    const me = await neighbourService.context(actor);
    await this.#on();
    const filter = this.#visible();
    const hidden = await this.#hidden(me._id);
    filter.provider_identity_id = { $nin: query.mine === 'true' ? hidden : [...hidden, me._id] };
    if (VEHICLE_CATEGORIES.includes(query.category)) filter.category = query.category;
    if (TRANSMISSIONS.includes(query.transmission)) filter.transmission = query.transmission;
    if (FUELS.includes(query.fuel)) filter.fuel = query.fuel;
    const seats = Number.parseInt(query.seats_min, 10);
    if (seats > 0) filter.seats = { $gte: seats };
    if (query.driver === 'chauffeur') filter['options.chauffeur'] = true;
    if (query.driver === 'self') filter['options.self_drive'] = { $ne: false };
    if (query.delivery === 'true') filter['options.delivery'] = true;
    const q = clean(query.q, 60).toLowerCase();
    if (q) filter.search = new RegExp(escapeRegex(q), 'i');
    if (query.provider) {
      const owner = await AccountIdentity.findOne({ 'neighbour.handle': str(query.provider).toLowerCase().replace(/^@/, '') }).select('_id').lean();
      filter.provider_identity_id = owner && !hidden.some((x) => String(x) === String(owner._id)) ? owner._id : null;
    }
    let list = await RentalVehicle.find(filter).sort({ created_at: -1 }).limit(300).lean();
    const priceMax = Number.parseInt(query.price_max, 10);
    if (priceMax > 0) list = list.filter((v) => (dailyPrice(v.tariff) ?? Infinity) <= priceMax);
    if (query.pickup_at && query.return_at) {
      const pickup = new Date(str(query.pickup_at));
      const ret = new Date(str(query.return_at));
      if (!Number.isNaN(pickup.getTime()) && !Number.isNaN(ret.getTime()) && ret > pickup) {
        const free = await Promise.all(list.map((v) => this.#conflict(v, pickup, ret).then((c) => !c)));
        list = list.filter((v, i) => free[i] && v.status === 'available');
      }
    }
    const lat = Number(query.lat);
    const lng = Number(query.lng);
    const here = query.lat !== undefined && Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
    const [owners, holds] = await Promise.all([kit().people(list.map((v) => v.provider_identity_id)), this.#holdsOf(list.map((v) => v._id))]);
    let out = list.map((v) => this.#serialize(v, { owner: owners.get(String(v.provider_identity_id)), holds: holds.get(String(v._id)) || [], here }));
    if (here) out = out.sort((a, b) => (a.distance_km ?? 1e9) - (b.distance_km ?? 1e9));
    if (query.sort === 'price') out = out.sort((a, b) => (a.daily_price_rwf ?? 1e12) - (b.daily_price_rwf ?? 1e12));
    const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
    return {
      vehicles: out.slice((page - 1) * 20, page * 20),
      meta: { page, limit: 20, total: out.length },
      filters: { categories: VEHICLE_CATEGORIES.map((key) => ({ key, label: CATEGORY_LABELS[key] })), transmissions: TRANSMISSIONS, fuels: FUELS },
    };
  }

  async vehicle(actor, id) {
    const me = await neighbourService.context(actor);
    await this.#on();
    const mineV = await RentalVehicle.findOne({ _id: parseObjectId(id, 'id'), provider_identity_id: me._id, deleted_at: null }).lean();
    const v = mineV || (await this.#bookable(id, me));
    const [owners, holds, provider] = await Promise.all([
      kit().people([v.provider_identity_id]),
      this.#holdsOf([v._id]),
      NeighbourProvider.findOne({ identity_id: v.provider_identity_id }).lean(),
    ]);
    const now = new Date();
    const later = await NeighbourBooking.find({ vehicle_id: v._id, slot_hold: true, status: { $in: HOLDING }, block_end: { $gt: now } }).select('starts_at block_end').sort({ starts_at: 1 }).limit(60).lean();
    const busy = [
      ...later.map((b) => ({ from: b.starts_at, to: b.block_end, reason: 'booked' })),
      ...(v.blocked || []).filter((b) => new Date(b.to) > now).map((b) => ({ from: b.from, to: b.to, reason: b.reason })),
    ].sort((a, b) => new Date(a.from) - new Date(b.from));
    return {
      vehicle: this.#serialize(v, { owner: owners.get(String(v.provider_identity_id)), mine: Boolean(mineV), holds: holds.get(String(v._id)) || [] }),
      agreement: agreementView(provider?.rental),
      busy,
      policy: { ...kit().policy(), lead_minutes: LEAD_MINUTES, max_days: MAX_DAYS, request_answer_hours: REQUEST_ANSWER_HOURS },
    };
  }

  /** The price of a period with the chosen options (nothing is held). */
  async price(actor, id, body = {}) {
    const me = await neighbourService.context(actor);
    await this.#on();
    const v = await this.#bookable(id, me);
    const pickup = new Date(str(body.pickup_at));
    const ret = new Date(str(body.return_at));
    if (Number.isNaN(pickup.getTime()) || Number.isNaN(ret.getTime()) || ret <= pickup) {
      return { price: null, available: false, unavailable_reason: 'Choose when you collect the car and when you bring it back.' };
    }
    const price = priceRental(v, { pickup_at: pickup, return_at: ret, driver: body.driver || 'self', handover: body.handover || 'pickup', insurance_id: str(body.insurance_id), extras: body.extras });
    const reason = v.status !== 'available' ? 'This car is not available right now.' : await this.#conflict(v, pickup, ret);
    return { price, available: !reason, unavailable_reason: reason };
  }

  async book(actor, id, body = {}) {
    const me = await neighbourService.context(actor);
    if (!me.customer_id) throw ApiError.forbidden('Use your customer or My Neighbour account to rent a car.', 'CUSTOMER_ACCOUNT_REQUIRED');
    await this.#on();
    const v = await this.#bookable(id, me);
    if (String(v.provider_identity_id) === String(me._id)) throw ApiError.badRequest('You cannot rent your own car.');
    if (v.status !== 'available') throw ApiError.conflict('This car is not available right now.', 'VEHICLE_UNAVAILABLE');
    const { pickup, ret } = this.#period(body);
    const driver = body.driver === 'chauffeur' ? 'chauffeur' : 'self';
    const handover = ['delivery', 'airport'].includes(body.handover) ? body.handover : 'pickup';
    const priced = priceRental(v, { pickup_at: pickup, return_at: ret, driver, handover, insurance_id: str(body.insurance_id), extras: body.extras });
    const firstError = Object.entries(priced.errors)[0];
    if (firstError) throw ApiError.badRequest(firstError[1], { [firstError[0]]: firstError[1] });
    const address = clean(body.handover_address, 200);
    if (handover !== 'pickup' && address.length < 3) throw ApiError.badRequest(handover === 'airport' ? 'Enter your flight or arrival details.' : 'Enter where the car should be brought.', { handover_address: 'required' });

    const provider = await NeighbourProvider.findOne({ identity_id: v.provider_identity_id }).lean();
    const agreement = agreementView(provider?.rental);
    if (body.accept_agreement !== true) throw ApiError.badRequest('Read and accept the rental agreement first.', { accept_agreement: 'must be true' });
    const req = agreement.requirements;
    const d = body.driver_details || {};
    const details = { name: clean(d.name, 80), licence_number: clean(d.licence_number, 40), licence_years: int(d.licence_years, 'driver_details.licence_years', 0, 70), age: int(d.age, 'driver_details.age', 16, 110), id_number: clean(d.id_number, 40) };
    if (driver === 'self') {
      if (!details.name) throw ApiError.badRequest('Enter the driver\'s name.', { 'driver_details.name': 'required' });
      if (req.licence_required && !details.licence_number) throw ApiError.badRequest('Enter the driver\'s licence number.', { 'driver_details.licence_number': 'required' });
      if (req.min_age && !(details.age >= req.min_age)) throw ApiError.badRequest(`The driver must be at least ${req.min_age}.`, { 'driver_details.age': `at least ${req.min_age}` });
      if (req.licence_years_min && !(details.licence_years >= req.licence_years_min)) throw ApiError.badRequest(`The driver needs a licence held for at least ${req.licence_years_min} years.`, { 'driver_details.licence_years': `at least ${req.licence_years_min}` });
    }
    if (req.id_required && !details.id_number) throw ApiError.badRequest('Enter an ID or passport number.', { 'driver_details.id_number': 'required' });
    const phone = normalizePhone(str(body.phone));
    if (!phone) throw ApiError.badRequest('Enter the mobile money number to pay with.', { phone: 'a Rwandan mobile number' });

    await kit().expireStale();
    const unpaid = await NeighbourBooking.countDocuments({ customer_identity_id: me._id, status: { $in: ['requested', 'pending_payment'] } });
    if (unpaid >= UNPAID_PER_CUSTOMER) throw ApiError.conflict('Pay or cancel your other bookings first.', 'TOO_MANY_UNPAID');
    const reason = await this.#conflict(v, pickup, ret);
    if (reason) throw ApiError.conflict(reason, 'VEHICLE_TAKEN');

    const instant = v.instant_booking === true;
    const blockEnd = new Date(ret.getTime() + (v.buffer_minutes || 0) * 60000);
    const expires = instant
      ? new Date(Date.now() + P().payWithinMinutes * 60000)
      : new Date(Math.min(Date.now() + REQUEST_ANSWER_HOURS * 3600000, pickup.getTime()));
    let booking;
    try {
      booking = await NeighbourBooking.create({
        kind: 'rental',
        reference: kit().reference(),
        listing_id: v._id,
        vehicle_id: v._id,
        provider_identity_id: v.provider_identity_id,
        customer_identity_id: me._id,
        customer_id: me.customer_id,
        service: { name: titleOf(v), category: 'car_rental', category_name: 'Car rental', location_label: v.location?.label || '', lat: v.location?.lat ?? null, lng: v.location?.lng ?? null },
        price_rwf: priced.total_rwf,
        subtotal_rwf: priced.charges_rwf + priced.discount_rwf,
        discount_rwf: priced.discount_rwf,
        currency: 'RWF',
        price_status: 'confirmed',
        duration_minutes: Math.round((ret - pickup) / 60000),
        starts_at: pickup,
        ends_at: ret,
        block_end: blockEnd,
        slot_member: `vehicle:${v._id}`,
        slot_hold: true,
        status: instant ? 'pending_payment' : 'requested',
        expires_at: expires,
        confirmation_code: String(crypto.randomInt(1000, 10000)),
        payment_phone: phone,
        note: clean(body.note, 300),
        rental: {
          vehicle: { id: String(v._id), title: titleOf(v), brand: v.brand, model: v.model, year: v.year, category: v.category, transmission: v.transmission, fuel: v.fuel, seats: v.seats, image_url: v.images?.[0]?.url || '', registration: v.registration },
          hours: priced.hours,
          days: priced.days,
          driver,
          handover,
          handover_address: address,
          insurance: priced.insurance,
          extras: (Array.isArray(body.extras) ? [...new Set(body.extras.map(String))] : []),
          lines: priced.lines,
          charges_rwf: priced.charges_rwf,
          deposit_rwf: priced.deposit_rwf,
          included_km: priced.included_km,
          extra_km_rwf: priced.extra_km_rwf,
          agreement: { ...agreement, accepted_at: new Date() },
          driver_details: details,
          photos: [],
          instant,
        },
        history: [{ status: instant ? 'pending_payment' : 'requested', at: new Date(), by: 'customer' }],
      });
    } catch (error) {
      if (error?.code === 11000) throw ApiError.conflict('The car is already booked then. Choose other times.', 'VEHICLE_TAKEN');
      throw error;
    }
    // Two requests for overlapping times: the earlier one keeps the car.
    const rivals = await NeighbourBooking.find({
      _id: { $ne: booking._id }, vehicle_id: v._id, slot_hold: true, status: { $in: HOLDING }, starts_at: { $lt: blockEnd }, block_end: { $gt: pickup },
    }).select('_id created_at').lean();
    if (rivals.some((r) => r.created_at < booking.created_at || (String(r.created_at) === String(booking.created_at) && String(r._id) < String(booking._id)))) {
      await NeighbourBooking.updateOne({ _id: booking._id }, { $set: { status: 'expired' }, $unset: { slot_hold: 1 } });
      throw ApiError.conflict('The car is already booked then. Choose other times.', 'VEHICLE_TAKEN');
    }
    const people = await kit().people([v.provider_identity_id]);
    const owner = people.get(String(v.provider_identity_id));
    let payment = null;
    if (instant) {
      try {
        payment = await kit().pay(booking.toObject(), { phone });
      } catch (error) {
        if (error?.code !== 'PAYMENT_PROVIDER_UNAVAILABLE') throw error;
        payment = { payment_status: 'failed', error: error.message };
      }
    }
    const fresh = await NeighbourBooking.findById(booking._id).lean();
    if (fresh.status === 'requested') kit().notify(owner, { title: 'New rental request', body: `${titleOf(v)} from ${kit().when(fresh)}: accept or decline within ${REQUEST_ANSWER_HOURS} hours.`, link: kit().bookingLink(fresh) });
    if (fresh.status === 'confirmed') kit().notify(owner, { title: 'New rental', body: `${titleOf(v)} from ${kit().when(fresh)} is booked and paid.`, link: kit().bookingLink(fresh) });
    return { booking: await kit().view(fresh, me._id), payment };
  }

  /** The customer answers the extra charges at return: accept (settled now) or dispute (KitchenLink decides). */
  async answerCharges(actor, id, body = {}) {
    const me = await neighbourService.context(actor);
    const booking = await kit().find(me, id, { as: 'customer' });
    if (booking.kind !== 'rental' || booking.status !== 'returned' || booking.rental?.charges_status !== 'pending') {
      throw ApiError.conflict('There are no charges waiting for your answer.', 'INVALID_TRANSITION');
    }
    const decision = str(body.decision);
    if (!['accept', 'dispute'].includes(decision)) throw ApiError.badRequest('Accept the charges or dispute them.', { decision: 'accept or dispute' });
    if (decision === 'accept') {
      const done = await this.#settle(booking, booking.rental.extra_charges_rwf || 0, { by: 'customer', status: 'accepted' });
      return { booking: await kit().view(done, me._id) };
    }
    const note = clean(body.note, 500);
    if (note.length < 3) throw ApiError.badRequest('Say what you disagree with.', { note: 'at least 3 characters' });
    const updated = await NeighbourBooking.findOneAndUpdate(
      { _id: booking._id, status: 'returned', 'rental.charges_status': 'pending' },
      { $set: { 'rental.charges_status': 'disputed', 'rental.dispute': { note, at: new Date() } }, $push: { history: { status: 'returned', at: new Date(), by: 'customer', note: `Charges disputed: ${note}` } } },
      { returnDocument: 'after' }
    ).lean();
    if (!updated) throw ApiError.conflict('This rental was just updated. Refresh and try again.', 'INVALID_TRANSITION');
    const people = await kit().people([booking.provider_identity_id]);
    kit().notify(people.get(String(booking.provider_identity_id)), { title: 'Charges disputed', body: `${booking.reference}: the customer disputes the extra charges. KitchenLink will decide.`, link: kit().bookingLink(booking) });
    runInBackground('carRental: notifyAdmin', notificationService.notifyAdmin({ type: 'general', title: 'Rental charges disputed', body: `${booking.reference} (${booking.service?.name}): ${note}`, link: '/admin-dashboard/money/service-bookings?kind=disputed' }));
    return { booking: await kit().view(updated, me._id) };
  }

  /* -------------------------------- providers ------------------------------- */

  async mine(actor) {
    const me = await neighbourService.context(actor);
    const settings = await catalogue.settings();
    const [list, provider] = await Promise.all([
      RentalVehicle.find({ provider_identity_id: me._id, deleted_at: null }).sort({ created_at: -1 }).lean(),
      NeighbourProvider.findOne({ identity_id: me._id }).lean(),
    ]);
    const holds = await this.#holdsOf(list.map((v) => v._id));
    return {
      vehicles: list.map((v) => this.#serialize(v, { owner: me, mine: true, holds: holds.get(String(v._id)) || [] })),
      agreement: agreementView(provider?.rental),
      settings: { car_rental: settings.car_rental !== false, review: settings.car_rental_review === true },
      limits: { vehicles: VEHICLES_PER_PROVIDER, images: IMAGES_MAX },
      choices: { categories: VEHICLE_CATEGORIES.map((key) => ({ key, label: CATEGORY_LABELS[key] })), transmissions: TRANSMISSIONS, fuels: FUELS, fuel_levels: FUEL_LEVELS, statuses: VEHICLE_STATUSES },
    };
  }

  async create(actor, body = {}) {
    const me = await neighbourService.context(actor);
    const settings = await this.#on();
    const count = await RentalVehicle.countDocuments({ provider_identity_id: me._id, deleted_at: null });
    if (count >= VEHICLES_PER_PROVIDER) throw ApiError.conflict(`You can list up to ${VEHICLES_PER_PROVIDER} vehicles.`, 'TOO_MANY_VEHICLES');
    const data = parseVehicle(body);
    const images = [];
    const image = await this.#image(body);
    if (image) images.push({ id: newId(), url: image });
    const v = await RentalVehicle.create({
      ...data,
      images,
      provider_identity_id: me._id,
      review: settings.car_rental_review ? { status: 'pending', note: '', at: null } : { status: 'active', note: '', at: null },
    });
    if (settings.car_rental_review) {
      runInBackground('carRental: notifyAdmin', notificationService.notifyAdmin({ type: 'general', title: 'Vehicle to review', body: `${titleOf(v)} was listed for rent.`, link: '/admin-dashboard/nearby-services/vehicles' }));
    }
    return { vehicle: await this.#viewMine(v.toObject(), me) };
  }

  async update(actor, id, body = {}) {
    const me = await neighbourService.context(actor);
    await this.#on();
    const v = await this.#ownVehicle(me, id);
    const data = parseVehicle(body, v);
    const updated = await RentalVehicle.findByIdAndUpdate(v._id, { $set: data }, { returnDocument: 'after' }).lean();
    return { vehicle: await this.#viewMine(updated, me) };
  }

  async remove(actor, id) {
    const me = await neighbourService.context(actor);
    const v = await this.#ownVehicle(me, id);
    const open = await NeighbourBooking.countDocuments({ vehicle_id: v._id, status: { $in: OPEN_RENTAL } });
    if (open) throw ApiError.conflict('This car has rentals still open. Finish or cancel them first, or set it to "Not offered".', 'VEHICLE_HAS_RENTALS');
    await RentalVehicle.updateOne({ _id: v._id }, { $set: { deleted_at: new Date(), published: false } });
    return { ok: true };
  }

  async #image(body, file = null) {
    if (file) return resolveImageUrl({ file });
    if (!body.image_base64 && !body.image_url) return null;
    return (await resolveImageUrl({ image_url: body.image_url, image_base64: body.image_base64 })) || null;
  }

  async addImage(actor, id, body = {}, file = null) {
    const me = await neighbourService.context(actor);
    const v = await this.#ownVehicle(me, id);
    if ((v.images || []).length >= IMAGES_MAX) throw ApiError.conflict(`A car can have up to ${IMAGES_MAX} photos.`, 'TOO_MANY_IMAGES');
    const url = await this.#image(body, file);
    if (!url) throw ApiError.badRequest('Choose a photo.', { image: 'a JPEG, PNG or WebP image' });
    const updated = await RentalVehicle.findByIdAndUpdate(v._id, { $push: { images: { id: newId(), url } } }, { returnDocument: 'after' }).lean();
    return { vehicle: await this.#viewMine(updated, me) };
  }

  async removeImage(actor, id, imageId) {
    const me = await neighbourService.context(actor);
    const v = await this.#ownVehicle(me, id);
    const updated = await RentalVehicle.findByIdAndUpdate(v._id, { $pull: { images: { id: str(imageId) } } }, { returnDocument: 'after' }).lean();
    return { vehicle: await this.#viewMine(updated, me) };
  }

  async addBlock(actor, id, body = {}) {
    const me = await neighbourService.context(actor);
    const v = await this.#ownVehicle(me, id);
    const from = dateOf(body.from, 'from', 'Choose when it starts.');
    const to = dateOf(body.to, 'to', 'Choose when it ends.');
    if (to <= from) throw ApiError.badRequest('The end must be after the start.', { to: 'after from' });
    if (to.getTime() - from.getTime() > 366 * 86400000) throw ApiError.badRequest('Block a year at most at once.', { to: 'sooner' });
    const reason = BLOCK_REASONS.includes(body.reason) ? body.reason : 'unavailable';
    const rented = await NeighbourBooking.findOne({ vehicle_id: v._id, slot_hold: true, status: { $in: HOLDING }, starts_at: { $lt: to }, block_end: { $gt: from } }).select('reference').lean();
    if (rented) throw ApiError.conflict(`The car is booked then (${rented.reference}). Cancel that rental first or choose other dates.`, 'VEHICLE_TAKEN');
    if ((v.blocked || []).length >= 30) throw ApiError.conflict('Remove some old blocked periods first.', 'TOO_MANY_BLOCKS');
    const updated = await RentalVehicle.findByIdAndUpdate(v._id, { $push: { blocked: { id: newId(), from, to, reason, note: clean(body.note, 120) } } }, { returnDocument: 'after' }).lean();
    return { vehicle: await this.#viewMine(updated, me) };
  }

  async removeBlock(actor, id, blockId) {
    const me = await neighbourService.context(actor);
    const v = await this.#ownVehicle(me, id);
    const updated = await RentalVehicle.findByIdAndUpdate(v._id, { $pull: { blocked: { id: str(blockId) } } }, { returnDocument: 'after' }).lean();
    return { vehicle: await this.#viewMine(updated, me) };
  }

  async updateAgreement(actor, body = {}) {
    const me = await neighbourService.context(actor);
    const rental = parseAgreement(body);
    const provider = await NeighbourProvider.findOneAndUpdate({ identity_id: me._id }, { $set: { rental } }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }).lean();
    return { agreement: agreementView(provider.rental) };
  }

  async #ownRental(me, id) {
    const booking = await kit().find(me, id, { as: 'provider' });
    if (booking.kind !== 'rental') throw ApiError.notFound('Rental not found.');
    return booking;
  }

  /** The owner accepts a request: the customer then has a while to pay. */
  async accept(actor, id) {
    const me = await neighbourService.context(actor);
    await kit().expireStale();
    const booking = await this.#ownRental(me, id);
    if (booking.status !== 'requested') throw ApiError.conflict(booking.status === 'expired' ? 'This request expired.' : 'This request was already answered.', 'INVALID_TRANSITION');
    const expires = new Date(Math.min(Date.now() + Math.max(ACCEPTED_PAY_MINUTES, P().payWithinMinutes) * 60000, new Date(booking.starts_at).getTime()));
    const updated = await NeighbourBooking.findOneAndUpdate(
      { _id: booking._id, status: 'requested' },
      { $set: { status: 'pending_payment', expires_at: expires }, $push: { history: { status: 'pending_payment', at: new Date(), by: 'provider', note: 'Accepted' } } },
      { returnDocument: 'after' }
    ).lean();
    if (!updated) throw ApiError.conflict('This rental was just updated. Refresh and try again.', 'INVALID_TRANSITION');
    const people = await kit().people([booking.customer_identity_id]);
    kit().notify(people.get(String(booking.customer_identity_id)), { title: 'Rental accepted', body: `${booking.service?.name} from ${kit().when(booking)} is accepted. Pay ${fmt(booking.price_rwf)} to confirm it.`, link: kit().bookingLink(booking) });
    return { booking: await kit().view(updated, me._id) };
  }

  /** Handover and return photos, added one by one before the record is saved. */
  async addPhoto(actor, id, query = {}, body = {}, file = null) {
    const me = await neighbourService.context(actor);
    const booking = await this.#ownRental(me, id);
    const stage = query.stage === 'return' || body.stage === 'return' ? 'return' : 'pickup';
    if (stage === 'pickup' && booking.status !== 'confirmed') throw ApiError.conflict('Add handover photos before handing over the car.', 'INVALID_TRANSITION');
    if (stage === 'return' && booking.status !== 'active') throw ApiError.conflict('Add return photos while the car is out.', 'INVALID_TRANSITION');
    if ((booking.rental?.photos || []).filter((p) => p.stage === stage).length >= PHOTOS_MAX) throw ApiError.conflict(`Up to ${PHOTOS_MAX} photos.`, 'TOO_MANY_IMAGES');
    const url = await this.#image(body, file);
    if (!url) throw ApiError.badRequest('Choose a photo.', { image: 'a JPEG, PNG or WebP image' });
    const updated = await NeighbourBooking.findByIdAndUpdate(booking._id, { $push: { 'rental.photos': { id: newId(), stage, url, at: new Date() } } }, { returnDocument: 'after' }).lean();
    return { booking: await kit().view(updated, me._id) };
  }

  #condition(body, field) {
    const fuel = str(body.fuel_level);
    if (!FUEL_LEVELS.includes(fuel)) throw ApiError.badRequest('Choose the fuel level.', { fuel_level: FUEL_LEVELS.join(', ') });
    return {
      at: new Date(),
      mileage_km: int(body.mileage_km, 'mileage_km', 0, 3000000, { allowNull: false, message: `Enter the mileage on the dashboard at ${field}.` }),
      fuel_level: fuel,
      condition: clean(body.condition, 500),
      damage: clean(body.damage, 500),
    };
  }

  /** The car goes out: the customer's code proves it is them. */
  async handover(actor, id, body = {}) {
    const me = await neighbourService.context(actor);
    const booking = await this.#ownRental(me, id);
    if (booking.status !== 'confirmed' || booking.payment_status !== 'paid') throw ApiError.conflict('Hand over the car once the rental is paid and confirmed.', 'INVALID_TRANSITION');
    if (str(body.code).trim() !== booking.confirmation_code) throw ApiError.badRequest('That code is not right. Ask the customer for the code in their booking.', { code: 'the customer\'s 4-digit code' });
    const record = { ...this.#condition(body, 'pickup'), photos: (booking.rental?.photos || []).filter((p) => p.stage === 'pickup').map((p) => p.url) };
    const updated = await NeighbourBooking.findOneAndUpdate(
      { _id: booking._id, status: 'confirmed' },
      { $set: { status: 'active', 'rental.pickup': record }, $push: { history: { status: 'active', at: new Date(), by: 'provider', note: 'Car handed over' } } },
      { returnDocument: 'after' }
    ).lean();
    if (!updated) throw ApiError.conflict('This rental was just updated. Refresh and try again.', 'INVALID_TRANSITION');
    const people = await kit().people([booking.customer_identity_id]);
    kit().notify(people.get(String(booking.customer_identity_id)), { title: 'Enjoy the drive', body: `${booking.reference}: the car was handed over at ${record.mileage_km} km. Bring it back by ${new Date(booking.ends_at).toISOString().slice(0, 16).replace('T', ' ')} UTC.`, link: kit().bookingLink(booking) });
    return { booking: await kit().view(updated, me._id) };
  }

  /** The car comes back: its condition and any extra charges (taken from the deposit). */
  async recordReturn(actor, id, body = {}) {
    const me = await neighbourService.context(actor);
    const booking = await this.#ownRental(me, id);
    if (booking.status !== 'active') throw ApiError.conflict('Only a car that is out can be returned.', 'INVALID_TRANSITION');
    const record = { ...this.#condition(body, 'return'), photos: (booking.rental?.photos || []).filter((p) => p.stage === 'return').map((p) => p.url) };
    const startKm = booking.rental?.pickup?.mileage_km ?? 0;
    if (record.mileage_km < startKm) throw ApiError.badRequest(`The mileage can't be lower than at pickup (${startKm} km).`, { mileage_km: `at least ${startKm}` });
    const charges = (Array.isArray(body.charges) ? body.charges : []).slice(0, 10).map((c, i) => {
      const label = clean(c.label, 80);
      if (!label) throw ApiError.badRequest('Say what each charge is for.', { [`charges.${i}.label`]: 'required' });
      return { id: newId(), label, amount_rwf: money(c.amount_rwf, `charges.${i}.amount_rwf`, { required: true, min: 1 }), note: clean(c.note, 200), kind: 'provider' };
    });
    const km = mileageCharge(booking.rental || {}, startKm, record.mileage_km);
    if (km) charges.unshift({ id: newId(), ...km, kind: 'mileage' });
    const total = charges.reduce((s, c) => s + c.amount_rwf, 0);
    const deposit = Math.min(booking.rental?.deposit_rwf || 0, Math.max(0, kit().heldOf(booking) - (booking.rental?.charges_rwf || 0)));
    if (total > deposit) {
      throw ApiError.badRequest(`Extra charges are taken from the deposit, so they can be at most ${fmt(deposit)}. Settle anything more with the customer directly.`, { charges: `at most ${deposit} RWF in all` });
    }
    const vehicle = await RentalVehicle.findById(booking.vehicle_id).select('buffer_minutes').lean();
    const blockEnd = new Date(Date.now() + (vehicle?.buffer_minutes ?? 0) * 60000);
    const updated = await NeighbourBooking.findOneAndUpdate(
      { _id: booking._id, status: 'active' },
      {
        $set: { status: 'returned', block_end: blockEnd, 'rental.return': record, 'rental.extra_charges': charges, 'rental.extra_charges_rwf': total, 'rental.charges_status': total > 0 ? 'pending' : 'none' },
        $push: { history: { status: 'returned', at: new Date(), by: 'provider', note: total > 0 ? `Extra charges ${fmt(total)}` : 'No extra charges' } },
      },
      { returnDocument: 'after' }
    ).lean();
    if (!updated) throw ApiError.conflict('This rental was just updated. Refresh and try again.', 'INVALID_TRANSITION');
    const people = await kit().people([booking.customer_identity_id]);
    const customer = people.get(String(booking.customer_identity_id));
    if (total === 0) {
      const done = await this.#settle(updated, 0, { by: 'provider', status: 'none' });
      return { booking: await kit().view(done, me._id) };
    }
    kit().notify(customer, { title: 'Extra charges to check', body: `${booking.reference}: the owner added ${fmt(total)} of extra charges, taken from your deposit. Accept or dispute them.`, link: kit().bookingLink(booking) });
    return { booking: await kit().view(updated, me._id) };
  }

  /**
   * The end of a rental: the rental charges plus `extraRwf` go to the owner
   * (less the platform fee), the rest of what was paid (the deposit, minus
   * those charges) goes back to the customer.
   */
  async #settle(booking, extraRwf, { by, status, note = '' }) {
    const done = await NeighbourBooking.findOneAndUpdate(
      { _id: booking._id, status: 'returned' },
      { $set: { status: 'completed', 'rental.charges_status': status, 'rental.charges_taken_rwf': extraRwf, ...(note ? { 'rental.resolution': { note, at: new Date(), charges_rwf: extraRwf } } : {}) }, $push: { history: { status: 'completed', at: new Date(), by, note: note || '' } } },
      { returnDocument: 'after' }
    ).lean();
    if (!done) throw ApiError.conflict('This rental was just updated. Refresh and try again.', 'INVALID_TRANSITION');
    const claimed = await kit().claim(done._id);
    if (claimed && claimed.payment_status === 'paid') {
      const held = kit().heldOf(claimed);
      const toOwner = Math.min(held, (claimed.rental?.charges_rwf || 0) + extraRwf);
      const { earning, fee } = await kit().creditProvider(claimed, toOwner, `Rental ${claimed.reference}`);
      const back = await kit().openRefund(claimed, held - toOwner, { by: 'system', reason: 'Deposit back' });
      await NeighbourBooking.updateOne({ _id: claimed._id }, { $set: { provider_earning_rwf: earning, platform_fee_rwf: fee, fee_rwf: extraRwf, 'rental.deposit_refund_rwf': back } });
    }
    const fresh = await NeighbourBooking.findById(done._id).lean();
    const people = await kit().people([fresh.provider_identity_id, fresh.customer_identity_id]);
    kit().notify(people.get(String(fresh.provider_identity_id)), { title: 'Rental finished', body: `${fresh.reference}: ${fmt(fresh.provider_earning_rwf || 0)} was added to your balance.`, link: kit().bookingLink(fresh) });
    kit().notify(people.get(String(fresh.customer_identity_id)), { title: 'Rental finished', body: `${fresh.reference}: ${fmt(fresh.rental?.deposit_refund_rwf || 0)} of your deposit is on its way back. Thank you!`, link: kit().bookingLink(fresh) });
    return fresh;
  }

  /* --------------------------------- admin --------------------------------- */

  async adminVehicles(query = {}) {
    const filter = { deleted_at: null };
    if (['active', 'pending', 'paused'].includes(query.review)) filter['review.status'] = query.review;
    const q = clean(query.q, 40).toLowerCase();
    if (q) filter.$or = [{ search: new RegExp(escapeRegex(q), 'i') }, { registration: new RegExp(escapeRegex(q.toUpperCase()), 'i') }];
    const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
    const [list, total] = await Promise.all([
      RentalVehicle.find(filter).sort({ created_at: -1 }).skip((page - 1) * 50).limit(50).lean(),
      RentalVehicle.countDocuments(filter),
    ]);
    const [owners, holds] = await Promise.all([kit().people(list.map((v) => v.provider_identity_id)), this.#holdsOf(list.map((v) => v._id))]);
    const rentals = await NeighbourBooking.aggregate([{ $match: { vehicle_id: { $in: list.map((v) => v._id) } } }, { $group: { _id: '$vehicle_id', n: { $sum: 1 } } }]);
    const rentalsOf = new Map(rentals.map((r) => [String(r._id), r.n]));
    const settings = await catalogue.settings();
    return {
      items: list.map((v) => ({ ...this.#serialize(v, { owner: owners.get(String(v.provider_identity_id)), mine: true, holds: holds.get(String(v._id)) || [] }), rentals_count: rentalsOf.get(String(v._id)) || 0, created_at: v.created_at })),
      meta: { page, limit: 50, total },
      settings: { car_rental: settings.car_rental !== false, car_rental_review: settings.car_rental_review === true },
    };
  }

  async adminReviewVehicle(admin, id, body = {}, req) {
    const decision = str(body.decision);
    if (!['activate', 'pause'].includes(decision)) throw ApiError.badRequest('Choose activate or pause.', { decision: 'activate or pause' });
    const note = clean(body.note, 300);
    if (decision === 'pause' && note.length < 3) throw ApiError.badRequest('Say why the vehicle is paused: the owner sees it.', { note: 'at least 3 characters' });
    const v = await RentalVehicle.findOne({ _id: parseObjectId(id, 'id'), deleted_at: null }).lean();
    if (!v) throw ApiError.notFound('Vehicle not found.');
    const updated = await RentalVehicle.findByIdAndUpdate(v._id, { $set: { review: { status: decision === 'activate' ? 'active' : 'paused', note, at: new Date() } } }, { returnDocument: 'after' }).lean();
    await require('./adminActionLogService').record(admin, {
      action: decision === 'activate' ? 'neighbour.vehicle_activated' : 'neighbour.vehicle_paused',
      target_type: 'rental_vehicle',
      target_id: String(v._id),
      target_label: `${titleOf(v)} (${v.registration})`,
      metadata: { note },
    }, req).catch(() => null);
    const owner = await AccountIdentity.findById(v.provider_identity_id).lean();
    kit().notify(owner, decision === 'activate'
      ? { title: 'Vehicle approved', body: `${titleOf(v)} is now shown to customers.`, link: '/neighbour/services?tab=mine&mine=cars' }
      : { title: 'Vehicle paused', body: `KitchenLink paused ${titleOf(v)}: ${note}`, link: '/neighbour/services?tab=mine&mine=cars' });
    const holds = await this.#holdsOf([v._id]);
    return { vehicle: this.#serialize(updated, { owner, mine: true, holds: holds.get(String(v._id)) || [] }) };
  }

  /** KitchenLink settles disputed charges: how much of them the owner keeps. */
  async adminResolveCharges(admin, id, body = {}, req) {
    const booking = await NeighbourBooking.findOne({ _id: parseObjectId(id, 'id'), kind: 'rental' }).lean();
    if (!booking) throw ApiError.notFound('Rental not found.');
    if (booking.status !== 'returned' || !['disputed', 'pending'].includes(booking.rental?.charges_status)) throw ApiError.conflict('There are no charges to settle on this rental.', 'INVALID_TRANSITION');
    const max = booking.rental.extra_charges_rwf || 0;
    const amount = money(body.charges_rwf, 'charges_rwf', { required: true });
    if (amount > max) throw ApiError.badRequest(`At most the charges asked for (${fmt(max)}).`, { charges_rwf: `0 to ${max}` });
    const note = clean(body.note, 300);
    if (note.length < 3) throw ApiError.badRequest('Say why: both sides see it.', { note: 'at least 3 characters' });
    const done = await this.#settle(booking, amount, { by: 'admin', status: 'resolved', note });
    await require('./adminActionLogService').record(admin, {
      action: 'neighbour.rental_charges_resolved', target_type: 'neighbour_booking', target_id: String(booking._id), target_label: booking.reference, metadata: { charges_rwf: amount, asked_rwf: max, note },
    }, req).catch(() => null);
    const people = await kit().people([done.provider_identity_id, done.customer_identity_id]);
    return { booking: kit().serialize(done, null, people) };
  }
}

module.exports = new CarRentalService();
module.exports.FUEL_LEVELS = FUEL_LEVELS;
