const crypto = require('crypto');
const config = require('../config');
const ApiError = require('../utils/ApiError');
const { escapeRegex } = require('../utils/regex');
const { parseObjectId } = require('../utils/adminValidators');
const { normalizePhone } = require('../utils/validators');
const { runInBackground, logFailure } = require('../utils/background');
const {
  AccountIdentity,
  NeighbourListing,
  NeighbourBooking,
  NeighbourProvider,
  Payment,
  Refund,
  Transaction,
  Withdrawal,
  RentalVehicle,
} = require('../models');
const paypackService = require('./paypackService');
const notificationService = require('./notificationService');
const { activeProvider } = require('./payoutProviders');
const neighbourService = require('./neighbourService');
const catalogue = require('./neighbour/serviceCatalogService');
const { priceService, priceBooking, fromPrice, priceLabel, modelOf, activeDiscount, discountedFromPrice, rwandaToday } = require('./neighbour/servicePricing');
const { parseServiceConfig, parseDiscount } = require('./neighbour/serviceConfig');
const { equivalents, amountEquivalents, publicCurrencies } = require('./neighbour/serviceCurrencies');
const { resolveImageUrl } = require('../utils/uploads');
const DEFAULT_CATALOGUE = require('./neighbour/defaultServiceCatalogue');

/**
 * MY NEIGHBOUR → NEARBY SERVICES (Phase 1): barbers, salons, laundry, car
 * wash, home cleaning, spa, and any service a provider adds themselves.
 *
 * A provider lists a service with a fixed price, how long it takes, where it
 * is and weekly opening hours. The server works out the free slots. The
 * customer picks one and pays by mobile money in the app (Paypack, or
 * simulated in development), and the booking is confirmed when the money
 * arrives. The money is HELD until the job is done: then the provider's share
 * goes to their balance and the platform keeps its fee
 * (SERVICE_PLATFORM_FEE_PERCENT), like TAXI. Cancellations: free until
 * `freeCancelMinutes` before the slot, then `lateCancelFeePercent` goes to the
 * provider; a provider who cancels refunds everything. Refunds go through the
 * normal refunds queue, payouts through an admin with the transfer reference.
 */

const P = () => config.neighbourServices;
const platformFee = (amount) => Math.round((amount * P().platformFeePercent) / 100);
const RWANDA_OFFSET_MS = 2 * 60 * 60 * 1000;
const PAGE_SIZE = 20;
const SCAN_LIMIT = 300;
const PRICE_MIN = 100;
const PRICE_MAX = 5000000;
const DURATION_MIN = 10;
const DURATION_MAX = 600;
const LISTINGS_PER_PROVIDER = 30;
const UNPAID_PER_CUSTOMER = 3;
const SLOT_LEAD_MINUTES = 30;
const QUOTES_OPEN_PER_CUSTOMER = 5;
const QUOTE_VALID_DAYS = 3;
const QUOTE_VALID_DAYS_MAX = 14;
const QUOTE_MINUTES_MIN = 15;
const QUOTE_STATUSES = ['quote_requested', 'quoted'];
/** The price change still waiting: the customer's answer, or their payment of the difference. */
const pendingAdjustment = (booking) => (booking.adjustments || []).find((a) => a.status === 'pending' || a.status === 'awaiting_payment') || null;
/** What KitchenLink holds for a booking: paid, minus what went back. */
const heldOf = (booking) => Math.max(0, (booking.paid_rwf || 0) - (booking.refunded_rwf || 0));
const HOUR_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * The starting categories (the database's ServiceCategory is the source of
 * truth; admins add more). Kept for older callers and as the label fallback.
 */
const CATEGORIES = DEFAULT_CATALOGUE.CATEGORIES.map((c) => ({
  key: c.key,
  name: c.name,
  services: DEFAULT_CATALOGUE.TEMPLATES.filter((t) => t.category_key === c.key).map((t) => t.name),
}));
// key → name of every category (inactive ones too, for old bookings), refreshed from the database.
let categoryNames = new Map(CATEGORIES.map((c) => [c.key, c.name]));
const categoryLabel = (listing) => (listing.category === 'other' ? listing.category_name || 'Other' : categoryNames.get(listing.category) || 'Other');
/** The active categories (key → category) and the platform switches, for validating a service. */
// Whether providers' discounts apply (the platform switch), as last read.
let discountsOn = true;
// The currencies prices are also shown in (display only), as last read.
let shownCurrencies = [];
/** How prices are worked out today: Rwanda's date and the discounts switch. */
const pricingOpts = (settings = null) => ({ today: rwandaToday(), discounts: settings ? settings.discounts !== false : discountsOn });
async function catalogueContext() {
  const [all, settings] = await Promise.all([catalogue.categories({ all: true }), catalogue.settings()]);
  categoryNames = new Map(all.map((c) => [c.key, c.name]));
  discountsOn = settings.discounts !== false;
  shownCurrencies = (settings.currencies || []).filter((c) => c.active !== false);
  return { categories: new Map(all.filter((c) => c.active !== false).map((c) => [c.key, c])), settings };
}
const MAX_BOOKING_MINUTES = 720;
const MAX_MORE_SERVICES = 4;
// Monday to Saturday, 08:00 to 18:00.
const DEFAULT_HOURS = [1, 2, 3, 4, 5, 6].map((day) => ({ day, open: '08:00', close: '18:00' }));

