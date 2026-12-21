/**
 * Vendor (kitchen) business types. Stored on every vendor as the `code`;
 * responses also carry the `label`. A kitchen's food categories are set
 * automatically from its type (DEFAULT_FOOD_CATEGORIES below), but its menu
 * is NOT limited by them: a Home Cook can sell any kind of food.
 *
 * Keep in sync with frontend/src/data/vendorTypes.js.
 */
const ApiError = require('../utils/ApiError');

/**
 * KitchenLink's customer services. Every seller belongs to exactly one,
 * decided by its business type (`service` on each type below): FOOD kitchens
 * sell dishes, GROCERY shops sell products. TAXI has no sellers (drivers are
 * customers who switch on driver mode). Lists that don't name a service show
 * FOOD, as they always have, so older apps keep working.
 */
const SERVICES = [
  { code: 'food', label: 'Food', seller_label: 'Kitchen', description: 'Meals from kitchens, restaurants and home cooks.' },
  { code: 'grocery', label: 'Groceries', seller_label: 'Grocery shop', description: 'Fresh food and everyday groceries from shops near you.' },
  { code: 'taxi', label: 'Taxi', seller_label: 'Driver', description: 'A taxi, a shared ride, or a vehicle to move your things.' },
];
const SERVICE_CODES = SERVICES.map((service) => service.code);
const SELLER_SERVICES = ['food', 'grocery'];

const VENDOR_TYPES = [
  { code: 'home_cook', label: 'Home Cook', description: 'Home-made meals cooked in a family kitchen.' },
  { code: 'restaurant', label: 'Restaurant', description: 'A sit-down or takeaway restaurant with a full menu.' },
  { code: 'cafe', label: 'Café', description: 'Coffee, tea, light meals and snacks.' },
  { code: 'bakery', label: 'Bakery', description: 'Bread, cakes, pastries and baked goods.' },
  { code: 'caterer', label: 'Caterer', description: 'Food for events, offices and large groups.' },
  { code: 'food_truck', label: 'Food Truck', description: 'Street food from a mobile kitchen.' },
  { code: 'chef', label: 'Chef', description: 'A professional chef cooking signature dishes.' },
  { code: 'meal_prep', label: 'Meal Prep', description: 'Ready-made meals prepared in advance for the week.' },
  { code: 'juice_drinks', label: 'Juice & Drinks', description: 'Fresh juices, smoothies and other drinks.' },
  // Catch-all for legitimate food businesses that don't fit the types above
  // (kiosks, cultural or diet-specific kitchens, dessert shops, hybrids, niche
  // sellers, pop-up/cloud kitchens). Same features as every type, no extra rules.
  {
    code: 'other',
    label: 'Other',
    title: 'Other food business',
    description: 'Any food business that does not fit the types above (specialty, niche, or unique concept).',
  },
  // ---- Groceries ----
  { code: 'supermarket', service: 'grocery', label: 'Supermarket', description: 'A large shop with groceries and household goods.' },
  { code: 'grocery_shop', service: 'grocery', label: 'Grocery Shop', description: 'A neighbourhood shop (alimentation) with everyday groceries.' },
  { code: 'fresh_produce', service: 'grocery', label: 'Fruits & Vegetables', description: 'Fresh fruits and vegetables from a market stall or shop.' },
  { code: 'butchery', service: 'grocery', label: 'Butchery', description: 'Meat, poultry and fish.' },
  { code: 'dairy_shop', service: 'grocery', label: 'Dairy Shop', description: 'Milk, yoghurt, cheese and eggs.' },
  {
    code: 'other_grocery',
    service: 'grocery',
    label: 'Other',
    title: 'Other grocery business',
    description: 'Any grocery business that does not fit the types above.',
  },
  // ---- Shops (listed in the Marketplace) ----
  // A shop runs exactly like a grocery shop (products, stock, picking, its own
  // basket and staff roles: service 'grocery'), with no kitchen needed. Only
  // where customers find it differs: its products are in the Marketplace, not
  // in Groceries (`listing` below).
  { code: 'general_shop', service: 'grocery', listing: 'marketplace', label: 'General Shop', description: 'A shop with all kinds of everyday products.' },
  { code: 'electronics', service: 'grocery', listing: 'marketplace', label: 'Phones & Electronics', description: 'Phones, accessories, computers and electronics.' },
  { code: 'fashion', service: 'grocery', listing: 'marketplace', label: 'Clothes & Shoes', description: 'Clothes, shoes, bags and accessories.' },
  { code: 'beauty', service: 'grocery', listing: 'marketplace', label: 'Beauty & Care', description: 'Cosmetics, hair and personal care products.' },
  { code: 'home_living', service: 'grocery', listing: 'marketplace', label: 'Home & Living', description: 'Furniture, decoration, kitchenware and home products.' },
  {
    code: 'other_shop',
    service: 'grocery',
    listing: 'marketplace',
    label: 'Other',
    title: 'Other shop',
    description: 'Any shop that does not fit the types above.',
  },
];
// Every type above without a service is a FOOD kitchen.
VENDOR_TYPES.forEach((type) => { type.service = type.service || 'food'; });
// Where customers find a seller: food kitchens in Food, grocery shops in
// Groceries, shops in the Marketplace.
VENDOR_TYPES.forEach((type) => { type.listing = type.listing || (type.service === 'grocery' ? 'groceries' : 'food'); });

/**
 * What each type does well, what it is less suited for, and a short note.
 * These are SOFT guidance only: no type is blocked from any feature or food.
 * `features` are the platform tools that suit the type best (shown as tips
 * on the kitchen dashboard): immediate, scheduled, preorder (Tomorrow's
 * Special), offer_days, pickup, delivery.
 */
const PROFILES = {
  home_cook: {
    strengths: ['Sell any food', 'Scheduled orders & pre-orders', "Tomorrow's Special", 'Small daily capacity', 'Personal touch'],
    less_suited: ['High-volume immediate orders', 'Large catering', 'Formal dine-in feel'],
    note: 'Best for homemade food with limited daily slots.',
    features: ['preorder', 'scheduled', 'pickup'],
  },
  restaurant: {
    strengths: ['Full menu', 'High volume', 'Immediate & scheduled orders', 'Delivery & pick-up'],
    less_suited: ['Very small home-style batches'],
    note: 'Classic full-service kitchen.',
    features: ['immediate', 'scheduled', 'delivery', 'pickup'],
  },
  cafe: {
    strengths: ['Coffee', 'Light meals', 'Breakfast', 'Snacks', 'Quick orders'],
    less_suited: ['Heavy main meals', 'Large catering', 'Late-night heavy food'],
    note: 'Casual and daytime-focused.',
    features: ['immediate', 'pickup'],
  },
  bakery: {
    strengths: ['Bread', 'Cakes', 'Pastries', 'Desserts', 'Pre-orders'],
    less_suited: ['Full savoury meals', 'Hot cooked dishes as the main business'],
    note: 'Can still sell savoury items.',
    features: ['preorder', 'scheduled', 'offer_days'],
  },
  caterer: {
    strengths: ['Bulk orders', 'Events', 'Advance & scheduled orders', 'Large quantities'],
    less_suited: ['Small single-portion immediate orders'],
    note: 'Strong with Offer Days and pre-orders.',
    features: ['offer_days', 'preorder', 'scheduled'],
  },
  food_truck: {
    strengths: ['Mobile location', 'Street-style food', 'Quick service'],
    less_suited: ['Fixed-address fine dining', 'Large advance catering'],
    note: 'Location can change.',
    features: ['immediate', 'pickup'],
  },
  chef: {
    strengths: ['Custom menus', 'Private dining', 'Premium & specialty dishes', 'Scheduled orders'],
    less_suited: ['High-volume standard delivery', 'Cheap daily meals'],
    note: 'More personalised and higher-end.',
    features: ['scheduled', 'preorder', 'offer_days'],
  },
  meal_prep: {
    strengths: ['Weekly plans', 'Portioned meals', 'Subscriptions', 'Scheduled orders'],
    less_suited: ['On-demand single hot meals', 'Café-style snacks'],
    note: 'Best with recurring orders.',
    features: ['scheduled', 'offer_days', 'preorder'],
  },
  juice_drinks: {
    strengths: ['Juices', 'Smoothies', 'Beverages', 'Light add-ons'],
    less_suited: ['Full solid meals as the main offering'],
    note: 'Can still sell light food.',
    features: ['immediate', 'pickup'],
  },
  other: {
    strengths: ["Any specialty or niche concept that doesn't fit the types above"],
    less_suited: [],
    note: 'Catch-all for unique businesses — fully open.',
    features: ['immediate', 'scheduled', 'preorder', 'offer_days'],
  },
  supermarket: {
    strengths: ['Wide range of products', 'Household essentials', 'Delivery & pick-up'],
    less_suited: [],
    note: 'One shop for the whole shopping list.',
    features: ['immediate', 'scheduled', 'delivery', 'pickup'],
  },
  grocery_shop: {
    strengths: ['Everyday groceries', 'Quick orders', 'Close to customers'],
    less_suited: ['Very large orders'],
    note: 'The neighbourhood shop, online.',
    features: ['immediate', 'scheduled', 'pickup'],
  },
  fresh_produce: {
    strengths: ['Fresh fruits', 'Vegetables', 'Sold by kilogram or piece'],
    less_suited: ['Packaged and household products'],
    note: 'Fresh produce every day.',
    features: ['immediate', 'scheduled', 'pickup'],
  },
  butchery: {
    strengths: ['Fresh meat', 'Poultry', 'Fish', 'Cut to order'],
    less_suited: ['Dry groceries'],
    note: 'Meat and fish, cut to order.',
    features: ['immediate', 'scheduled', 'pickup'],
  },
  dairy_shop: {
    strengths: ['Milk', 'Yoghurt', 'Cheese', 'Eggs'],
    less_suited: ['Dry groceries'],
    note: 'Fresh dairy every day.',
    features: ['immediate', 'scheduled', 'pickup'],
  },
  other_grocery: {
    strengths: ['Any grocery products'],
    less_suited: [],
    note: 'Catch-all for grocery businesses — fully open.',
    features: ['immediate', 'scheduled', 'pickup'],
  },
  general_shop: {
    strengths: ['Many kinds of products', 'Delivery & pick-up'],
    less_suited: [],
    note: 'Your shop, online in the Marketplace.',
    features: ['immediate', 'scheduled', 'delivery', 'pickup'],
  },
  electronics: {
    strengths: ['Phones', 'Accessories', 'Computers', 'Electronics'],
    less_suited: [],
    note: 'Sell devices and accessories in the Marketplace.',
    features: ['immediate', 'scheduled', 'delivery', 'pickup'],
  },
  fashion: {
    strengths: ['Clothes', 'Shoes', 'Bags', 'Sizes and colours as options'],
    less_suited: [],
    note: 'Sell clothes and shoes in the Marketplace.',
    features: ['immediate', 'scheduled', 'delivery', 'pickup'],
  },
  beauty: {
    strengths: ['Cosmetics', 'Hair care', 'Personal care'],
    less_suited: [],
    note: 'Sell beauty products in the Marketplace.',
    features: ['immediate', 'scheduled', 'delivery', 'pickup'],
  },
  home_living: {
    strengths: ['Furniture', 'Decoration', 'Kitchenware'],
    less_suited: [],
    note: 'Sell home products in the Marketplace.',
    features: ['immediate', 'scheduled', 'delivery', 'pickup'],
  },
  other_shop: {
    strengths: ['Any products'],
    less_suited: [],
    note: 'Catch-all for shops — fully open.',
    features: ['immediate', 'scheduled', 'delivery', 'pickup'],
  },
};
/**
 * How each type takes orders (ENFORCED at checkout), from the type profiles:
 *  - order_now: can customers order for right now? Caterers, chefs and
 *    meal-prep kitchens work ahead, so they take advance orders only.
 *  - min_lead_minutes / max_days_ahead: the window a scheduled order's slot
 *    must fall in.
 *  - daily_order_limit: most orders served per day (small-capacity types);
 *    null = no limit. The kitchen may change it within `limit_range`.
 *  - min_order_rwf: smallest food subtotal (bulk / premium types). The kitchen
 *    may change it within `min_order_range`.
 *  - max_items_per_order: most dishes (total quantity) in one order, for
 *    types not made for large catering; null = no maximum.
 */