const str = (value) => (typeof value === 'string' ? value : value == null ? '' : String(value));
const clean = (value, max) => str(value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const minutesOf = (hhmm) => {
  const [, h, m] = HOUR_RE.exec(hhmm);
  return Number(h) * 60 + Number(m);
};
const pad = (n) => String(n).padStart(2, '0');
const hhmm = (minutes) => `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
/** Rwanda date ("YYYY-MM-DD"), weekday and minutes after midnight of a moment. */
const rwanda = (date) => {
  const local = new Date(new Date(date).getTime() + RWANDA_OFFSET_MS);
  return {
    date: `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}`,
    day: local.getUTCDay(),
    minutes: local.getUTCHours() * 60 + local.getUTCMinutes(),
  };
};
const fromRwanda = (dateStr, minutes) => {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 0, minutes) - RWANDA_OFFSET_MS);
};
const distanceKm = (a, b) => {
  const rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
};
const reference = () => `SV-${crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 6)}`;
const payRef = (prefix) => `${prefix}-${Date.now()}-${crypto.randomInt(100000, 999999)}`;
const personOf = (identity) => (identity ? { handle: identity.neighbour?.handle || null, display_name: identity.neighbour?.display_name || 'Someone' } : null);
const notify = (identity, payload) => {
  if (identity) neighbourService.notifyIdentity(identity, { type: 'service_booking', ...payload });
};
const bookingLink = (booking) => `/neighbour/services?booking=${booking._id}`;

/* ------------------------------ validation ------------------------------ */

function parseHours(raw) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 14) throw ApiError.badRequest('Choose your opening hours.', { hours: 'a list of up to 14 { day, open, close }' });
  const hours = raw.map((h) => {
    const day = Number(h?.day);
    const open = str(h?.open);
    const close = str(h?.close);
    if (!Number.isInteger(day) || day < 0 || day > 6 || !HOUR_RE.test(open) || !HOUR_RE.test(close) || minutesOf(close) <= minutesOf(open)) {
      throw ApiError.badRequest('Each day needs an opening time before its closing time.', { hours: 'day 0-6, open and close as HH:MM, open before close' });
    }
    return { day, open, close };
  });
  if (!hours.length) throw ApiError.badRequest('Choose at least one day you are open.', { hours: 'at least one day' });
  return hours;
}

function parseListing(body, existing = null, ctx = { categories: new Map(), settings: {} }) {
  const out = {};
  const has = (key) => body[key] !== undefined;
  if (!existing || has('category')) {
    const category = str(body.category).trim();
    if (category !== 'other' && !ctx.categories.has(category)) throw ApiError.badRequest('Choose a category.', { category: `one of ${[...ctx.categories.keys(), 'other'].join(', ')}` });
    if (category === 'other' && ctx.settings.custom_services === false && category !== existing?.category) {
      throw ApiError.forbidden('New categories are not open right now. Choose one of the categories.', 'CUSTOM_SERVICES_CLOSED');
    }
    out.category = category;
  }
  const category = out.category || existing?.category;
  if (category === 'other') {
    if (!existing || has('category_name') || has('category')) {
      const name = clean(body.category_name, 40);
      if (name.length < 2) throw ApiError.badRequest('Name your category (for example Tailoring).', { category_name: '2-40 characters' });
      out.category_name = name;
    }
  } else if (out.category) {
    out.category_name = '';
  }
  if (!existing || has('name')) {
    const name = clean(body.name, 60);
    if (name.length < 2) throw ApiError.badRequest('Give the service a name.', { name: '2-60 characters' });
    out.name = name;
  }
  if (has('description')) out.description = clean(body.description, 300);
  // How it is priced (service menus). Without `pricing` a service stays FIXED at price_rwf.
  Object.assign(out, parseServiceConfig(body, existing));
  const pricing = out.pricing || existing?.pricing;
  const model = pricing?.model || 'FIXED';
  const fixedPrice = (raw) => {
    const price = Number(raw);
    if (!Number.isInteger(price) || price < PRICE_MIN || price > PRICE_MAX) {
      throw ApiError.badRequest(`Set a fixed price from ${PRICE_MIN} to ${PRICE_MAX} RWF.`, { price_rwf: `whole RWF, ${PRICE_MIN}-${PRICE_MAX}` });
    }
    return price;
  };
  if (!pricing) {
    if (!existing || has('price_rwf')) out.price_rwf = fixedPrice(body.price_rwf);
  } else if (has('price_rwf') && !out.pricing) {
    // An older app changing the price of a service priced by its menu.
    if (model !== 'FIXED') throw ApiError.badRequest('This service is priced by its choices: change the prices there.', { price_rwf: 'set by pricing' });
    out.pricing = { ...pricing, price_rwf: fixedPrice(body.price_rwf) };
  }
  if (pricing) {
    const category = ctx.categories.get(out.category || existing?.category);
    if (category?.pricing_models?.length && !category.pricing_models.includes(model) && (out.pricing || out.category)) {
      throw ApiError.badRequest('This category does not allow that way of pricing.', { 'pricing.model': category.pricing_models.join(', ') });
    }
    if (model === 'QUOTATION' && ctx.settings.quotations === false && out.pricing) {
      throw ApiError.forbidden('Quotations are not open right now. Choose another way of pricing.', 'QUOTATIONS_CLOSED');
    }
    if (model === 'DURATION' && out.pricing) out.duration_minutes = Math.min(...out.pricing.durations.map((d) => d.minutes));
  }
  if (has('discount')) {
    const discount = parseDiscount(body.discount, { model });
    if (discount && ctx.settings.discounts === false) throw ApiError.forbidden('Discounts are not open right now.', 'DISCOUNTS_CLOSED');
    out.discount = discount;
  } else if (model === 'QUOTATION' && existing?.discount) {
    out.discount = null; // a quotation has no discount
  }
  if ((!existing && model !== 'DURATION') || (has('duration_minutes') && model !== 'DURATION')) {
    const minutes = Number(body.duration_minutes);
    if (!Number.isInteger(minutes) || minutes < DURATION_MIN || minutes > DURATION_MAX || minutes % 5 !== 0) {
      throw ApiError.badRequest(`Say how long it takes: ${DURATION_MIN} minutes to ${DURATION_MAX / 60} hours.`, { duration_minutes: `${DURATION_MIN}-${DURATION_MAX}, in steps of 5` });
    }
    out.duration_minutes = minutes;
  }
  if (!existing || has('location')) {
    const loc = body.location && typeof body.location === 'object' ? body.location : {};
    const label = clean(loc.label, 120);
    if (label.length < 2) throw ApiError.badRequest('Say where you offer the service.', { 'location.label': '2-120 characters' });
    const lat = loc.lat === undefined || loc.lat === null || loc.lat === '' ? null : Number(loc.lat);
    const lng = loc.lng === undefined || loc.lng === null || loc.lng === '' ? null : Number(loc.lng);
    if ((lat === null) !== (lng === null) || (lat !== null && (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180))) {
      throw ApiError.badRequest('Pick the place on the map again.', { location: 'lat and lng together, valid numbers' });
    }
    out.location = { label, lat, lng };
  }
  const hours = parseHours(body.hours);
  if (hours) out.hours = hours;
  else if (!existing) out.hours = DEFAULT_HOURS;
  const duration = out.duration_minutes || existing?.duration_minutes;
  const finalHours = out.hours || existing?.hours || [];
  if (duration && finalHours.length && !finalHours.some((h) => minutesOf(h.close) - minutesOf(h.open) >= duration)) {
    throw ApiError.badRequest('Your opening hours are shorter than the service takes.', { hours: 'at least one day as long as the service' });
  }
  if (has('status')) {
    if (!['active', 'paused', 'draft'].includes(body.status)) throw ApiError.badRequest('Choose on, paused or draft.', { status: 'active, paused or draft' });
    out.status = body.status;
  }
  if (has('team_member_ids')) {
    if (!Array.isArray(body.team_member_ids) || body.team_member_ids.length > 30) throw ApiError.badRequest('Choose who does this service.', { team_member_ids: 'a list of team member ids' });
    out.team_member_ids = [...new Set(body.team_member_ids.map(str))];
  }
  if (pricing || out.pricing) {
    const merged = { ...existing, ...out };
    out.price_rwf = fromPrice(merged);
  }
  return out;
}

const searchText = (listing) => [listing.name, categoryLabel(listing), listing.description, listing.location?.label].join(' ').toLowerCase();

class NearbyServicesService {
  constructor() {
    this.CATEGORIES = CATEGORIES;
  }

  policy() {
    return {
      platform_fee_percent: P().platformFeePercent,
      free_cancel_minutes: P().freeCancelMinutes,
      late_cancel_fee_percent: P().lateCancelFeePercent,
      pay_within_minutes: P().payWithinMinutes,
      booking_days_ahead: P().bookingDaysAhead,
      min_payout_rwf: P().minPayoutRwf,
      payment_methods: ['mobile_money'],
    };
  }

  /* ------------------------------ catalogue ------------------------------ */

  /** The categories (from the catalogue), then categories providers added themselves. */
  async categories(actor) {
    await neighbourService.context(actor);
    const { categories, settings } = await catalogueContext();
    const templates = await catalogue.templates();
    const custom = await NeighbourListing.aggregate([
      { $match: { category: 'other', status: 'active', deleted_at: null } },
      { $group: { _id: { $toLower: '$category_name' }, name: { $first: '$category_name' }, count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 20 },
    ]);
    const counts = await NeighbourListing.aggregate([
      { $match: { status: 'active', deleted_at: null, category: { $ne: 'other' } } },
      { $group: { _id: '$category', count: { $sum: 1 } } },
    ]);
    const countOf = new Map(counts.map((c) => [c._id, c.count]));
    return {
      categories: [...categories.values()].map((c) => ({
        ...catalogue.serializeCategory(c, { count: countOf.get(c.key) || 0 }),
        suggestions: templates.filter((t) => t.category_key === c.key).map((t) => t.name),
        templates_count: templates.filter((t) => t.category_key === c.key).length,
      })),
      other_categories: custom.map((c) => ({ key: 'other', name: c.name, count: c.count })),
      // The service form's words for a category of the provider's own ("Something else").
      other_form_words: { ...DEFAULT_CATALOGUE.FORM_WORDS_DEFAULT },
      settings: { ...settings, currencies: publicCurrencies(shownCurrencies) },
      // Car rental is its own category (CAR_RENTAL.md): its tile shows while the switch is on.
      car_rental: { enabled: settings.car_rental !== false, vehicles_count: settings.car_rental !== false ? await RentalVehicle.countDocuments({ published: true, deleted_at: null, 'review.status': 'active', status: { $ne: 'inactive' } }) : 0 },
      policy: this.policy(),
    };
  }

  /** The default services a provider can add to their menu. */
  async templates(actor, query = {}) {
    await neighbourService.context(actor);
    const list = await catalogue.templates({ category: str(query.category).trim() || undefined });
    return { templates: list.map((t) => catalogue.serializeTemplate(t)) };
  }

  /**
   * The shown price: with a running discount, `price_label` / `from_price_rwf`
   * are what the customer pays and `regular_price_label` is crossed out. The
   * provider also sees their discount as saved (`discount`, even when not running).
   */
  #priceView(listing, mine) {
    const opts = pricingOpts();
    const running = activeDiscount(listing, opts);
    const regular = priceLabel(listing);
    const shown = priceLabel(listing, opts);
    const view = {
      price_label: shown,
      from_price_rwf: discountedFromPrice(listing, opts),
      regular_price_label: running && shown !== regular ? regular : null,
      discount_active: Boolean(running),
      discount_label: running ? (running.label || (running.kind === 'percent' ? `${running.value}% off` : `RWF ${running.value.toLocaleString('en-US')} off`)) : null,
      // code → the shown price in that currency ("From ≈ $3.45"), for each currency KitchenLink turned on.
      price_equivalents: equivalents(shown, shownCurrencies),
    };
    if (mine) view.discount = listing.discount || null;
    return view;
  }

  #serializeListing(listing, provider, meId, here = null) {
    const loc = listing.location || {};
    const distance = here && loc.lat != null && loc.lng != null ? Math.round(distanceKm(here, loc) * 10) / 10 : null;
    const mine = Boolean(meId) && String(listing.provider_identity_id) === String(meId);
    return {
      id: String(listing._id),
      category: listing.category,
      category_name: listing.category === 'other' ? listing.category_name : '',
      category_label: categoryLabel(listing),
      name: listing.name,
      description: listing.description || '',
      price_rwf: listing.price_rwf,
      ...this.#priceView(listing, mine),
      duration_minutes: listing.duration_minutes,
      pricing: listing.pricing || { model: 'FIXED', price_rwf: listing.price_rwf },
      option_groups: listing.option_groups || [],
      add_ons: listing.add_ons || [],
      quantities: listing.quantities || [],
      requirements: listing.requirements || [],
      image_url: listing.image_url || '',
      template_key: listing.template_key || '',
      template_version: listing.template_version ?? null,
      team_member_ids: listing.team_member_ids || [],
      location: { label: loc.label || '', lat: loc.lat ?? null, lng: loc.lng ?? null },
      hours: (listing.hours || []).map((h) => ({ day: h.day, open: h.open, close: h.close })),
      status: listing.status,
      provider: personOf(provider),
      is_mine: mine,
      ...(mine ? { review: listing.review?.status ? { status: listing.review.status, note: listing.review.note || '' } : null } : {}),
      distance_km: distance,
      created_at: listing.created_at,
    };
  }

  async #providers(ids) {
    const list = await AccountIdentity.find({ _id: { $in: [...new Set(ids.map(String))] } }).select('neighbour status customer_id driver_id vendor_ids').lean();
    return new Map(list.map((p) => [String(p._id), p]));
  }

  /** Identities whose menu is switched off (their services are hidden). */
  async #unpublished(ids) {
    const rows = await NeighbourProvider.find({ identity_id: { $in: [...new Set(ids.map(String))] }, 'menu.published': false }).select('identity_id').lean();
    return new Set(rows.map((r) => String(r.identity_id)));
  }

  async list(actor, query = {}) {
    const me = await neighbourService.context(actor);
    const { categories } = await catalogueContext();
    const filter = { status: 'active', deleted_at: null };
    const category = str(query.category).trim();
    if (category) {
      if (category !== 'other' && !categories.has(category)) throw ApiError.badRequest('Choose a category.', { category: 'unknown' });
      filter.category = category;
      const name = clean(query.category_name, 40);
      if (category === 'other' && name) filter.category_name = new RegExp(`^${escapeRegex(name)}$`, 'i');
    }
    const q = clean(query.q, 60).toLowerCase();
    if (q) filter.search = new RegExp(escapeRegex(q));
    const lat = Number(query.lat);
    const lng = Number(query.lng);
    const here = query.lat !== undefined && query.lng !== undefined && Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
    const page = Math.max(1, Math.min(50, Number.parseInt(query.page, 10) || 1));

    const found = await NeighbourListing.find(filter).sort({ created_at: -1 }).limit(SCAN_LIMIT).lean();
    const providers = await this.#providers(found.map((l) => l.provider_identity_id));
    const hidden = await this.#unpublished(found.map((l) => l.provider_identity_id));
    const items = found
      .filter((l) => providers.get(String(l.provider_identity_id))?.status === 'active' && !hidden.has(String(l.provider_identity_id)))
      .filter((l) => l.category === 'other' || categories.has(l.category))
      .map((l) => this.#serializeListing(l, providers.get(String(l.provider_identity_id)), me._id, here));
    if (here) items.sort((a, b) => (a.distance_km ?? Infinity) - (b.distance_km ?? Infinity));
    return {
      services: items.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
      meta: { page, limit: PAGE_SIZE, total: items.length },
      currencies: publicCurrencies(shownCurrencies),
    };
  }

  async #activeListing(id) {
    const listing = await NeighbourListing.findOne({ _id: parseObjectId(id, 'id'), status: 'active', deleted_at: null }).lean();
    if (!listing) throw ApiError.notFound('This service is not available.');
    const provider = await AccountIdentity.findById(listing.provider_identity_id).lean();
    if (!provider || provider.status !== 'active') throw ApiError.notFound('This service is not available.');
    if ((await this.#unpublished([listing.provider_identity_id])).size) throw ApiError.notFound('This service is not available.');
    return { listing, provider };
  }

  /** A provider's menu settings (defaults when they never saved any). */
  async #menuOf(identityId) {
    const row = await NeighbourProvider.findOne({ identity_id: identityId }).select('menu').lean();
    const m = row?.menu || {};
    return {
      published: m.published !== false,
      title: m.title || '',
      about: m.about || '',
      buffer_minutes: m.buffer_minutes || 0,
      team: (m.team || []).map((t) => ({ id: t.id, name: t.name, active: t.active !== false, days: t.days || [] })),
    };
  }

  /** Who can do this service: the active team members it allows ([] = the provider alone). */
  #teamFor(listing, menu, settings) {
    if (settings.teams === false) return [];
    const allowed = listing.team_member_ids || [];
    return menu.team.filter((t) => t.active && (!allowed.length || allowed.includes(t.id)));
  }

  async get(actor, id) {
    const me = await neighbourService.context(actor);
    const listing = await NeighbourListing.findOne({ _id: parseObjectId(id, 'id'), deleted_at: null }).lean();
    const mine = listing && String(listing.provider_identity_id) === String(me._id);
    if (!listing || (listing.status !== 'active' && !mine)) throw ApiError.notFound('This service is not available.');
    const provider = await AccountIdentity.findById(listing.provider_identity_id).lean();
    if (!mine && provider?.status !== 'active') throw ApiError.notFound('This service is not available.');
    const [menu, { settings }] = await Promise.all([this.#menuOf(listing.provider_identity_id), catalogueContext()]);
    if (!mine && !menu.published) throw ApiError.notFound('This service is not available.');
    return {
      service: this.#serializeListing(listing, provider, me._id),
      team: this.#teamFor(listing, menu, settings).map((t) => ({ id: t.id, name: t.name })),
      buffer_minutes: menu.buffer_minutes,
      settings: { multi_service: settings.multi_service !== false, teams: settings.teams !== false, quotations: settings.quotations !== false, discounts: settings.discounts !== false, currencies: publicCurrencies(shownCurrencies) },
      policy: this.policy(),
    };
  }

  /* ------------------------------ providers ------------------------------ */

  async mine(actor) {
    const me = await neighbourService.context(actor);
    await catalogueContext();
    const list = await NeighbourListing.find({ provider_identity_id: me._id, deleted_at: null }).sort({ created_at: -1 }).lean();
    return { services: list.map((l) => this.#serializeListing(l, me, me._id)) };
  }

  /** A provider's whole menu: settings, team and every service (drafts too). */
  async myMenu(actor) {
    const me = await neighbourService.context(actor);
    const [{ settings }, menu] = await Promise.all([catalogueContext(), this.#menuOf(me._id)]);
    const list = await NeighbourListing.find({ provider_identity_id: me._id, deleted_at: null }).sort({ created_at: 1 }).lean();
    return { menu: { ...menu, handle: me.neighbour?.handle || null }, services: list.map((l) => this.#serializeListing(l, me, me._id)), settings };
  }

  async updateMenu(actor, body = {}) {
    const me = await neighbourService.context(actor);
    const { settings } = await catalogueContext();
    const current = await this.#menuOf(me._id);
    const set = {};
    if (body.published !== undefined) set['menu.published'] = Boolean(body.published);
    if (body.title !== undefined) set['menu.title'] = clean(body.title, 60);
    if (body.about !== undefined) set['menu.about'] = clean(body.about, 300);
    if (body.buffer_minutes !== undefined) {
      const n = Number(body.buffer_minutes);
      if (!Number.isInteger(n) || n < 0 || n > 120 || n % 5 !== 0) throw ApiError.badRequest('The break between bookings is 0 to 120 minutes, in steps of 5.', { buffer_minutes: '0-120, steps of 5' });
      set['menu.buffer_minutes'] = n;
    }
    if (body.team !== undefined) {
      if (settings.teams === false) throw ApiError.forbidden('Teams are not open right now.', 'TEAMS_CLOSED');
      if (!Array.isArray(body.team) || body.team.length > 20) throw ApiError.badRequest('Up to 20 people in your team.', { team: 'at most 20' });
      const used = new Set();
      set['menu.team'] = body.team.map((t, i) => {
        const name = clean(t?.name, 40);
        if (name.length < 2) throw ApiError.badRequest('Each team member needs a name.', { [`team[${i}].name`]: '2-40 characters' });
        const known = current.team.find((x) => x.id === str(t?.id));
        let id = known && !used.has(known.id) ? known.id : `tm_${crypto.randomBytes(4).toString('hex')}`;
        while (used.has(id)) id = `tm_${crypto.randomBytes(4).toString('hex')}`;
        used.add(id);
        const days = Array.isArray(t?.days) ? [...new Set(t.days.map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6) : [];
        return { id, name, active: t?.active !== false, days };
      });
    }
    await NeighbourProvider.findOneAndUpdate({ identity_id: me._id }, { $set: set }, { upsert: true, setDefaultsOnInsert: true });
    return this.myMenu(actor);
  }

  /** A provider's published menu, as customers see it. */
  async providerMenu(actor, handle) {
    const me = await neighbourService.context(actor);
    const provider = await AccountIdentity.findOne({ 'neighbour.handle': str(handle).toLowerCase(), status: 'active' }).lean();
    if (!provider) throw ApiError.notFound('This provider is not available.');
    const mine = String(provider._id) === String(me._id);
    const [menu, { categories, settings }] = await Promise.all([this.#menuOf(provider._id), catalogueContext()]);
    if (!menu.published && !mine) throw ApiError.notFound('This provider is not available.');
    const list = await NeighbourListing.find({ provider_identity_id: provider._id, status: 'active', deleted_at: null }).sort({ created_at: 1 }).lean();
    const services = list.filter((l) => l.category === 'other' || categories.has(l.category)).map((l) => this.#serializeListing(l, provider, me._id));
    const sections = [];
    for (const s of services) {
      let section = sections.find((x) => x.label === s.category_label);
      if (!section) sections.push((section = { key: s.category, label: s.category_label, services: [] }));
      section.services.push(s);
    }
    return {
      provider: personOf(provider),
      menu: { title: menu.title, about: menu.about, buffer_minutes: menu.buffer_minutes },
      team: settings.teams === false ? [] : menu.team.filter((t) => t.active).map((t) => ({ id: t.id, name: t.name })),
      sections,
      settings: { multi_service: settings.multi_service !== false, teams: settings.teams !== false, quotations: settings.quotations !== false, discounts: settings.discounts !== false, currencies: publicCurrencies(shownCurrencies) },
      policy: this.policy(),
    };
  }

  async #checkTeam(me, ids) {
    if (!ids?.length) return;
    const menu = await this.#menuOf(me._id);
    const unknown = ids.find((id) => !menu.team.some((t) => t.id === id));
    if (unknown) throw ApiError.badRequest('Choose people from your team.', { team_member_ids: 'ids from your team' });
  }

  async #image(body) {
    if (body.image_base64 === undefined && body.image_url === undefined) return undefined;
    if (body.image_url === '' || body.image_url === null) return '';
    return (await resolveImageUrl({ image_url: body.image_url, image_base64: body.image_base64 })) || '';
  }

  async create(actor, body = {}) {
    const me = await neighbourService.context(actor);
    const count = await NeighbourListing.countDocuments({ provider_identity_id: me._id, deleted_at: null });
    if (count >= LISTINGS_PER_PROVIDER) throw ApiError.conflict(`You can list up to ${LISTINGS_PER_PROVIDER} services.`, 'SERVICE_LIMIT');
    const ctx = await catalogueContext();
    if (ctx.settings.custom_services === false) throw ApiError.forbidden('Add services from the list of services for now.', 'CUSTOM_SERVICES_CLOSED');
    const fields = parseListing(body, null, ctx);
    const category = ctx.categories.get(fields.category);
    if (category && category.allow_custom === false) throw ApiError.forbidden(`In ${category.name}, add services from the list of services.`, 'CUSTOM_SERVICES_CLOSED');
    await this.#checkTeam(me, fields.team_member_ids);
    const image = await this.#image(body);
    const listing = await NeighbourListing.create({
      ...fields,
      ...(image !== undefined ? { image_url: image } : {}),
      review: { status: 'pending', note: '', at: null },
      provider_identity_id: me._id,
      search: searchText(fields),
    });
    return { service: this.#serializeListing(listing.toObject(), me, me._id) };
  }

  /**
   * Adds a copy of a default service to the provider's menu (a draft unless
   * `status: 'active'`), with their own changes on top. Where and when come
   * from the request or the provider's latest service.
   */
  async addTemplate(actor, body = {}) {
    const me = await neighbourService.context(actor);
    const count = await NeighbourListing.countDocuments({ provider_identity_id: me._id, deleted_at: null });
    if (count >= LISTINGS_PER_PROVIDER) throw ApiError.conflict(`You can list up to ${LISTINGS_PER_PROVIDER} services.`, 'SERVICE_LIMIT');
    const ctx = await catalogueContext();
    const latest = await NeighbourListing.findOne({ provider_identity_id: me._id, deleted_at: null }).sort({ created_at: -1 }).lean();
    const { template, copy: config } = Array.isArray(body.template_ids) ? await this.#combinedTemplates(body.template_ids) : await this.#oneTemplate(body.template_id);
    const copy = {
      ...config,
      location: latest?.location ? { label: latest.location.label, lat: latest.location.lat, lng: latest.location.lng } : undefined,
      hours: latest?.hours?.length ? latest.hours.map((h) => ({ day: h.day, open: h.open, close: h.close })) : undefined,
      status: 'draft',
    };
    const overrides = Object.fromEntries(Object.entries(body).filter(([k]) => !['template_id', 'template_ids', 'category', 'image_base64', 'image_url'].includes(k)));
    const fields = parseListing({ ...copy, ...overrides }, null, ctx);
    await this.#checkTeam(me, fields.team_member_ids);
    const image = await this.#image(body);
    const listing = await NeighbourListing.create({
      ...fields,
      ...(image !== undefined ? { image_url: image } : {}),
      template_id: template._id,
      template_key: template.key,
      template_version: template.version || 1,
      provider_identity_id: me._id,
      search: searchText(fields),
    });
    return { service: this.#serializeListing(listing.toObject(), me, me._id) };
  }

  async #oneTemplate(id) {
    const { template } = await catalogue.template(id);
    return {
      template,
      copy: {
        category: template.category_key,
        name: template.name,
        description: template.description || '',
        duration_minutes: template.duration_minutes,
        pricing: template.pricing,
        option_groups: template.option_groups || [],
        add_ons: template.add_ons || [],
        quantities: template.quantities || [],
        requirements: template.requirements || [],
      },
    };
  }

  /**
   * Several default services of one category as ONE service whose types are
   * those services (the simple form's shape, NEARBY_SERVICES_MENU.md): each
   * type takes the service's own time and lowest price, and their extras are
   * merged by name. Named after the category; the provider changes anything.
   */
  async #combinedTemplates(rawIds) {
    const ids = [...new Set(rawIds.map((x) => String(x)))];
    if (ids.length < 2 || ids.length > 20) throw ApiError.badRequest('Choose 2 to 20 services from the list.', { template_ids: '2-20 ids' });
    const found = [];
    for (const id of ids) found.push(await catalogue.template(id));
    const categoryKey = found[0].template.category_key;
    if (found.some((f) => f.template.category_key !== categoryKey)) throw ApiError.badRequest('Choose services from one category.', { template_ids: 'one category' });
    const types = found.map(({ template: t }) => ({ name: t.name, minutes: Math.min(480, Math.max(10, t.duration_minutes || 30)), price_rwf: fromPrice(t) }));
    const base = Math.min(...types.map((t) => t.minutes));
    const extras = new Map();
    for (const { template: t } of found) {
      for (const a of t.add_ons || []) {
        const key = String(a.name || '').trim().toLowerCase();
        if (key && !extras.has(key)) extras.set(key, { name: a.name, price_rwf: a.price_rwf, duration_minutes: a.duration_minutes || 0, max_quantity: a.max_quantity || 1 });
      }
    }
    return {
      template: found[0].template,
      copy: {
        category: categoryKey,
        name: found[0].category.name,
        description: '',
        duration_minutes: base,
        pricing: { model: 'VARIANT', price_rwf: 0 },
        option_groups: [{ name: 'Service', kind: 'single', required: true, options: types.map((t) => ({ name: t.name, price_rwf: t.price_rwf, duration_minutes: t.minutes - base })) }],
        add_ons: [...extras.values()].slice(0, 20),
        quantities: [],
        requirements: [],
      },
    };
  }

  async #ownListing(me, id) {
    const listing = await NeighbourListing.findOne({ _id: parseObjectId(id, 'id'), provider_identity_id: me._id, deleted_at: null }).lean();
    if (!listing) throw ApiError.notFound('Service not found.');
    return listing;
  }

  async update(actor, id, body = {}) {
    const me = await neighbourService.context(actor);
    const listing = await this.#ownListing(me, id);
    const ctx = await catalogueContext();
    const fields = parseListing(body, listing, ctx);
    if (fields.status === 'active' && listing.review?.status === 'paused') {
      throw ApiError.forbidden(`KitchenLink paused this service${listing.review.note ? `: ${listing.review.note}` : '.'} Change it and contact support.`, 'SERVICE_PAUSED_BY_ADMIN');
    }
    await this.#checkTeam(me, fields.team_member_ids);
    const image = await this.#image(body);
    if (image !== undefined) fields.image_url = image;
    const merged = { ...listing, ...fields };
    const updated = await NeighbourListing.findByIdAndUpdate(listing._id, { $set: { ...fields, search: searchText(merged) } }, { returnDocument: 'after' }).lean();
    return { service: this.#serializeListing(updated, me, me._id) };
  }

  /** A photo for a service (multipart `image`, or image_base64 / image_url in JSON; image_url '' removes it). */
  async setImage(actor, id, body = {}, file = null) {
    const me = await neighbourService.context(actor);
    const listing = await this.#ownListing(me, id);
    const image = file ? await resolveImageUrl({ file }) : await this.#image(body);
    if (image === undefined) throw ApiError.badRequest('Choose a photo.', { image: 'a JPEG, PNG or WebP image' });
    const updated = await NeighbourListing.findByIdAndUpdate(listing._id, { $set: { image_url: image } }, { returnDocument: 'after' }).lean();
    return { service: this.#serializeListing(updated, me, me._id) };
  }

  /** Removing a service keeps its bookings: booked customers are still served (or cancelled one by one). */
  async remove(actor, id) {
    const me = await neighbourService.context(actor);
    const listing = await this.#ownListing(me, id);
    await NeighbourListing.updateOne({ _id: listing._id }, { $set: { deleted_at: new Date(), status: 'removed' } });
    return { removed: true };
  }

  /* -------------------------------- slots -------------------------------- */

  /** Unpaid bookings past their time give their slot back. */
  async #expireStale() {
    const now = new Date();
    await NeighbourBooking.updateMany(
      { status: 'pending_payment', expires_at: { $lt: now }, payment_status: { $ne: 'pending' } },
      { $set: { status: 'expired' }, $unset: { slot_hold: 1 }, $push: { history: { status: 'expired', at: now, by: 'system', note: 'Not paid in time' } } }
    );
    // A rental request the provider did not answer in time gives the car back.
    await NeighbourBooking.updateMany(
      { status: 'requested', expires_at: { $lt: now } },
      { $set: { status: 'expired' }, $unset: { slot_hold: 1 }, $push: { history: { status: 'expired', at: now, by: 'system', note: 'The provider did not answer in time' } } }
    );
    // Quotations hold nothing: they end when not accepted in time, or when the time asked for has passed.
    await NeighbourBooking.updateMany(
      { status: 'quoted', 'quote.valid_until': { $lt: now } },
      { $set: { status: 'expired' }, $push: { history: { status: 'expired', at: now, by: 'system', note: 'The quotation was not accepted in time' } } }
    );
    await NeighbourBooking.updateMany(
      { status: { $in: QUOTE_STATUSES }, starts_at: { $lt: now } },
      { $set: { status: 'expired' }, $push: { history: { status: 'expired', at: now, by: 'system', note: 'The time asked for has passed' } } }
    );
  }

  /** Bookings holding time with this provider around [from, to): their blocks include the buffer. */
  async #busy(providerId, from, to) {
    const list = await NeighbourBooking.find({
      provider_identity_id: providerId,
      slot_hold: true,
      kind: { $ne: 'rental' },
      starts_at: { $lt: to, $gt: new Date(from.getTime() - (MAX_BOOKING_MINUTES + 120) * 60000) },
    }).select('starts_at ends_at block_end slot_member').lean();
    return list.filter((b) => (b.block_end || b.ends_at) > from);
  }

  /**
   * Two bookings compete for the same person unless they are for two
   * different team members. A booking for nobody in particular ('' or made
   * before teams) blocks everyone, and everyone blocks the provider alone.
   */
  static blocks(booking, member) {
    const theirs = booking.slot_member || '';
    return !theirs || !member || theirs === member;
  }

  /**
   * Free start times of a listing on one Rwanda date, for a block of
   * `minutes` (several services together) plus the provider's buffer. With a
   * team, a time is free when someone who does the service is free; `member`
   * asks for one person. Each slot says who would serve (`team_member_ids`).
   */
  async #slotsOn(listing, dateStr, { minutes = listing.duration_minutes, member = null, menu = null, settings = {} } = {}) {
    const now = Date.now();
    const day = new Date(`${dateStr}T00:00:00Z`).getUTCDay();
    const windows = (listing.hours || []).filter((h) => h.day === day);
    if (!windows.length) return [];
    const m = menu || (await this.#menuOf(listing.provider_identity_id));
    const team = this.#teamFor(listing, m, settings);
    const people = (member ? team.filter((t) => t.id === member) : team).filter((t) => !t.days?.length || t.days.includes(day));
    if (team.length && !people.length) return [];
    const resources = team.length ? people.map((t) => t.id) : [''];
    const dayStart = fromRwanda(dateStr, 0);
    const dayEnd = fromRwanda(dateStr, 24 * 60);
    const busy = await this.#busy(listing.provider_identity_id, dayStart, new Date(dayEnd.getTime() + (MAX_BOOKING_MINUTES + 120) * 60000));
    const step = Math.max(5, P().slotStepMinutes);
    const buffer = m.buffer_minutes || 0;
    const slots = [];
    for (const w of windows) {
      for (let t = minutesOf(w.open); t + minutes <= minutesOf(w.close); t += step) {
        const startsAt = fromRwanda(dateStr, t);
        const blockEnd = new Date(startsAt.getTime() + (minutes + buffer) * 60000);
        if (startsAt.getTime() < now + SLOT_LEAD_MINUTES * 60000) continue;
        const free = resources.filter((r) => !busy.some((b) => NearbyServicesService.blocks(b, r) && b.starts_at < blockEnd && (b.block_end || b.ends_at) > startsAt));
        if (!free.length) continue;
        slots.push({ starts_at: startsAt.toISOString(), time: hhmm(t), team_member_ids: free.filter(Boolean) });
      }
    }
    return slots.sort((a, b) => a.starts_at.localeCompare(b.starts_at));
  }

  #dateRange() {
    const today = rwanda(new Date()).date;
    const last = rwanda(new Date(Date.now() + (P().bookingDaysAhead - 1) * 86400000)).date;
    return { today, last };
  }

  #minutesQuery(raw, fallback) {
    if (raw === undefined || raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 5 || n > MAX_BOOKING_MINUTES || n % 5 !== 0) throw ApiError.badRequest('Choose how long the booking takes.', { duration_minutes: `5-${MAX_BOOKING_MINUTES}, steps of 5` });
    return Math.max(n, fallback);
  }

  async slots(actor, id, query = {}) {
    await neighbourService.context(actor);
    const { listing } = await this.#activeListing(id);
    const { settings } = await catalogueContext();
    await this.#expireStale();
    const { today, last } = this.#dateRange();
    const date = str(query.date).trim() || today;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(new Date(`${date}T00:00:00Z`).getTime())) {
      throw ApiError.badRequest('Choose a date.', { date: 'YYYY-MM-DD' });
    }
    // The services chosen can take longer than the service alone (?duration_minutes from the price preview).
    const minutes = this.#minutesQuery(query.duration_minutes, listing.duration_minutes);
    const menu = await this.#menuOf(listing.provider_identity_id);
    const member = str(query.team_member_id).trim() || null;
    if (member && !this.#teamFor(listing, menu, settings).some((t) => t.id === member)) throw ApiError.badRequest('Choose someone from the team.', { team_member_id: 'one of the service\'s team' });
    if (date < today || date > last) return { date, slots: [], first_date: today, last_date: last };
    return { date, slots: await this.#slotsOn(listing, date, { minutes, member, menu, settings }), first_date: today, last_date: last, duration_minutes: minutes };
  }

  /**
   * The services of one booking: the listing booked, then up to four more of
   * the same provider's services, each with what the customer chose.
   */
  async #bookingServices(listing, body, settings, { mineOk = false } = {}) {
    const more = Array.isArray(body.more_services) ? body.more_services : [];
    if (more.length && settings.multi_service === false) throw ApiError.forbidden('Book one service at a time for now.', 'MULTI_SERVICE_CLOSED');
    if (more.length > MAX_MORE_SERVICES) throw ApiError.badRequest(`Up to ${MAX_MORE_SERVICES + 1} services in one booking.`, { more_services: `at most ${MAX_MORE_SERVICES}` });
    const services = [listing];
    const selections = [body.selection || {}];
    const seen = new Set([String(listing._id)]);
    for (const [i, m] of more.entries()) {
      const sid = str(m?.service_id);
      if (seen.has(sid)) throw ApiError.badRequest('Each service once per booking: choose the quantity instead.', { [`more_services[${i}].service_id`]: 'a different service' });
      seen.add(sid);
      const other = await NeighbourListing.findOne({ _id: parseObjectId(sid, `more_services[${i}].service_id`), deleted_at: null, ...(mineOk ? {} : { status: 'active' }) }).lean();
      if (!other || String(other.provider_identity_id) !== String(listing.provider_identity_id)) {
        throw ApiError.badRequest('Add services from the same provider.', { [`more_services[${i}].service_id`]: 'a service of the same provider' });
      }
      services.push(other);
      selections.push(m?.selection || {});
    }
    return { services, selections };
  }

  /** The live price of a selection (nothing is saved): items, total, length and what is still missing. */
  async price(actor, id, body = {}) {
    const me = await neighbourService.context(actor);
    const listing = await NeighbourListing.findOne({ _id: parseObjectId(id, 'id'), deleted_at: null }).lean();
    const mine = listing && String(listing.provider_identity_id) === String(me._id);
    if (!listing || (listing.status !== 'active' && !mine)) throw ApiError.notFound('This service is not available.');
    const [{ settings }, menu] = await Promise.all([catalogueContext(), this.#menuOf(listing.provider_identity_id)]);
    const { services, selections } = await this.#bookingServices(listing, body, settings, { mineOk: mine });
    const priced = priceBooking(services, selections, { strict: false, ...pricingOpts(settings) });
    return {
      items: priced.items.map(({ missing, ...item }) => item),
      subtotal_rwf: priced.subtotal_rwf,
      discount_rwf: priced.discount_rwf,
      total_rwf: priced.total_rwf,
      currency: 'RWF',
      total_equivalents: amountEquivalents(priced.total_rwf, shownCurrencies),
      duration_minutes: priced.duration_minutes,
      buffer_minutes: menu.buffer_minutes,
      price_status: priced.price_status,
      missing: priced.missing,
      ready: priced.missing.length === 0 && priced.price_status !== 'quote' && priced.total_rwf >= PRICE_MIN,
    };
  }

  /* ------------------------------- bookings ------------------------------- */

  #serializeBooking(booking, meId, people) {
    const isCustomer = String(booking.customer_identity_id) === String(meId);
    const isProvider = String(booking.provider_identity_id) === String(meId);
    const out = {
      id: String(booking._id),
      reference: booking.reference,
      listing_id: String(booking.listing_id),
      role: isProvider && !isCustomer ? 'provider' : isCustomer ? 'customer' : 'admin',
      status: booking.status,
      payment_status: booking.payment_status,
      service: {
        name: booking.service?.name || '',
        category_label: categoryLabel({ category: booking.service?.category, category_name: booking.service?.category_name }),
        location_label: booking.service?.location_label || '',
        lat: booking.service?.lat ?? null,
        lng: booking.service?.lng ?? null,
      },
      price_rwf: booking.price_rwf,
      // The snapshot of what was booked (empty for bookings made before service menus).
      items: (booking.items || []).map((it) => ({
        listing_id: it.listing_id || null,
        name: it.name,
        pricing_model: it.pricing_model,
        lines: it.lines || [],
        answers: it.answers || [],
        subtotal_rwf: it.subtotal_rwf,
        discount_rwf: it.discount_rwf || 0,
        total_rwf: it.total_rwf ?? it.subtotal_rwf,
        duration_minutes: it.duration_minutes,
        price_status: it.price_status,
      })),
      subtotal_rwf: booking.subtotal_rwf ?? booking.price_rwf,
      discount_rwf: booking.discount_rwf || 0,
      currency: booking.currency || 'RWF',
      // The price in other currencies at today's rate (display only; the booking is in RWF).
      price_equivalents: amountEquivalents(booking.price_rwf, shownCurrencies),
      price_status: booking.price_status || 'confirmed',
      team_member: booking.team_member?.id ? { id: booking.team_member.id, name: booking.team_member.name } : null,
      duration_minutes: booking.duration_minutes,
      starts_at: booking.starts_at,
      ends_at: booking.ends_at,
      note: booking.note || '',
      provider: personOf(people.get(String(booking.provider_identity_id))),
      customer: personOf(people.get(String(booking.customer_identity_id))),
      paid_rwf: booking.paid_rwf || 0,
      refunded_rwf: booking.refunded_rwf || 0,
      fee_rwf: booking.fee_rwf || 0,
      expires_at: booking.status === 'pending_payment' ? booking.expires_at : null,
      cancelled_by: booking.cancelled_by || null,
      cancel_reason: booking.cancel_reason || '',
      created_at: booking.created_at,
    };
    const q = booking.quote;
    out.quote = q
      ? {
        requested_at: q.requested_at || null,
        price_rwf: q.price_rwf || 0,
        duration_minutes: q.duration_minutes || null,
        message: q.message || '',
        valid_until: q.valid_until || null,
        sent_at: q.sent_at || null,
        accepted_at: q.accepted_at || null,
      }
      : null;
    out.adjustments = (booking.adjustments || []).map((a) => ({
      id: a.id, from_rwf: a.from_rwf, to_rwf: a.to_rwf, reason: a.reason || '', status: a.status, created_at: a.created_at || null, answered_at: a.answered_at || null,
    }));
    const pending = pendingAdjustment(booking);
    out.pending_adjustment = pending ? out.adjustments.find((a) => a.id === pending.id) : null;
    if (booking.kind === 'rental') return this.#serializeRental(booking, out, { isCustomer, isProvider });
    const paidConfirmed = booking.status === 'confirmed' && booking.payment_status === 'paid';
    const open = ['pending_payment', 'confirmed', ...QUOTE_STATUSES].includes(booking.status);
    if (isCustomer) {
      out.confirmation_code = booking.status === 'confirmed' ? booking.confirmation_code : null;
      out.can_pay = booking.status === 'pending_payment' && booking.payment_status !== 'pending' && booking.payment_status !== 'paid';
      out.can_cancel = open;
      out.cancellation_fee_rwf = this.cancellationFee(booking);
      out.can_complete = paidConfirmed && !pending;
      out.can_accept_quote = booking.status === 'quoted' && Boolean(q?.valid_until) && new Date(q.valid_until).getTime() > Date.now();
      out.can_answer_adjustment = booking.status === 'confirmed' && pending?.status === 'pending';
    }
    if (isProvider) {
      out.provider_earning_rwf = booking.provider_earning_rwf || 0;
      out.platform_fee_rwf = booking.platform_fee_rwf || 0;
      out.can_cancel = out.can_cancel || open;
      // The customer's code proves they are there: the provider may finish whenever the job is done, even before the booked time.
      out.can_complete = paidConfirmed && !pending;
      // Why the code can't be used yet (shown under the code box), or null.
      out.complete_blocked = booking.status !== 'confirmed'
        ? null
        : booking.payment_status !== 'paid'
          ? 'The customer has not paid yet. You can finish it once they have paid.'
          : pending
            ? 'A change of price is waiting for the customer. You can finish it once they answer.'
            : null;
      out.needs_code = !isCustomer;
      out.can_quote = QUOTE_STATUSES.includes(booking.status);
      out.can_adjust = paidConfirmed && !booking.settled_at && !pending;
    }
    return out;
  }

  /** A rental booking: the same fields, plus the rental's snapshot and what each side may do next. */
  #serializeRental(booking, out, { isCustomer, isProvider }) {
    const r = booking.rental || {};
    out.kind = 'rental';
    out.service.category_label = 'Car rental';
    out.vehicle_id = booking.vehicle_id ? String(booking.vehicle_id) : null;
    out.expires_at = ['requested', 'pending_payment'].includes(booking.status) ? booking.expires_at : null;
    out.rental = {
      vehicle: r.vehicle || null,
      pickup_at: booking.starts_at,
      return_at: booking.ends_at,
      hours: r.hours || null,
      days: r.days || null,
      driver: r.driver || 'self',
      handover: r.handover || 'pickup',
      handover_address: r.handover_address || '',
      insurance: r.insurance || null,
      extras: r.extras || [],
      lines: r.lines || [],
      charges_rwf: r.charges_rwf || 0,
      deposit_rwf: r.deposit_rwf || 0,
      included_km: r.included_km ?? null,
      extra_km_rwf: r.extra_km_rwf ?? null,
      agreement: r.agreement || null,
      driver_details: r.driver_details || null,
      pickup: r.pickup || null,
      return: r.return || null,
      extra_charges: r.extra_charges || [],
      extra_charges_rwf: r.extra_charges_rwf || 0,
      charges_status: r.charges_status || null,
      dispute: r.dispute || null,
      deposit_refund_rwf: r.deposit_refund_rwf ?? null,
    };
    // The plate number is the customer's once the rental is confirmed.
    if (isCustomer && !isProvider && ['requested', 'pending_payment'].includes(booking.status) && out.rental.vehicle) {
      const { registration, ...vehicle } = out.rental.vehicle;
      out.rental.vehicle = vehicle;
    }
    const open = ['requested', 'pending_payment', 'confirmed'].includes(booking.status);
    out.can_complete = false;
    if (isCustomer) {
      out.confirmation_code = ['confirmed'].includes(booking.status) ? booking.confirmation_code : null;
      out.can_pay = booking.status === 'pending_payment' && booking.payment_status !== 'pending' && booking.payment_status !== 'paid';
      out.can_cancel = open;
      out.cancellation_fee_rwf = this.cancellationFee(booking);
      out.can_answer_charges = booking.status === 'returned' && r.charges_status === 'pending';
    }
    if (isProvider) {
      out.provider_earning_rwf = booking.provider_earning_rwf || 0;
      out.platform_fee_rwf = booking.platform_fee_rwf || 0;
      out.can_cancel = out.can_cancel || open;
      out.can_accept = booking.status === 'requested';
      out.can_handover = booking.status === 'confirmed' && booking.payment_status === 'paid';
      out.can_return = booking.status === 'active';
      out.needs_code = !isCustomer;
      out.handover_blocked = booking.status === 'confirmed' && booking.payment_status !== 'paid' ? 'The customer has not paid yet. Hand over the car once they have paid.' : null;
    }
    return out;
  }

  /**
   * What the car rental service (carRentalService.js) reuses from bookings:
   * one booking, payment, payout and refund system for services and rentals.
   */
  rentalKit() {
    return {
      find: (me, id, opts) => this.#find(me, id, opts),
      view: (booking, meId) => this.#view(booking, meId),
      people: (ids) => this.#providers(ids),
      serialize: (booking, meId, people) => this.#serializeBooking(booking, meId, people),
      expireStale: () => this.#expireStale(),
      claim: (id) => this.#claim(id),
      creditProvider: (booking, amount, what) => this.#creditProvider(booking, amount, what),
      openRefund: (booking, amount, opts) => this.#openRefund(booking, amount, opts),
      pay: (booking, body) => this.pay(booking, body),
      policy: () => this.policy(),
      reference,
      bookingLink,
      notify,
      when: (booking) => this.#when(booking),
      heldOf,
    };
  }

  /** What the customer would pay to cancel now (0 when free or not paid). */
  cancellationFee(booking, now = Date.now()) {
    if (booking.status !== 'confirmed' || booking.payment_status !== 'paid') return 0;
    const minutesLeft = (new Date(booking.starts_at).getTime() - now) / 60000;
    if (minutesLeft >= P().freeCancelMinutes) return 0;
    // A rental's deposit always goes back: the fee is on the rental charges only.
    const base = booking.kind === 'rental' ? booking.rental?.charges_rwf || 0 : booking.price_rwf;
    return Math.round((base * P().lateCancelFeePercent) / 100);
  }

  async #view(booking, meId) {
    const people = await this.#providers([booking.provider_identity_id, booking.customer_identity_id]);
    return this.#serializeBooking(booking, meId, people);
  }

  async book(actor, listingId, body = {}) {
    const me = await neighbourService.context(actor);
    if (!me.customer_id) throw ApiError.forbidden('Use your customer or My Neighbour account to book a service.', 'CUSTOMER_ACCOUNT_REQUIRED');
    const { listing, provider } = await this.#activeListing(listingId);
    if (String(listing.provider_identity_id) === String(me._id)) throw ApiError.badRequest('You cannot book your own service.');
    const { settings } = await catalogueContext();
    // What is booked and its price: worked out here, never taken from the client.
    const { services, selections } = await this.#bookingServices(listing, body, settings);
    const priced = priceBooking(services, selections, { strict: true, ...pricingOpts(settings) });
    if (priced.price_status === 'quote') {
      throw ApiError.conflict('This service is priced by quotation: send your request and the provider will answer with a price.', 'QUOTE_REQUIRED');
    }
    if (priced.total_rwf < PRICE_MIN) throw ApiError.badRequest('Choose what you want so the service has a price.', { selection: 'nothing priced yet' });
    if (priced.duration_minutes > MAX_BOOKING_MINUTES) throw ApiError.badRequest(`One booking can last up to ${MAX_BOOKING_MINUTES / 60} hours. Book the rest separately.`, { more_services: 'too long together' });

    await this.#expireStale();
    const unpaid = await NeighbourBooking.countDocuments({ customer_identity_id: me._id, status: 'pending_payment' });
    if (unpaid >= UNPAID_PER_CUSTOMER) throw ApiError.conflict('Pay or cancel your other bookings first.', 'TOO_MANY_UNPAID');

    const startsAt = new Date(str(body.starts_at));
    if (Number.isNaN(startsAt.getTime())) throw ApiError.badRequest('Choose a time.', { starts_at: 'one of the free slots' });
    const menu = await this.#menuOf(listing.provider_identity_id);
    const team = this.#teamFor(listing, menu, settings);
    const wanted = str(body.team_member_id).trim() || null;
    if (wanted && !team.some((t) => t.id === wanted)) throw ApiError.badRequest('Choose someone from the team.', { team_member_id: 'one of the service\'s team' });
    const minutes = priced.duration_minutes;
    const { today, last } = this.#dateRange();
    const date = rwanda(startsAt).date;
    const free = date >= today && date <= last ? await this.#slotsOn(listing, date, { minutes, member: wanted, menu, settings }) : [];
    const slot = free.find((s) => s.starts_at === startsAt.toISOString());
    if (!slot) throw ApiError.conflict('This time is no longer free. Choose another time.', 'SLOT_TAKEN');
    const phone = normalizePhone(str(body.phone));
    if (!phone) throw ApiError.badRequest('Enter the mobile money number to pay with.', { phone: 'a Rwandan mobile number' });
    const memberId = team.length ? wanted || slot.team_member_ids[0] : '';
    const member = team.find((t) => t.id === memberId) || null;
    const endsAt = new Date(startsAt.getTime() + minutes * 60000);
    const items = priced.items.map(({ missing, ...item }) => item);

    let booking;
    try {
      booking = await NeighbourBooking.create({
        reference: reference(),
        listing_id: listing._id,
        provider_identity_id: listing.provider_identity_id,
        customer_identity_id: me._id,
        customer_id: me.customer_id,
        service: {
          name: services.map((x) => x.name).join(' + ').slice(0, 200),
          category: listing.category,
          category_name: listing.category_name || '',
          location_label: listing.location?.label || '',
          lat: listing.location?.lat ?? null,
          lng: listing.location?.lng ?? null,
        },
        items,
        subtotal_rwf: priced.subtotal_rwf,
        discount_rwf: priced.discount_rwf,
        currency: 'RWF',
        price_status: priced.price_status,
        price_rwf: priced.total_rwf,
        duration_minutes: minutes,
        starts_at: startsAt,
        ends_at: endsAt,
        block_end: new Date(endsAt.getTime() + (menu.buffer_minutes || 0) * 60000),
        team_member: member ? { id: member.id, name: member.name } : { id: '', name: '' },
        slot_member: memberId,
        note: clean(body.note, 300),
        slot_hold: true,
        expires_at: new Date(Date.now() + P().payWithinMinutes * 60000),
        confirmation_code: String(crypto.randomInt(1000, 10000)),
        payment_phone: phone,
        history: [{ status: 'pending_payment', at: new Date(), by: 'customer' }],
      });
    } catch (error) {
      if (error?.code === 11000) throw ApiError.conflict('This time is no longer free. Choose another time.', 'SLOT_TAKEN');
      throw error;
    }
    // Two different start times can still overlap for the same person: the earlier booking keeps it.
    const overlapping = await NeighbourBooking.find({
      _id: { $ne: booking._id },
      provider_identity_id: listing.provider_identity_id,
      slot_hold: true,
      kind: { $ne: 'rental' },
      starts_at: { $lt: booking.block_end },
      $or: [{ block_end: { $gt: booking.starts_at } }, { block_end: null, ends_at: { $gt: booking.starts_at } }],
    }).select('slot_member created_at').lean();
    if (overlapping.some((b) => NearbyServicesService.blocks(b, memberId))) {
      await NeighbourBooking.updateOne({ _id: booking._id }, { $set: { status: 'expired' }, $unset: { slot_hold: 1 } });
      throw ApiError.conflict('This time is no longer free. Choose another time.', 'SLOT_TAKEN');
    }
    let payment;
    try {
      payment = await this.pay(booking.toObject(), { phone });
    } catch (error) {
      // The booking stays, unpaid, until it expires: the customer can try again.
      if (error?.code !== 'PAYMENT_PROVIDER_UNAVAILABLE') throw error;
      payment = { payment_status: 'failed', error: error.message };
    }
    const fresh = await NeighbourBooking.findById(booking._id).lean();
    if (fresh.status === 'confirmed') notify(provider, { title: 'New booking', body: `${fresh.service.name} on ${this.#when(fresh)} is booked and paid${member ? ` (with ${member.name})` : ''}.`, link: bookingLink(fresh) });
    return { booking: await this.#view(fresh, me._id), payment };
  }

  #when(booking) {
    const local = rwanda(booking.starts_at);
    return `${local.date} at ${hhmm(local.minutes)}`;
  }

  async #find(me, id, { as } = {}) {
    const booking = await NeighbourBooking.findById(parseObjectId(id, 'id')).lean();
    const isCustomer = booking && String(booking.customer_identity_id) === String(me._id);
    const isProvider = booking && String(booking.provider_identity_id) === String(me._id);
    if (!booking || (!isCustomer && !isProvider) || (as === 'customer' && !isCustomer) || (as === 'provider' && !isProvider)) {
      throw ApiError.notFound('Booking not found.');
    }
    return booking;
  }

  async bookings(actor, query = {}) {
    const me = await neighbourService.context(actor);
    await Promise.all([this.#expireStale(), catalogueContext()]);
    const as = query.as === 'provider' ? 'provider' : 'customer';
    const filter = as === 'provider' ? { provider_identity_id: me._id, status: { $ne: 'expired' } } : { customer_identity_id: me._id };
    const when = query.when === 'past' ? 'past' : query.when === 'upcoming' ? 'upcoming' : '';
    if (when === 'upcoming') filter.status = { $in: [...QUOTE_STATUSES, 'requested', 'pending_payment', 'confirmed', 'active', 'returned'] };
    if (when === 'past') filter.status = { $in: ['completed', 'cancelled', 'expired'] };
    if (query.kind === 'rental') filter.kind = 'rental';
    if (query.kind === 'service') filter.kind = { $ne: 'rental' };
    const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
    const [list, total] = await Promise.all([
      NeighbourBooking.find(filter).sort(when === 'upcoming' ? { starts_at: 1 } : { created_at: -1 }).skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).lean(),
      NeighbourBooking.countDocuments(filter),
    ]);
    const people = await this.#providers(list.flatMap((b) => [b.provider_identity_id, b.customer_identity_id]));
    return { bookings: list.map((b) => this.#serializeBooking(b, me._id, people)), meta: { page, limit: PAGE_SIZE, total }, policy: this.policy() };
  }

  async booking(actor, id) {
    const me = await neighbourService.context(actor);
    await Promise.all([this.#expireStale(), catalogueContext()]);
    const booking = await this.#find(me, id);
    return { booking: await this.#view(booking, me._id), policy: this.policy() };
  }

  async payAgain(actor, id, body = {}) {
    const me = await neighbourService.context(actor);
    await this.#expireStale();
    const booking = await this.#find(me, id, { as: 'customer' });
    if (booking.status !== 'pending_payment') throw ApiError.conflict(booking.status === 'expired' ? 'This booking expired. Book a new time.' : 'This booking is already paid.', 'INVALID_TRANSITION');
    await NeighbourBooking.updateOne({ _id: booking._id }, { $set: { expires_at: new Date(Date.now() + P().payWithinMinutes * 60000) } });
    const payment = await this.pay(booking, body);
    return { booking: await this.#view(await NeighbourBooking.findById(booking._id).lean(), me._id), payment };
  }

  async checkPayment(actor, id) {
    const me = await neighbourService.context(actor);
    const booking = await this.#find(me, id, { as: 'customer' });
    const latest = await Payment.findOne({ neighbour_booking_id: booking._id }).sort({ created_at: -1 }).lean();
    if (latest?.status === 'processing' && latest.provider === 'paypack' && latest.provider_reference) {
      try {
        await this.settleProviderPayment(latest.provider_reference, await paypackService.transactionStatus(latest.provider_reference));
      } catch (error) {
        console.error('[services] Paypack status check failed:', error.message);
      }
    }
    return { booking: await this.#view(await NeighbourBooking.findById(booking._id).lean(), me._id) };
  }

  async cancel(actor, id, body = {}) {
    const me = await neighbourService.context(actor);
    const booking = await this.#find(me, id);
    const by = String(booking.provider_identity_id) === String(me._id) && String(booking.customer_identity_id) !== String(me._id) ? 'provider' : 'customer';
    if (!['requested', 'pending_payment', 'confirmed', ...QUOTE_STATUSES].includes(booking.status)) throw ApiError.conflict('This booking can no longer be cancelled.', 'INVALID_TRANSITION');
    const reason = clean(body.reason, 300);
    const fee = by === 'customer' ? this.cancellationFee(booking) : 0;
    // A price change still waiting ends with the booking.
    const adjustments = booking.adjustments?.map((a) => (a.status === 'pending' || a.status === 'awaiting_payment' ? { ...a, status: 'closed', answered_at: new Date() } : a));
    const cancelled = await NeighbourBooking.findOneAndUpdate(
      { _id: booking._id, status: booking.status },
      {
        $set: { status: 'cancelled', cancelled_by: by, cancel_reason: reason, ...(adjustments ? { adjustments } : {}) },
        $unset: { slot_hold: 1 },
        $push: { history: { status: 'cancelled', at: new Date(), by, note: reason } },
      },
      { returnDocument: 'after' }
    ).lean();
    if (!cancelled) throw ApiError.conflict('This booking was just updated. Refresh and try again.', 'INVALID_TRANSITION');
    let money = { fee_rwf: 0, refund_rwf: 0 };
    if (cancelled.payment_status === 'paid') {
      money = fee > 0
        ? await this.#settleWithFee(cancelled, fee, { by, reason: 'Late cancellation' })
        : { fee_rwf: 0, refund_rwf: await this.#refundAll(cancelled, { by, reason: by === 'provider' ? 'The provider cancelled' : 'Cancelled in time' }) };
    }
    const people = await this.#providers([cancelled.provider_identity_id, cancelled.customer_identity_id]);
    const other = people.get(String(by === 'provider' ? cancelled.customer_identity_id : cancelled.provider_identity_id));
    notify(other, {
      title: 'Booking cancelled',
      body: booking.status === 'requested'
        ? `The rental request ${cancelled.reference} (${cancelled.service?.name}) was ${by === 'provider' ? 'declined by the owner' : 'withdrawn by the customer'}.`
        : QUOTE_STATUSES.includes(booking.status)
        ? `The quotation ${cancelled.reference} (${cancelled.service?.name}) was ${by === 'provider' ? 'declined by the provider' : 'withdrawn by the customer'}.`
        : `${cancelled.reference} (${cancelled.service?.name}) on ${this.#when(cancelled)} was cancelled${by === 'provider' ? ' by the provider. Your money will be sent back.' : '.'}`,
      link: bookingLink(cancelled),
    });
    return { booking: this.#serializeBooking(await NeighbourBooking.findById(cancelled._id).lean(), me._id, people), ...money };
  }

  /** The job is done: the provider with the customer's code, or the customer. */
  async complete(actor, id, body = {}) {
    const me = await neighbourService.context(actor);
    const booking = await this.#find(me, id);
    const asCustomer = String(booking.customer_identity_id) === String(me._id);
    if (booking.kind === 'rental') throw ApiError.conflict('A rental is finished by recording the car\'s return.', 'INVALID_TRANSITION');
    if (booking.status !== 'confirmed' || booking.payment_status !== 'paid') throw ApiError.conflict('Only a paid, confirmed booking can be finished.', 'INVALID_TRANSITION');
    if (pendingAdjustment(booking)) throw ApiError.conflict('A change of price is waiting for the customer. Answer it before finishing the booking.', 'ADJUSTMENT_PENDING');
    if (!asCustomer) {
      if (str(body.code).trim() !== booking.confirmation_code) throw ApiError.badRequest('That code is not right. Ask the customer for the code in their booking.', { code: 'the customer\'s 4-digit code' });
    }
    const by = asCustomer ? 'customer' : 'provider';
    const done = await NeighbourBooking.findOneAndUpdate(
      { _id: booking._id, status: 'confirmed' },
      { $set: { status: 'completed' }, $push: { history: { status: 'completed', at: new Date(), by } } },
      { returnDocument: 'after' }
    ).lean();
    if (!done) throw ApiError.conflict('This booking was just updated. Refresh and try again.', 'INVALID_TRANSITION');
    await this.#settleDone(done);
    const people = await this.#providers([done.provider_identity_id, done.customer_identity_id]);
    const fresh = await NeighbourBooking.findById(done._id).lean();
    notify(people.get(String(done.provider_identity_id)), { title: 'Booking finished', body: `${done.reference}: ${fresh.provider_earning_rwf} RWF was added to your balance.`, link: bookingLink(done) });
    if (!asCustomer) notify(people.get(String(done.customer_identity_id)), { title: 'Service done', body: `${done.reference} (${done.service?.name}) is finished. Thank you!`, link: bookingLink(done) });
    return { booking: this.#serializeBooking(fresh, me._id, people) };
  }

  /* ------------------------------ quotations ------------------------------ */

  /**
   * A customer asks a QUOTATION service for a price: their answers and the
   * time they would like. Nothing is paid and no time is held until they
   * accept the provider's price.
   */
  async requestQuote(actor, listingId, body = {}) {
    const me = await neighbourService.context(actor);
    if (!me.customer_id) throw ApiError.forbidden('Use your customer or My Neighbour account to ask for a price.', 'CUSTOMER_ACCOUNT_REQUIRED');
    const { listing, provider } = await this.#activeListing(listingId);
    if (String(listing.provider_identity_id) === String(me._id)) throw ApiError.badRequest('You cannot ask your own service for a price.');
    if (modelOf(listing) !== 'QUOTATION') throw ApiError.badRequest('This service has a price: book it directly.', { service: 'a service priced by quotation' });
    const { settings } = await catalogueContext();
    if (settings.quotations === false) throw ApiError.forbidden('Quotations are closed for now. Try again later.', 'QUOTATIONS_CLOSED');
    // The provider's questions must be answered (checked here, never trusted from the client).
    const { missing, ...item } = priceService(listing, body.selection || {}, { strict: true });

    await this.#expireStale();
    const open = await NeighbourBooking.countDocuments({ customer_identity_id: me._id, status: { $in: QUOTE_STATUSES } });
    if (open >= QUOTES_OPEN_PER_CUSTOMER) throw ApiError.conflict('You are waiting for several prices already. Wait for an answer or withdraw one first.', 'TOO_MANY_QUOTES');

    const startsAt = new Date(str(body.starts_at));
    if (Number.isNaN(startsAt.getTime())) throw ApiError.badRequest('Choose when you would like it.', { starts_at: 'one of the free times' });
    const menu = await this.#menuOf(listing.provider_identity_id);
    const minutes = listing.duration_minutes;
    const { today, last } = this.#dateRange();
    const date = rwanda(startsAt).date;
    const free = date >= today && date <= last ? await this.#slotsOn(listing, date, { minutes, menu, settings }) : [];
    if (!free.some((s) => s.starts_at === startsAt.toISOString())) throw ApiError.conflict('This time is no longer free. Choose another time.', 'SLOT_TAKEN');
    const endsAt = new Date(startsAt.getTime() + minutes * 60000);
    const now = new Date();
    const booking = await NeighbourBooking.create({
      reference: reference(),
      listing_id: listing._id,
      provider_identity_id: listing.provider_identity_id,
      customer_identity_id: me._id,
      customer_id: me.customer_id,
      service: {
        name: listing.name,
        category: listing.category,
        category_name: listing.category_name || '',
        location_label: listing.location?.label || '',
        lat: listing.location?.lat ?? null,
        lng: listing.location?.lng ?? null,
      },
      items: [item],
      subtotal_rwf: 0,
      discount_rwf: 0,
      currency: 'RWF',
      price_status: 'quote',
      price_rwf: 0,
      duration_minutes: minutes,
      starts_at: startsAt,
      ends_at: endsAt,
      block_end: new Date(endsAt.getTime() + (menu.buffer_minutes || 0) * 60000),
      note: clean(body.note, 300),
      status: 'quote_requested',
      quote: { requested_at: now },
      confirmation_code: String(crypto.randomInt(1000, 10000)),
      history: [{ status: 'quote_requested', at: now, by: 'customer' }],
    });
    notify(provider, { title: 'New request for a price', body: `${listing.name} on ${this.#when(booking)}: answer with your price.`, link: bookingLink(booking) });
    return { booking: await this.#view(booking.toObject(), me._id) };
  }

  /** The provider's price for a request: the price, how long it takes, a message and how long it stays valid. */
  async sendQuote(actor, id, body = {}) {
    const me = await neighbourService.context(actor);
    await this.#expireStale();
    const booking = await this.#find(me, id, { as: 'provider' });
    if (!QUOTE_STATUSES.includes(booking.status)) throw ApiError.conflict('This request can no longer be priced.', 'INVALID_TRANSITION');
    const price = Number(body.price_rwf);
    if (!Number.isInteger(price) || price < PRICE_MIN || price > PRICE_MAX) throw ApiError.badRequest(`Enter a price from ${PRICE_MIN} to ${PRICE_MAX} RWF.`, { price_rwf: `${PRICE_MIN}-${PRICE_MAX}` });
    const minutes = Number(body.duration_minutes);
    if (!Number.isInteger(minutes) || minutes < QUOTE_MINUTES_MIN || minutes > MAX_BOOKING_MINUTES || minutes % 5 !== 0) {
      throw ApiError.badRequest('Choose how long the job takes.', { duration_minutes: `${QUOTE_MINUTES_MIN}-${MAX_BOOKING_MINUTES}, steps of 5` });
    }
    const days = body.valid_days === undefined || body.valid_days === null || body.valid_days === '' ? QUOTE_VALID_DAYS : Number(body.valid_days);
    if (!Number.isInteger(days) || days < 1 || days > QUOTE_VALID_DAYS_MAX) throw ApiError.badRequest(`The price can stay valid for 1 to ${QUOTE_VALID_DAYS_MAX} days.`, { valid_days: `1-${QUOTE_VALID_DAYS_MAX}` });
    const now = new Date();
    const quote = {
      ...(booking.quote || {}),
      price_rwf: price,
      duration_minutes: minutes,
      message: clean(body.message, 300),
      valid_until: new Date(now.getTime() + days * 86400000),
      sent_at: now,
    };
    const updated = await NeighbourBooking.findOneAndUpdate(
      { _id: booking._id, status: booking.status },
      { $set: { status: 'quoted', quote }, $push: { history: { status: 'quoted', at: now, by: 'provider', note: `${price} RWF` } } },
      { returnDocument: 'after' }
    ).lean();
    if (!updated) throw ApiError.conflict('This request was just updated. Refresh and try again.', 'INVALID_TRANSITION');
    const people = await this.#providers([updated.provider_identity_id, updated.customer_identity_id]);
    notify(people.get(String(updated.customer_identity_id)), { title: 'Your price is here', body: `${updated.service?.name}: ${price} RWF. Accept it to book ${this.#when(updated)}.`, link: bookingLink(updated) });
    return { booking: this.#serializeBooking(updated, me._id, people) };
  }

  /** The customer accepts the price: the time is checked and held for the quoted length, then paid. */
  async acceptQuote(actor, id, body = {}) {
    const me = await neighbourService.context(actor);
    const booking = await this.#find(me, id, { as: 'customer' });
    const now = new Date();
    if (booking.status === 'quoted' && booking.quote?.valid_until && new Date(booking.quote.valid_until) < now) {
      await NeighbourBooking.updateOne(
        { _id: booking._id, status: 'quoted' },
        { $set: { status: 'expired' }, $push: { history: { status: 'expired', at: now, by: 'system', note: 'The quotation was not accepted in time' } } }
      );
      throw ApiError.conflict('This price is no longer valid. Ask the provider for a new one.', 'QUOTE_EXPIRED');
    }
    if (booking.status === 'expired' && booking.quote?.sent_at) throw ApiError.conflict('This price is no longer valid. Ask the provider for a new one.', 'QUOTE_EXPIRED');
    if (booking.status !== 'quoted') throw ApiError.conflict(booking.status === 'quote_requested' ? 'The provider has not sent a price yet.' : 'This quotation is already answered.', 'INVALID_TRANSITION');
    const listing = await NeighbourListing.findOne({ _id: booking.listing_id, deleted_at: null }).lean();
    if (!listing) throw ApiError.conflict('This service is no longer offered.', 'SERVICE_UNAVAILABLE');
    const phone = normalizePhone(str(body.phone || booking.payment_phone));
    if (!phone) throw ApiError.badRequest('Enter the mobile money number to pay with.', { phone: 'a Rwandan mobile number' });

    const [{ settings }, menu] = await Promise.all([catalogueContext(), this.#menuOf(listing.provider_identity_id)]);
    const price = booking.quote.price_rwf;
    const minutes = booking.quote.duration_minutes;
    const { today, last } = this.#dateRange();
    const date = rwanda(booking.starts_at).date;
    const free = date >= today && date <= last ? await this.#slotsOn(listing, date, { minutes, menu, settings }) : [];
    const slot = free.find((s) => s.starts_at === new Date(booking.starts_at).toISOString());
    if (!slot) throw ApiError.conflict('This time is no longer free for the whole job. Message the provider to agree on another time.', 'SLOT_TAKEN');
    const team = this.#teamFor(listing, menu, settings);
    const memberId = team.length ? slot.team_member_ids[0] || '' : '';
    const member = team.find((t) => t.id === memberId) || null;
    const endsAt = new Date(new Date(booking.starts_at).getTime() + minutes * 60000);
    const item = {
      ...(booking.items?.[0] || { name: booking.service?.name, pricing_model: 'QUOTATION', answers: [] }),
      lines: [{ kind: 'quote', id: 'quote', name: 'Quotation', quantity: 1, unit_price_rwf: price, amount_rwf: price, minutes }],
      subtotal_rwf: price,
      duration_minutes: minutes,
      price_status: 'quoted',
    };
    let held;
    try {
      held = await NeighbourBooking.findOneAndUpdate(
        { _id: booking._id, status: 'quoted' },
        {
          $set: {
            status: 'pending_payment',
            slot_hold: true,
            items: [item],
            subtotal_rwf: price,
            price_rwf: price,
            price_status: 'quoted',
            duration_minutes: minutes,
            ends_at: endsAt,
            block_end: new Date(endsAt.getTime() + (menu.buffer_minutes || 0) * 60000),
            slot_member: memberId,
            team_member: member ? { id: member.id, name: member.name } : { id: '', name: '' },
            expires_at: new Date(Date.now() + P().payWithinMinutes * 60000),
            payment_phone: phone,
            'quote.accepted_at': now,
          },
          $push: { history: { status: 'pending_payment', at: now, by: 'customer', note: 'Quotation accepted' } },
        },
        { returnDocument: 'after' }
      ).lean();
    } catch (error) {
      if (error?.code === 11000) throw ApiError.conflict('This time is no longer free for the whole job. Message the provider to agree on another time.', 'SLOT_TAKEN');
      throw error;
    }
    if (!held) throw ApiError.conflict('This quotation was just updated. Refresh and try again.', 'INVALID_TRANSITION');
    // Two different start times can still overlap for the same person: the earlier booking keeps it.
    const overlapping = await NeighbourBooking.find({
      _id: { $ne: held._id },
      provider_identity_id: held.provider_identity_id,
      slot_hold: true,
      starts_at: { $lt: held.block_end },
      $or: [{ block_end: { $gt: held.starts_at } }, { block_end: null, ends_at: { $gt: held.starts_at } }],
    }).select('slot_member').lean();
    if (overlapping.some((b) => NearbyServicesService.blocks(b, memberId))) {
      await NeighbourBooking.updateOne({ _id: held._id }, { $set: { status: 'quoted', price_rwf: 0, price_status: 'quote', items: booking.items, duration_minutes: booking.duration_minutes, ends_at: booking.ends_at, block_end: booking.block_end }, $unset: { slot_hold: 1, 'quote.accepted_at': 1 } });
      throw ApiError.conflict('This time is no longer free for the whole job. Message the provider to agree on another time.', 'SLOT_TAKEN');
    }
    let payment;
    try {
      payment = await this.pay(held, { phone });
    } catch (error) {
      // The booking stays, unpaid, until it expires: the customer can try again.
      if (error?.code !== 'PAYMENT_PROVIDER_UNAVAILABLE') throw error;
      payment = { payment_status: 'failed', error: error.message };
    }
    const fresh = await NeighbourBooking.findById(held._id).lean();
    if (fresh.status === 'confirmed') {
      const people = await this.#providers([fresh.provider_identity_id]);
      notify(people.get(String(fresh.provider_identity_id)), { title: 'Quotation accepted', body: `${fresh.service.name} on ${this.#when(fresh)} is booked and paid (${price} RWF).`, link: bookingLink(fresh) });
    }
    return { booking: await this.#view(fresh, me._id), payment };
  }

  /* ---------------------------- price changes ---------------------------- */

  /** The provider asks for a different total, with a reason. Nothing changes until the customer accepts. */
  async proposeAdjustment(actor, id, body = {}) {
    const me = await neighbourService.context(actor);
    const booking = await this.#find(me, id, { as: 'provider' });
    if (booking.kind === 'rental') throw ApiError.conflict('A rental\'s extra charges are added when the car comes back.', 'INVALID_TRANSITION');
    if (booking.status !== 'confirmed' || booking.payment_status !== 'paid' || booking.settled_at) {
      throw ApiError.conflict('You can change the price of a paid booking until it is finished.', 'INVALID_TRANSITION');
    }
    const reason = clean(body.reason, 300);
    if (!reason) throw ApiError.badRequest('Say why the price changes: the customer sees it.', { reason: 'required' });
    const price = Number(body.price_rwf);
    if (!Number.isInteger(price) || price < PRICE_MIN || price > PRICE_MAX) throw ApiError.badRequest(`Enter a price from ${PRICE_MIN} to ${PRICE_MAX} RWF.`, { price_rwf: `${PRICE_MIN}-${PRICE_MAX}` });
    if (price === booking.price_rwf) throw ApiError.badRequest('That is the price already.', { price_rwf: 'a different price' });
    if (pendingAdjustment(booking)) throw ApiError.conflict('A change of price is already waiting for the customer.', 'ADJUSTMENT_PENDING');
    const now = new Date();
    const adjustment = { id: crypto.randomBytes(6).toString('hex'), from_rwf: booking.price_rwf, to_rwf: price, reason, status: 'pending', created_at: now };
    const updated = await NeighbourBooking.findOneAndUpdate(
      { _id: booking._id, status: 'confirmed', settled_at: null, 'adjustments.status': { $nin: ['pending', 'awaiting_payment'] } },
      { $push: { adjustments: adjustment, history: { status: 'confirmed', at: now, by: 'provider', note: `Price change asked: ${booking.price_rwf} → ${price} RWF` } } },
      { returnDocument: 'after' }
    ).lean();
    if (!updated) throw ApiError.conflict('A change of price is already waiting for the customer.', 'ADJUSTMENT_PENDING');
    const people = await this.#providers([updated.provider_identity_id, updated.customer_identity_id]);
    notify(people.get(String(updated.customer_identity_id)), {
      title: 'The provider asks to change the price',
      body: `${updated.reference}: ${booking.price_rwf} → ${price} RWF. ${reason}`,
      link: bookingLink(updated),
    });
    return { booking: this.#serializeBooking(updated, me._id, people) };
  }

  /** The customer's answer to a price change: accept (pay more, or get the difference back) or keep the old price. */
  async answerAdjustment(actor, id, adjustmentId, body = {}) {
    const me = await neighbourService.context(actor);
    const booking = await this.#find(me, id, { as: 'customer' });
    const adjustment = (booking.adjustments || []).find((a) => a.id === str(adjustmentId));
    if (!adjustment) throw ApiError.notFound('Price change not found.');
    if (adjustment.status !== 'pending' || booking.status !== 'confirmed') throw ApiError.conflict('This price change is already answered.', 'INVALID_TRANSITION');
    const decision = str(body.decision);
    if (!['accept', 'decline'].includes(decision)) throw ApiError.badRequest('Accept or decline the new price.', { decision: 'accept or decline' });
    const now = new Date();
    const filter = { arrayFilters: [{ 'a.id': adjustment.id, 'a.status': 'pending' }], returnDocument: 'after' };
    // Only while this change still waits (two answers at once: one wins).
    const waiting = { adjustments: { $elemMatch: { id: adjustment.id, status: 'pending' } } };
    const people = await this.#providers([booking.provider_identity_id, booking.customer_identity_id]);
    const provider = people.get(String(booking.provider_identity_id));
    if (decision === 'decline') {
      const updated = await NeighbourBooking.findOneAndUpdate(
        { _id: booking._id, status: 'confirmed', ...waiting },
        { $set: { 'adjustments.$[a].status': 'declined', 'adjustments.$[a].answered_at': now }, $push: { history: { status: 'confirmed', at: now, by: 'customer', note: 'Price change declined' } } },
        filter
      ).lean();
      if (!updated) throw ApiError.conflict('This price change is already answered.', 'INVALID_TRANSITION');
      notify(provider, { title: 'Price change declined', body: `${booking.reference}: the customer keeps ${booking.price_rwf} RWF.`, link: bookingLink(booking) });
      return { booking: this.#serializeBooking(updated, me._id, people) };
    }
    if (booking.price_rwf !== adjustment.from_rwf) throw ApiError.conflict('The price changed meanwhile. Refresh and try again.', 'INVALID_TRANSITION');
    const diff = adjustment.to_rwf - adjustment.from_rwf;
    const priceStatus = booking.price_status === 'estimated' ? 'confirmed' : booking.price_status;

    if (diff < 0) {
      const updated = await NeighbourBooking.findOneAndUpdate(
        { _id: booking._id, status: 'confirmed', settled_at: null, price_rwf: adjustment.from_rwf, ...waiting },
        {
          $set: { 'adjustments.$[a].status': 'accepted', 'adjustments.$[a].answered_at': now, price_rwf: adjustment.to_rwf, subtotal_rwf: adjustment.to_rwf, price_status: priceStatus },
          $push: { history: { status: 'confirmed', at: now, by: 'customer', note: `New price accepted: ${adjustment.to_rwf} RWF` } },
        },
        filter
      ).lean();
      if (!updated) throw ApiError.conflict('This booking was just updated. Refresh and try again.', 'INVALID_TRANSITION');
      const refund = await this.#openRefund(updated, -diff, { by: 'customer', reason: 'Lower price agreed' });
      notify(provider, { title: 'New price accepted', body: `${booking.reference}: ${adjustment.to_rwf} RWF.`, link: bookingLink(booking) });
      return { booking: await this.#view(await NeighbourBooking.findById(booking._id).lean(), me._id), refund_rwf: refund };
    }

    // More to pay: the difference by mobile money (instant when payments are simulated).
    const phone = normalizePhone(str(body.phone || booking.payment_phone));
    if (!phone) throw ApiError.badRequest('Enter the mobile money number to pay with.', { phone: 'a Rwandan mobile number' });
    if (!config.payments.simulated) {
      const claimed = await NeighbourBooking.findOneAndUpdate(
        { _id: booking._id, status: 'confirmed', ...waiting },
        { $set: { 'adjustments.$[a].status': 'awaiting_payment' } },
        filter
      ).lean();
      if (!claimed) throw ApiError.conflict('This booking was just updated. Refresh and try again.', 'INVALID_TRANSITION');
      const pending = await Payment.create({
        neighbour_booking_id: booking._id,
        neighbour_adjustment_id: adjustment.id,
        customer_id: booking.customer_id,
        amount_rwf: diff,
        method: 'mobile_money',
        provider: 'paypack',
        status: 'processing',
        reference: payRef('PAYPACK'),
      });
      try {
        const sent = await paypackService.cashin({ amountRwf: diff, phone });
        await Payment.updateOne({ _id: pending._id }, { $set: { provider_reference: sent.reference } });
      } catch {
        await Payment.updateOne({ _id: pending._id }, { $set: { status: 'failed', failure_reason: 'The payment prompt could not be sent.' } });
        await NeighbourBooking.updateOne({ _id: booking._id }, { $set: { 'adjustments.$[a].status': 'pending' } }, { arrayFilters: [{ 'a.id': adjustment.id, 'a.status': 'awaiting_payment' }] });
        throw new ApiError(502, 'PAYMENT_PROVIDER_UNAVAILABLE', "We couldn't reach mobile money just now. Please try again in a moment.");
      }
      return { booking: await this.#view(await NeighbourBooking.findById(booking._id).lean(), me._id), payment: { payment_status: 'pending' } };
    }
    const payment = await Payment.create({
      neighbour_booking_id: booking._id,
      neighbour_adjustment_id: adjustment.id,
      customer_id: booking.customer_id,
      amount_rwf: diff,
      method: 'mobile_money',
      provider: 'momo_mock',
      status: 'successful',
      paid_at: now,
      reference: payRef('MOMO_MOCK'),
    });
    await this.#markAdjustmentPaid(booking._id, adjustment.id, payment);
    return { booking: await this.#view(await NeighbourBooking.findById(booking._id).lean(), me._id), payment: { payment_status: 'paid' } };
  }

  /** The difference of an accepted price change is paid: the new total applies (or, if the booking ended meanwhile, it goes back). */
  async #markAdjustmentPaid(bookingId, adjustmentId, payment) {
    const booking = await NeighbourBooking.findById(bookingId).lean();
    const adjustment = (booking?.adjustments || []).find((a) => a.id === adjustmentId);
    if (!booking || !adjustment) return null;
    const now = new Date();
    const updated = await NeighbourBooking.findOneAndUpdate(
      { _id: booking._id, status: 'confirmed', settled_at: null, adjustments: { $elemMatch: { id: adjustmentId, status: { $in: ['pending', 'awaiting_payment'] } } } },
      {
        $set: {
          'adjustments.$[a].status': 'accepted',
          'adjustments.$[a].answered_at': now,
          price_rwf: adjustment.to_rwf,
          subtotal_rwf: adjustment.to_rwf,
          price_status: booking.price_status === 'estimated' ? 'confirmed' : booking.price_status,
        },
        $inc: { paid_rwf: payment.amount_rwf },
        $push: { history: { status: 'confirmed', at: now, by: 'customer', note: `New price accepted and paid: ${adjustment.to_rwf} RWF` } },
      },
      { arrayFilters: [{ 'a.id': adjustmentId, 'a.status': { $in: ['pending', 'awaiting_payment'] } }], returnDocument: 'after' }
    ).lean();
    if (!updated) {
      // The booking was cancelled or finished before the money arrived: it all goes back.
      await NeighbourBooking.updateOne({ _id: booking._id }, { $inc: { paid_rwf: payment.amount_rwf } });
      await this.#openRefund({ ...booking, paid_rwf: (booking.paid_rwf || 0) + payment.amount_rwf }, payment.amount_rwf, { by: 'system', reason: 'The booking had ended before the payment arrived.' });
      return null;
    }
    await Transaction.create({
      type: 'service_payment',
      direction: 'credit',
      status: 'held',
      amount_rwf: payment.amount_rwf,
      customer_id: updated.customer_id,
      neighbour_booking_id: updated._id,
      reference: payment.reference,
      description: `Price change paid for service booking ${updated.reference}`,
    });
    const people = await this.#providers([updated.provider_identity_id]);
    notify(people.get(String(updated.provider_identity_id)), { title: 'New price accepted', body: `${updated.reference}: ${adjustment.to_rwf} RWF, paid.`, link: bookingLink(updated) });
    return updated;
  }

  /* -------------------------------- money -------------------------------- */

  /** The mobile money prompt for a booking (or in development an instant simulated payment). */
  async pay(booking, body = {}) {
    if (booking.payment_status === 'paid') return { payment_status: 'paid' };
    if (booking.payment_status === 'pending') throw ApiError.conflict('A payment is already waiting for your approval on your phone.', 'PAYMENT_PENDING');
    const phone = normalizePhone(str(body.phone || booking.payment_phone));
    if (!phone) throw ApiError.badRequest('Enter the mobile money number to pay with.', { phone: 'a Rwandan mobile number' });
    const amount = booking.price_rwf;
    await NeighbourBooking.updateOne({ _id: booking._id }, { $set: { payment_phone: phone } });

    if (!config.payments.simulated) {
      const pending = await Payment.create({
        neighbour_booking_id: booking._id,
        customer_id: booking.customer_id,
        amount_rwf: amount,
        method: 'mobile_money',
        provider: 'paypack',
        status: 'processing',
        reference: payRef('PAYPACK'),
      });
      try {
        const sent = await paypackService.cashin({ amountRwf: amount, phone });
        await Payment.updateOne({ _id: pending._id }, { $set: { provider_reference: sent.reference } });
      } catch {
        await Payment.updateOne({ _id: pending._id }, { $set: { status: 'failed', failure_reason: 'The payment prompt could not be sent.' } });
        await NeighbourBooking.updateOne({ _id: booking._id }, { $set: { payment_status: 'failed' } });
        throw new ApiError(502, 'PAYMENT_PROVIDER_UNAVAILABLE', "We couldn't reach mobile money just now. Please try again in a moment.");
      }
      await NeighbourBooking.updateOne({ _id: booking._id }, { $set: { payment_status: 'pending' } });
      return { payment_status: 'pending' };
    }

    const payment = await Payment.create({
      neighbour_booking_id: booking._id,
      customer_id: booking.customer_id,
      amount_rwf: amount,
      method: 'mobile_money',
      provider: 'momo_mock',
      status: 'successful',
      paid_at: new Date(),
      reference: payRef('MOMO_MOCK'),
    });
    await this.#markPaid(booking._id, payment);
    return { payment_status: 'paid' };
  }

  /** Money received: held until the job is done, and the booking is confirmed. */
  async #markPaid(bookingId, payment) {
    let booking = await NeighbourBooking.findOneAndUpdate(
      { _id: bookingId, payment_status: { $in: ['unpaid', 'pending', 'failed'] } },
      { $set: { payment_status: 'paid', paid_rwf: payment.amount_rwf } },
      { returnDocument: 'after' }
    ).lean();
    if (!booking) return null;
    await Transaction.create({
      type: 'service_payment',
      direction: 'credit',
      status: 'held',
      amount_rwf: payment.amount_rwf,
      customer_id: booking.customer_id,
      neighbour_booking_id: booking._id,
      reference: payment.reference,
      description: `Payment for service booking ${booking.reference}`,
    });
    const confirmed = await NeighbourBooking.findOneAndUpdate(
      { _id: booking._id, status: 'pending_payment' },
      { $set: { status: 'confirmed', expires_at: null }, $push: { history: { status: 'confirmed', at: new Date(), by: 'system', note: 'Paid' } } },
      { returnDocument: 'after' }
    ).lean();
    if (confirmed) {
      booking = confirmed;
      const people = await this.#providers([booking.provider_identity_id, booking.customer_identity_id]);
      notify(people.get(String(booking.customer_identity_id)), { title: 'Booking confirmed', body: `${booking.reference}: ${booking.service?.name} on ${this.#when(booking)}. ${booking.kind === 'rental' ? `Show your code ${booking.confirmation_code} when you collect the car.` : `Show your code ${booking.confirmation_code} when it is done.`}`, link: bookingLink(booking) });
      if (payment.provider === 'paypack') notify(people.get(String(booking.provider_identity_id)), { title: 'New booking', body: `${booking.service?.name} on ${this.#when(booking)} is booked and paid.`, link: bookingLink(booking) });
    } else if (['cancelled', 'expired'].includes(booking.status)) {
      // Paid after the booking had ended (a late approval): all of it goes back.
      await this.#refundAll(booking, { by: 'system', reason: 'The booking had ended before the payment arrived.' });
    }
    return booking;
  }

  /** Paypack's answer (webhook or check). Null when the payment is not a service booking's. */
  async settleProviderPayment(providerReference, status) {
    const known = await Payment.findOne({ provider_reference: providerReference, neighbour_booking_id: { $ne: null } }).lean();
    if (!known) return null;
    if (status === 'processing') return known;
    const payment = await Payment.findOneAndUpdate(
      { _id: known._id, status: 'processing' },
      status === 'successful'
        ? { $set: { status: 'successful', paid_at: new Date() } }
        : { $set: { status: 'failed', failure_reason: 'The payment was not approved on the phone.' } },
      { returnDocument: 'after' }
    ).lean();
    if (!payment) return known;
    if (payment.neighbour_adjustment_id) {
      if (payment.status === 'successful') await this.#markAdjustmentPaid(payment.neighbour_booking_id, payment.neighbour_adjustment_id, payment);
      else {
        await NeighbourBooking.updateOne(
          { _id: payment.neighbour_booking_id },
          { $set: { 'adjustments.$[a].status': 'pending' } },
          { arrayFilters: [{ 'a.id': payment.neighbour_adjustment_id, 'a.status': 'awaiting_payment' }] }
        );
      }
      return payment;
    }
    if (payment.status === 'successful') await this.#markPaid(payment.neighbour_booking_id, payment);
    else await NeighbourBooking.updateOne({ _id: payment.neighbour_booking_id, payment_status: 'pending' }, { $set: { payment_status: 'failed' } });
    return payment;
  }

  async #claim(bookingId) {
    return NeighbourBooking.findOneAndUpdate({ _id: bookingId, settled_at: null }, { $set: { settled_at: new Date() } }, { returnDocument: 'after' }).lean();
  }

  async #creditProvider(booking, amountRwf, what) {
    const fee = platformFee(amountRwf);
    const earning = amountRwf - fee;
    const provider = await NeighbourProvider.findOneAndUpdate(
      { identity_id: booking.provider_identity_id },
      { $inc: { balance_rwf: earning, total_earned_rwf: earning } },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    ).lean();
    await Transaction.create([
      { type: 'service_provider_earning', direction: 'internal', status: 'settled', amount_rwf: earning, neighbour_booking_id: booking._id, neighbour_provider_id: provider._id, customer_id: booking.customer_id, reference: booking.reference, description: `${what}: provider's share` },
      { type: 'service_platform_fee', direction: 'internal', status: 'settled', amount_rwf: fee, neighbour_booking_id: booking._id, neighbour_provider_id: provider._id, reference: booking.reference, description: `${what}: platform fee (${P().platformFeePercent}%)` },
    ]);
    return { earning, fee };
  }

  async #settleDone(booking) {
    const claimed = await this.#claim(booking._id);
    if (!claimed || claimed.payment_status !== 'paid') return;
    const { earning, fee } = await this.#creditProvider(claimed, heldOf(claimed), `Booking ${claimed.reference}`);
    await NeighbourBooking.updateOne({ _id: claimed._id }, { $set: { provider_earning_rwf: earning, platform_fee_rwf: fee } });
  }

  async #settleWithFee(booking, feeRwf, { by, reason }) {
    const claimed = await this.#claim(booking._id);
    if (!claimed || claimed.payment_status !== 'paid') return { fee_rwf: 0, refund_rwf: 0 };
    const held = heldOf(claimed);
    const fee = Math.min(feeRwf, held);
    const { earning, fee: platform } = await this.#creditProvider(claimed, fee, `${reason} (${claimed.reference})`);
    await NeighbourBooking.updateOne({ _id: claimed._id }, { $set: { fee_rwf: fee, provider_earning_rwf: earning, platform_fee_rwf: platform } });
    const refund = await this.#openRefund(claimed, held - fee, { by, reason });
    return { fee_rwf: fee, refund_rwf: refund };
  }

  async #refundAll(booking, { by, reason }) {
    const claimed = await this.#claim(booking._id);
    if (!claimed || claimed.payment_status !== 'paid') return 0;
    return this.#openRefund(claimed, heldOf(claimed), { by, reason });
  }

  async #openRefund(booking, amount, { by = 'system', reason = '' } = {}) {
    if (amount <= 0) return 0;
    await NeighbourBooking.updateOne({ _id: booking._id }, { $inc: { refunded_rwf: amount } });
    await require('./refundService').openNeighbourRefund({ booking, amount, by, reason });
    runInBackground('nearbyServices: notifyRefund', notificationService.notifyCustomers([booking.customer_id], {
      type: 'refund_update',
      title: 'Refund on its way',
      body: `${amount} RWF for ${booking.reference} will be sent back to ${booking.payment_phone || 'your mobile money'}.`,
      link: bookingLink(booking),
    }).catch(logFailure('nearbyServices: notifyCustomers', 0)));
    return amount;
  }

  /** Called by refundService when an admin (or the payout service) has sent a service refund. */
  async onRefundSent(refund) {
    const booking = await NeighbourBooking.findById(refund.neighbour_booking_id).lean();
    // A refund of a lowered price leaves a live booking paid (it can still be finished).
    if (!booking || !['cancelled', 'expired'].includes(booking.status)) return;
    const sent = await Refund.aggregate([{ $match: { neighbour_booking_id: booking._id, status: 'completed' } }, { $group: { _id: null, total: { $sum: '$amount_rwf' } } }]);
    const total = sent[0]?.total || 0;
    await NeighbourBooking.updateOne({ _id: booking._id }, { $set: { payment_status: total >= booking.paid_rwf ? 'refunded' : 'partly_refunded' } });
  }

  /* ------------------------------- earnings ------------------------------- */

  async earnings(actor) {
    const me = await neighbourService.context(actor);
    const provider = await NeighbourProvider.findOne({ identity_id: me._id }).lean();
    const [settled, payouts] = await Promise.all([
      NeighbourBooking.find({ provider_identity_id: me._id, settled_at: { $ne: null } }).sort({ settled_at: -1 }).limit(100).lean(),
      provider ? Withdrawal.find({ payee_type: 'service_provider', neighbour_provider_id: provider._id }).sort({ created_at: -1 }).limit(50).lean() : [],
    ]);
    return {
      balance_rwf: provider?.balance_rwf || 0,
      total_earned_rwf: provider?.total_earned_rwf || 0,
      min_payout_rwf: P().minPayoutRwf,
      platform_fee_percent: P().platformFeePercent,
      bookings: settled.map((b) => ({
        booking_id: String(b._id),
        reference: b.reference,
        service_name: b.service?.name || '',
        status: b.status,
        price_rwf: b.price_rwf,
        fee_rwf: b.fee_rwf,
        provider_earning_rwf: b.provider_earning_rwf,
        platform_fee_rwf: b.platform_fee_rwf,
        settled_at: b.settled_at,
      })),
      payouts: payouts.map((w) => ({ id: String(w._id), amount_rwf: w.amount_rwf, status: w.status, phone: w.account_number, reference: w.reference, failure_reason: w.failure_reason, created_at: w.created_at, processed_at: w.processed_at })),
    };
  }

  /** The provider asks to be paid: the amount leaves their balance now (atomic). */
  async requestPayout(actor, body = {}) {
    const me = await neighbourService.context(actor);
    const amount = Number(body.amount_rwf);
    if (!Number.isInteger(amount) || amount < P().minPayoutRwf) {
      throw ApiError.badRequest(`Ask for at least ${P().minPayoutRwf} RWF.`, { amount_rwf: `whole number, at least ${P().minPayoutRwf}` });
    }
    const phone = normalizePhone(str(body.phone));
    if (!phone) throw ApiError.badRequest('Enter the mobile money number to be paid on.', { phone: 'a Rwandan mobile number' });
    const provider = await NeighbourProvider.findOneAndUpdate({ identity_id: me._id, balance_rwf: { $gte: amount } }, { $inc: { balance_rwf: -amount } }, { returnDocument: 'after' }).lean();
    if (!provider) {
      const current = await NeighbourProvider.findOne({ identity_id: me._id }).lean();
      throw ApiError.conflict(`Your balance is ${current?.balance_rwf || 0} RWF.`, 'INSUFFICIENT_BALANCE');
    }
    let withdrawal;
    try {
      withdrawal = await Withdrawal.create({
        payee_type: 'service_provider',
        neighbour_provider_id: provider._id,
        amount_rwf: amount,
        method: 'mobile_money',
        method_label: 'Mobile money',
        account_number: phone,
        account_name: me.neighbour?.display_name || '',
        status: 'processing',
      });
    } catch (error) {
      await NeighbourProvider.updateOne({ _id: provider._id }, { $inc: { balance_rwf: amount } });
      throw error;
    }
    const sent = await activeProvider().send({ amountRwf: amount, destination: { type: 'mobile_money', phone }, reference: String(withdrawal._id) }).catch(() => ({ status: 'manual' }));
    if (sent.status === 'sent') await this.completePayout(withdrawal._id, { reference: sent.providerReference || 'auto' }, null);
    runInBackground('nearbyServices: notifyAdmin', notificationService.notifyAdmin({
      type: 'payout_requested',
      title: 'Service provider payout requested',
      body: `${me.neighbour?.display_name || 'A provider'} asks for ${amount} RWF on ${phone}.`,
      link: '/admin-dashboard/money/service-payouts',
    }));
    return { id: String(withdrawal._id), amount_rwf: amount, status: 'processing', phone };
  }

  /* -------------------------------- admins -------------------------------- */

  /** Services providers made themselves (not from a template), newest first, for super admins to review. */
  async adminCustomServices(query = {}) {
    await catalogueContext();
    const filter = { template_id: null, deleted_at: null };
    const status = str(query.review).trim();
    if (['pending', 'kept', 'paused'].includes(status)) filter['review.status'] = status;
    const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
    const [list, total] = await Promise.all([
      NeighbourListing.find(filter).sort({ created_at: -1 }).skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).lean(),
      NeighbourListing.countDocuments(filter),
    ]);
    const people = await this.#providers(list.map((l) => l.provider_identity_id));
    return {
      services: list.map((l) => ({
        ...this.#serializeListing(l, people.get(String(l.provider_identity_id)), null),
        review: { status: l.review?.status || 'pending', note: l.review?.note || '', at: l.review?.at || null },
      })),
      meta: { page, limit: PAGE_SIZE, total },
    };
  }

  /** Keep a custom service, or pause it with a reason the provider sees. */
  async adminReviewService(admin, id, body = {}, req) {
    const decision = str(body.decision);
    if (!['keep', 'pause'].includes(decision)) throw ApiError.badRequest('Choose keep or pause.', { decision: 'keep or pause' });
    const note = clean(body.note, 300);
    if (decision === 'pause' && note.length < 3) throw ApiError.badRequest('Say why the service is paused: the provider sees it.', { note: 'at least 3 characters' });
    const listing = await NeighbourListing.findOne({ _id: parseObjectId(id, 'id'), deleted_at: null }).lean();
    if (!listing) throw ApiError.notFound('Service not found.');
    const set = { review: { status: decision === 'keep' ? 'kept' : 'paused', note, at: new Date() } };
    if (decision === 'pause') set.status = 'paused';
    const updated = await NeighbourListing.findByIdAndUpdate(listing._id, { $set: set }, { returnDocument: 'after' }).lean();
    await require('./adminActionLogService').record(admin, {
      action: decision === 'keep' ? 'neighbour.service_kept' : 'neighbour.service_paused',
      target_type: 'neighbour_service',
      target_id: String(listing._id),
      target_label: listing.name,
      metadata: { note },
    }, req).catch(() => null);
    if (decision === 'pause') {
      const provider = await AccountIdentity.findById(listing.provider_identity_id).lean();
      notify(provider, { title: 'Service paused', body: `KitchenLink paused "${listing.name}": ${note}`, link: '/neighbour/services?tab=mine' });
    }
    const people = await this.#providers([listing.provider_identity_id]);
    return { service: { ...this.#serializeListing(updated, people.get(String(listing.provider_identity_id)), null), review: { status: updated.review.status, note: updated.review.note, at: updated.review.at } } };
  }

  async adminBookings(query = {}) {
    const filter = {};
    if (query.status) {
      if (!['quote_requested', 'quoted', 'requested', 'pending_payment', 'confirmed', 'active', 'returned', 'completed', 'cancelled', 'expired'].includes(query.status)) throw ApiError.badRequest('Unknown status.', { status: 'unknown' });
      filter.status = query.status;
    }
    if (query.kind === 'rental') filter.kind = 'rental';
    if (query.kind === 'service') filter.kind = { $ne: 'rental' };
    if (query.disputed === 'true') filter['rental.charges_status'] = 'disputed';
    const q = clean(query.q, 40);
    if (q) filter.$or = [{ reference: new RegExp(escapeRegex(q), 'i') }, { 'service.name': new RegExp(escapeRegex(q), 'i') }];
    const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
    const [list, total] = await Promise.all([
      NeighbourBooking.find(filter).sort({ created_at: -1 }).skip((page - 1) * 50).limit(50).lean(),
      NeighbourBooking.countDocuments(filter),
    ]);
    const people = await this.#providers(list.flatMap((b) => [b.provider_identity_id, b.customer_identity_id]));
    return {
      items: list.map((b) => ({ ...this.#serializeBooking(b, null, people), provider_earning_rwf: b.provider_earning_rwf || 0, platform_fee_rwf: b.platform_fee_rwf || 0, payment_phone: b.payment_phone })),
      meta: { page, limit: 50, total },
    };
  }

  async adminPayouts(query = {}) {
    const filter = { payee_type: 'service_provider' };
    if (query.status) {
      if (!['processing', 'completed', 'failed'].includes(query.status)) throw ApiError.badRequest('Unknown status.', { status: 'unknown' });
      filter.status = query.status;
    }
    const list = await Withdrawal.find(filter).sort({ created_at: -1 }).limit(200).lean();
    const providers = await NeighbourProvider.find({ _id: { $in: list.map((w) => w.neighbour_provider_id) } }).lean();
    const byId = new Map(providers.map((p) => [String(p._id), p]));
    const people = await this.#providers(providers.map((p) => p.identity_id));
    return {
      items: list.map((w) => {
        const provider = byId.get(String(w.neighbour_provider_id));
        const person = provider ? people.get(String(provider.identity_id)) : null;
        return {
          id: String(w._id),
          provider: provider ? { ...personOf(person), balance_rwf: provider.balance_rwf } : null,
          amount_rwf: w.amount_rwf,
          phone: w.account_number,
          status: w.status,
          reference: w.reference,
          failure_reason: w.failure_reason,
          created_at: w.created_at,
          processed_at: w.processed_at,
        };
      }),
    };
  }

  async #payoutPerson(withdrawal) {
    const provider = await NeighbourProvider.findById(withdrawal.neighbour_provider_id).lean();
    return provider ? AccountIdentity.findById(provider.identity_id).lean() : null;
  }

  /** The money was sent: only with the transfer reference. */
  async completePayout(withdrawalId, body = {}, admin) {
    const ref = clean(body.reference, 100);
    if (!ref) throw ApiError.badRequest('Enter the transfer reference (e.g. the MoMo transaction id).', { reference: 'required' });
    const done = await Withdrawal.findOneAndUpdate(
      { _id: parseObjectId(String(withdrawalId), 'withdrawal_id'), payee_type: 'service_provider', status: 'processing' },
      { $set: { status: 'completed', reference: ref, processed_at: new Date() } },
      { returnDocument: 'after' }
    ).lean();
    if (!done) throw ApiError.conflict('This payout is not waiting to be sent.', 'INVALID_TRANSITION');
    await Transaction.create({
      type: 'withdrawal',
      direction: 'debit',
      status: 'settled',
      amount_rwf: done.amount_rwf,
      neighbour_provider_id: done.neighbour_provider_id,
      reference: ref,
      description: `Service provider payout to ${done.account_number}`,
      metadata: { withdrawal_id: String(done._id), admin_id: admin ? String(admin._id) : null },
    });
    notify(await this.#payoutPerson(done), { title: 'Payout sent', body: `${done.amount_rwf} RWF was sent to ${done.account_number} (ref ${ref}).`, link: '/neighbour/services?tab=earnings' });
    return { payout: { id: String(done._id), status: done.status, reference: done.reference } };
  }

  /** The transfer failed: the amount goes back to the provider's balance. */
  async failPayout(withdrawalId, body = {}) {
    const reason = clean(body.reason, 300);
    if (!reason) throw ApiError.badRequest('Say why the payout failed.', { reason: 'required' });
    const failed = await Withdrawal.findOneAndUpdate(
      { _id: parseObjectId(String(withdrawalId), 'withdrawal_id'), payee_type: 'service_provider', status: 'processing' },
      { $set: { status: 'failed', failure_reason: reason, processed_at: new Date() } },
      { returnDocument: 'after' }
    ).lean();
    if (!failed) throw ApiError.conflict('This payout is not waiting to be sent.', 'INVALID_TRANSITION');
    await NeighbourProvider.updateOne({ _id: failed.neighbour_provider_id }, { $inc: { balance_rwf: failed.amount_rwf } });
    notify(await this.#payoutPerson(failed), { title: 'Payout failed', body: `${failed.amount_rwf} RWF is back in your balance: ${reason}`, link: '/neighbour/services?tab=earnings' });
    return { payout: { id: String(failed._id), status: failed.status } };
  }

  /* ------------------------------- the books ------------------------------- */

  /** Nearby services terms of the platform ledger (platformLedgerService.snapshot). */
  async ledgerTerms() {
    const sum = async (match) => (await Transaction.aggregate([{ $match: match }, { $group: { _id: null, t: { $sum: '$amount_rwf' } } }]))[0]?.t || 0;
    const [collected, fees, paidOut, held, balances, processing] = await Promise.all([
      sum({ type: 'service_payment' }),
      sum({ type: 'service_platform_fee' }),
      sum({ type: 'withdrawal', neighbour_provider_id: { $ne: null } }),
      NeighbourBooking.aggregate([{ $match: { payment_status: 'paid', settled_at: null } }, { $group: { _id: null, t: { $sum: '$paid_rwf' } } }]).then((r) => r[0]?.t || 0),
      NeighbourProvider.aggregate([{ $group: { _id: null, t: { $sum: '$balance_rwf' } } }]).then((r) => r[0]?.t || 0),
      Withdrawal.aggregate([{ $match: { payee_type: 'service_provider', status: 'processing' } }, { $group: { _id: null, t: { $sum: '$amount_rwf' } } }]).then((r) => r[0]?.t || 0),
    ]);
    return { collected, fees, paidOut, held, payable: balances + processing };
  }
}

module.exports = new NearbyServicesService();
module.exports.CATEGORIES = CATEGORIES;