const RULES = {
  home_cook: {
    order_now: true, min_lead_minutes: 45, max_days_ahead: 3,
    daily_order_limit: 20, limit_range: [1, 60],
    min_order_rwf: 0, min_order_range: [0, 20000],
    max_items_per_order: 10,
  },
  restaurant: {
    order_now: true, min_lead_minutes: 45, max_days_ahead: 7,
    daily_order_limit: null, limit_range: null,
    min_order_rwf: 0, min_order_range: [0, 20000],
    max_items_per_order: null,
  },
  cafe: {
    order_now: true, min_lead_minutes: 30, max_days_ahead: 2,
    daily_order_limit: null, limit_range: null,
    min_order_rwf: 0, min_order_range: [0, 10000],
    max_items_per_order: 15,
  },
  bakery: {
    order_now: true, min_lead_minutes: 45, max_days_ahead: 14,
    daily_order_limit: null, limit_range: null,
    min_order_rwf: 0, min_order_range: [0, 20000],
    max_items_per_order: null,
  },
  caterer: {
    order_now: false, min_lead_minutes: 24 * 60, max_days_ahead: 30,
    daily_order_limit: null, limit_range: null,
    min_order_rwf: 20000, min_order_range: [5000, 500000],
    max_items_per_order: null,
  },
  food_truck: {
    order_now: true, min_lead_minutes: 30, max_days_ahead: 1,
    daily_order_limit: null, limit_range: null,
    min_order_rwf: 0, min_order_range: [0, 10000],
    max_items_per_order: 15,
  },
  chef: {
    order_now: false, min_lead_minutes: 4 * 60, max_days_ahead: 14,
    daily_order_limit: 8, limit_range: [1, 30],
    min_order_rwf: 10000, min_order_range: [0, 200000],
    max_items_per_order: null,
  },
  meal_prep: {
    order_now: false, min_lead_minutes: 12 * 60, max_days_ahead: 14,
    daily_order_limit: null, limit_range: null,
    min_order_rwf: 0, min_order_range: [0, 50000],
    max_items_per_order: null,
  },
  juice_drinks: {
    order_now: true, min_lead_minutes: 30, max_days_ahead: 2,
    daily_order_limit: null, limit_range: null,
    min_order_rwf: 0, min_order_range: [0, 10000],
    max_items_per_order: null,
  },
  other: {
    order_now: true, min_lead_minutes: 45, max_days_ahead: 7,
    daily_order_limit: null, limit_range: null,
    min_order_rwf: 0, min_order_range: [0, 50000],
    max_items_per_order: null,
  },
};
// Grocery shops: order now or for later (up to a week), no item maximum.
const GROCERY_RULES = {
  order_now: true, min_lead_minutes: 30, max_days_ahead: 7,
  daily_order_limit: null, limit_range: null,
  min_order_rwf: 0, min_order_range: [0, 50000],
  max_items_per_order: null,
};
['supermarket', 'grocery_shop', 'fresh_produce', 'butchery', 'dairy_shop', 'other_grocery', 'general_shop', 'electronics', 'fashion', 'beauty', 'home_living', 'other_shop'].forEach((code) => { RULES[code] = { ...GROCERY_RULES }; });

VENDOR_TYPES.forEach((type) => Object.assign(type, PROFILES[type.code], { rules: RULES[type.code] }));

const VENDOR_TYPE_CODES = VENDOR_TYPES.map((type) => type.code);
const BY_CODE = new Map(VENDOR_TYPES.map((type) => [type.code, type]));

// Labels used before types became codes, mapped to their code.
const LEGACY_LABELS = {
  'home cook': 'home_cook',
  restaurant: 'restaurant',
  'café': 'cafe',
  cafe: 'cafe',
  bakery: 'bakery',
  caterer: 'caterer',
  'food truck': 'food_truck',
  chef: 'chef',
  'meal-prep business': 'meal_prep',
  'meal prep': 'meal_prep',
  'juice/drinks vendor': 'juice_drinks',
  'juice & drinks': 'juice_drinks',
  'other food business': 'other',
  other: 'other',
  'bar & grill': 'restaurant',
};

/** A code or an old label → its code, or null when unknown. */
function toVendorTypeCode(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  if (BY_CODE.has(raw)) return raw;
  const lower = raw.toLowerCase();
  if (BY_CODE.has(lower)) return lower;
  return LEGACY_LABELS[lower] || null;
}

function vendorTypeLabel(code) {
  return BY_CODE.get(toVendorTypeCode(code))?.label || 'Other';
}

/** Where customers find a type: 'food', 'groceries' or 'marketplace'. */
function listingOf(code) {
  return BY_CODE.get(toVendorTypeCode(code))?.listing || 'food';
}

/** The type codes customers find in one listing ('food', 'groceries', 'marketplace'). */
const listedTypeCodes = (listing) => VENDOR_TYPES.filter((type) => type.listing === listing).map((type) => type.code);

/** What to call a seller of this type: Kitchen, Grocery shop or Shop. */
const sellerKindOf = (code) => ({ food: 'Kitchen', groceries: 'Grocery shop', marketplace: 'Shop' }[listingOf(code)]);

/** The service ('food' | 'grocery') a vendor type belongs to; food when unknown. */
function serviceOf(code) {
  return BY_CODE.get(toVendorTypeCode(code))?.service || 'food';
}

const serviceLabel = (code) => SERVICES.find((service) => service.code === code)?.label || 'Food';

/**
 * A type change never moves a seller between services: a kitchen does not
 * become a grocery shop (its menu, store and orders would not fit).
 */
function assertSameService(fromCode, toCode) {
  if (serviceOf(fromCode) !== serviceOf(toCode)) {
    throw ApiError.badRequest(
      `A ${serviceLabel(serviceOf(fromCode)) === 'Food' ? 'kitchen' : 'grocery shop'} can't change to ${vendorTypeLabel(toCode)}. Register the other business separately.`,
      { vendor_type: `expected one of: ${typeCodesFor(serviceOf(fromCode)).join(', ')}` }
    );
  }
}

/** The type codes of a seller service. */
const typeCodesFor = (service) => VENDOR_TYPES.filter((type) => type.service === service).map((type) => type.code);

/**
 * Optional `?service=` on public lists: 'food' (the default) or 'grocery'.
 * Throws on anything else, so a typo never silently shows the wrong shops.
 */
function parseSellerService(raw, { fallback = 'food' } = {}) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = String(raw).trim().toLowerCase();
  if (!SELLER_SERVICES.includes(value)) {
    throw ApiError.badRequest('service is invalid.', { service: `expected one of: ${SELLER_SERVICES.join(', ')}` });
  }
  return value;
}

/**
 * The ordering rules in force for a vendor: its type's rules, with the
 * kitchen's own daily limit / minimum order (vendor.ordering_settings) when
 * it set them.
 */
function orderingRulesFor(vendor) {
  const code = toVendorTypeCode(vendor?.vendor_type) || 'other';
  const base = RULES[code];
  const own = vendor?.ordering_settings || {};
  // Kept inside the type's range, e.g. after an admin changed the type.
  const clamp = (value, [min, max]) => Math.min(max, Math.max(min, value));
  return {
    vendor_type: code,
    order_now: base.order_now,
    min_lead_minutes: base.min_lead_minutes,
    max_days_ahead: base.max_days_ahead,
    daily_order_limit:
      base.limit_range && Number.isInteger(own.daily_order_limit)
        ? clamp(own.daily_order_limit, base.limit_range)
        : base.daily_order_limit,
    min_order_rwf: Number.isInteger(own.min_order_rwf)
      ? clamp(own.min_order_rwf, base.min_order_range)
      : base.min_order_rwf,
    max_items_per_order: base.max_items_per_order,
    limit_range: base.limit_range,
    min_order_range: base.min_order_range,
  };
}

/**
 * Nationwide kitchens take orders anywhere in Rwanda. Beyond the platform
 * delivery range (admin rule) they bring the food themselves and charge their
 * own travel fee.
 *
 * Taking part is the kitchen's choice (services/vendorConsentService.js): an
 * administrator invites, the kitchen accepts (`opted_in`) or declines, and can
 * withdraw later (`opted_out`). `nationwide.consent.status`:
 * - opted_in: on, the kitchen agreed;
 * - opted_out / not_given: off;
 * - legacy_unconfirmed: on since before consent was asked (an admin switch or
 *   the Caterer type default); kept on, flagged for review until the kitchen
 *   confirms or withdraws;
 * - missing (not yet recorded, see scripts/recordNationwideConsent.js): the
 *   old rule, flagged the same way.
 * Caterers are suggested for it (`by_type`) but no longer switched on by type.
 */
const NATIONWIDE_TYPES = ['caterer'];
const NATIONWIDE_CONSENT_STATUSES = ['opted_in', 'opted_out', 'not_given', 'legacy_unconfirmed'];
const TRAVEL_FEE_DEFAULTS = { base_fee_rwf: 5000, per_km_rwf: 300 };
const TRAVEL_FEE_RANGES = { base_fee_rwf: [0, 500000], per_km_rwf: [0, 5000] };

/** The rule before consent existed: an admin's switch, else on for Caterers. */
function legacyNationwideEnabled(vendor) {
  const own = vendor?.nationwide || {};
  const byType = NATIONWIDE_TYPES.includes(toVendorTypeCode(vendor?.vendor_type));
  return typeof own.admin_setting === 'boolean' ? own.admin_setting : byType;
}

function nationwideFor(vendor) {
  const own = vendor?.nationwide || {};
  const byType = NATIONWIDE_TYPES.includes(toVendorTypeCode(vendor?.vendor_type));
  const recorded = NATIONWIDE_CONSENT_STATUSES.includes(own.consent?.status) ? own.consent.status : null;
  const legacy = legacyNationwideEnabled(vendor);
  const status = recorded || (legacy ? 'legacy_unconfirmed' : 'not_given');
  const enabled = status === 'opted_in' || status === 'legacy_unconfirmed';
  // Where the current state comes from: the kitchen's own answer, or (from before consent) an admin or the type.
  const source = status === 'opted_in' || status === 'opted_out' ? 'vendor' : status === 'legacy_unconfirmed' ? (typeof own.admin_setting === 'boolean' ? 'admin' : 'type') : 'none';
  return {
    enabled,
    source,
    by_type: byType,
    consent: {
      status,
      // On without the kitchen having agreed: needs the kitchen's confirmation.
      needs_review: status === 'legacy_unconfirmed',
      at: own.consent?.at ?? null,
      by: own.consent?.by?.name ? { type: own.consent.by.type, name: own.consent.by.name } : null,
      request_id: own.consent?.request_id ? String(own.consent.request_id) : null,
    },
    travel_base_fee_rwf: own.travel_base_fee_rwf ?? TRAVEL_FEE_DEFAULTS.base_fee_rwf,
    travel_per_km_rwf: own.travel_per_km_rwf ?? TRAVEL_FEE_DEFAULTS.per_km_rwf,
  };
}

/** The kitchen's own travel fee for a trip of `distanceKm` (one way, by road). */
function travelFeeFor(vendor, distanceKm) {
  const { travel_base_fee_rwf: base, travel_per_km_rwf: perKm } = nationwideFor(vendor);
  return Math.max(0, Math.round(base + perKm * (Number(distanceKm) || 0)));
}

/** Required vendor type on sign-up / admin edits: a code (or an old label). */
function parseVendorType(raw) {
  const code = toVendorTypeCode(raw);
  if (!code) {
    throw ApiError.badRequest('vendor_type is invalid.', {
      vendor_type: `expected one of: ${VENDOR_TYPE_CODES.join(', ')}`,
    });
  }
  return code;
}

/**
 * Public list filter, always scoped to one service: `?service=grocery` (the
 * default is food), optionally narrowed by `?vendor_type=home_cook`,
 * `?vendor_type=home_cook,cafe` or `?vendor_type=home_cook&vendor_type=cafe`.
 * Returns the type codes to show. A type of another service is refused.
 */
function parseVendorTypeFilter(query = {}) {
  const raw = query.vendor_type ?? query.vendor_types;
  const values = raw === undefined || raw === null || raw === ''
    ? []
    : (Array.isArray(raw) ? raw : [raw])
      .flatMap((entry) => String(entry).split(','))
      .map((entry) => entry.trim())
      .filter(Boolean);
  // Without ?service, the types asked for decide it (an old client asking for a type).
  const explicit = query.service !== undefined && query.service !== null && query.service !== '';
  // ?service=shop: the Marketplace shops (they run as grocery shops).
  const shopsOnly = explicit && String(query.service).trim().toLowerCase() === 'shop';
  const firstCode = values.length ? toVendorTypeCode(values[0]) : null;
  const service = shopsOnly ? 'grocery' : parseSellerService(query.service, { fallback: !explicit && firstCode ? serviceOf(firstCode) : 'food' });
  if (values.length === 0) {
    if (shopsOnly) return listedTypeCodes('marketplace');
    // Groceries lists grocery shops; a type asked for by name still works below.
    return service === 'grocery' ? listedTypeCodes('groceries') : typeCodesFor(service);
  }
  const codes = values.map((value) => {
    const code = toVendorTypeCode(value);
    if (!code) {
      throw ApiError.badRequest(`vendor_type "${value}" is not a vendor type.`, {
        vendor_type: `expected one or more of: ${VENDOR_TYPE_CODES.join(', ')}`,
      });
    }
    if (serviceOf(code) !== service) {
      throw ApiError.badRequest(`vendor_type "${value}" is not a ${serviceLabel(service).toLowerCase()} business.`, {
        vendor_type: `expected one or more of: ${typeCodesFor(service).join(', ')}`,
      });
    }
    return code;
  });
  return [...new Set(codes)];
}

/**
 * True once an admin has approved the kitchen (it stays true while it is
 * suspended): from then on its type only changes when the vendor asks for it,
 * and the admin can only approve or decline that request. While the
 * application is pending or rejected, the admin may still set the type.
 */
function isTypeLocked(vendor) {
  const status = vendor?.verification_status || 'approved';
  return status === 'approved' || status === 'suspended';
}

/**
 * The food categories every kitchen of a type gets automatically at
 * registration (and when its type changes). Names of Category records:
 * services/vendorCategoryService.js finds them by name (or alias), and
 * scripts/ensureTypeCategories.js creates any that are missing at start-up.
 * Kitchens can still sell any food in any category on their menu.
 */
const DEFAULT_FOOD_CATEGORIES = {
  home_cook: ['Restaurant', 'Prepared Meals'],
  restaurant: ['Restaurant', 'Prepared Meals'],
  cafe: ['Coffee & Tea', 'Snacks'],
  bakery: ['Breads', 'Pastries', 'Cakes', 'Cookies'],
  caterer: ['Catering', 'Prepared Meals'],
  food_truck: ['Street Food', 'Snacks', 'Prepared Meals'],
  chef: ['Signature Meals', 'Prepared Meals'],
  meal_prep: ['Meal Prep', 'Prepared Meals'],
  juice_drinks: ['Juices', 'Smoothies', 'Beverages'],
  other: ['General Food'],
  supermarket: ['Fruits', 'Vegetables', 'Dairy & Eggs', 'Grains & Cereals', 'Cooking Ingredients', 'Household Essentials'],
  grocery_shop: ['Grains & Cereals', 'Rice & Flour', 'Cooking Ingredients', 'Snacks', 'Household Essentials'],
  fresh_produce: ['Fruits', 'Vegetables'],
  butchery: ['Meat & Poultry', 'Fish & Seafood'],
  dairy_shop: ['Dairy & Eggs'],
  other_grocery: ['Other Groceries'],
  general_shop: ['General Goods', 'Household Essentials'],
  electronics: ['Phones & Accessories', 'Electronics'],
  fashion: ['Clothes', 'Shoes & Bags'],
  beauty: ['Beauty & Personal Care'],
  home_living: ['Home & Kitchen', 'Decoration'],
  other_shop: ['Other Products'],
};

// An existing category that already means the same thing is reused instead
// of creating a near-duplicate (KitchenLink already has "Drinks").
const DEFAULT_CATEGORY_ALIASES = {
  Beverages: ['Drinks'],
};

// Descriptions for the categories created at start-up when missing.
const DEFAULT_CATEGORY_DESCRIPTIONS = {
  Restaurant: 'Restaurant dishes and full menus.',
  'Prepared Meals': 'Ready-to-eat cooked meals.',
  'Coffee & Tea': 'Coffee, tea and other hot drinks.',
  Snacks: 'Light bites and snacks.',
  Breads: 'Loaves, rolls, baguettes and other breads.',
  Pastries: 'Croissants, puff pastries, samosas and more.',
  Cakes: 'Birthday, wedding and sponge cakes.',
  Cookies: 'Cookies and biscuits.',
  Catering: 'Food for events, offices and large groups.',
  'Street Food': 'Street-style food made to order.',
  'Signature Meals': "A chef's own signature dishes.",
  'Meal Prep': 'Meals prepared in advance for the week.',
  Juices: 'Fresh fruit and vegetable juices.',
  Smoothies: 'Blended fruit smoothies and shakes.',
  Beverages: 'Soft drinks and other beverages.',
  'General Food': 'Food that fits no other category.',
  Fruits: 'Fresh fruits.',
  Vegetables: 'Fresh vegetables.',
  'Meat & Poultry': 'Beef, goat, chicken and other meat.',
  'Fish & Seafood': 'Fresh and dried fish and seafood.',
  'Dairy & Eggs': 'Milk, yoghurt, cheese and eggs.',
  'Grains & Cereals': 'Beans, maize, sorghum and other grains.',
  'Rice & Flour': 'Rice, flour and pasta.',
  'Cooking Ingredients': 'Oil, sugar, salt, spices and sauces.',
  'Household Essentials': 'Cleaning products, soap and paper.',
  'Other Groceries': 'Groceries that fit no other category.',
  'General Goods': 'Everyday products of all kinds.',
  'Phones & Accessories': 'Phones, chargers, cases and accessories.',
  Electronics: 'Computers, TVs, speakers and other electronics.',
  Clothes: 'Clothes for women, men and children.',
  'Shoes & Bags': 'Shoes, bags and accessories.',
  'Beauty & Personal Care': 'Cosmetics, hair and body care.',
  'Home & Kitchen': 'Kitchenware, furniture and home products.',
  Decoration: 'Home decoration and gifts.',
  'Other Products': 'Products that fit no other category.',
};

/** The default category names for a vendor type (empty for an unknown type). */
const defaultCategoryNamesFor = (code) => DEFAULT_FOOD_CATEGORIES[toVendorTypeCode(code)] || [];

module.exports = {
  SERVICES,
  SERVICE_CODES,
  SELLER_SERVICES,
  serviceOf,
  serviceLabel,
  listingOf,
  listedTypeCodes,
  sellerKindOf,
  typeCodesFor,
  parseSellerService,
  assertSameService,
  DEFAULT_FOOD_CATEGORIES,
  DEFAULT_CATEGORY_ALIASES,
  DEFAULT_CATEGORY_DESCRIPTIONS,
  defaultCategoryNamesFor,
  isTypeLocked,
  VENDOR_TYPES,
  VENDOR_TYPE_CODES,
  toVendorTypeCode,
  vendorTypeLabel,
  orderingRulesFor,
  nationwideFor,
  legacyNationwideEnabled,
  NATIONWIDE_CONSENT_STATUSES,
  travelFeeFor,
  TRAVEL_FEE_RANGES,
  parseVendorType,
  parseVendorTypeFilter,
};
