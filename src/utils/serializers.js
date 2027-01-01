/**
 * Serializers: turn database records into the JSON the API sends, in the
 * shapes API_CONTRACT.md documents. Every response goes through here, so
 * field names, key order and null-versus-missing are part of the contract;
 * test/unit/serializers.snapshot.test.js records the exact output.
 *
 * Sections: shared helpers, catalogue (categories, vendors, dishes, the
 * vendor's own account and menu), vendor orders, delivery and drivers,
 * notifications and withdrawals, admin.
 */
const config = require('../config');
const { isVendorLive } = require('./vendorPresence');
const { isKitchenReady } = require('./deliveryReady');
const deliverySettings = require('../services/deliverySettingsService');
const dispatchSettingsService = require('../services/dispatchSettingsService');
const access = require('../config/adminAccess');
const { vendorTypeLabel, orderingRulesFor, nationwideFor, isTypeLocked, serviceOf, listingOf } = require('../config/vendorTypes');
const { groceryItemFields } = require('./productUnits');
const { usesHandoverCode, isKitchenDelivered, balanceUnpaid } = require('./fulfillment');
const { isPrivateRef } = require('./uploads');
const { contentsOf } = require('./orderContents');

/** Used for "expected ready" when neither the order nor the kitchen gives a preparation time. */
const DEFAULT_PREP_MINUTES = 30;

// What the customer sees while it is being prepared: their products are packed, not cooked.
const PREPARING_LABEL = { products: 'Preparing your products', mixed: 'Preparing your order' };

/* ---------------------------- shared helpers ---------------------------- */

/** A GeoJSON point's [longitude, latitude], or [null, null] without one. */
const lngLatOf = (doc) => doc.location?.coordinates ?? [null, null];

/** The document when a reference was populated, else null (a bare id is not a document). */
const populatedOrNull = (ref) => (ref && typeof ref === 'object' ? ref : null);

const round1 = (value) =>
  typeof value === 'number' ? Math.round(value * 10) / 10 : null;

/** The fields every order line starts with, wherever an order is shown. */
const orderItemBase = (item) => ({
  menu_item_id: item.menu_item_id ? String(item.menu_item_id) : null,
  item_type: item.item_type || 'menu',
  product_id: item.product_id ? String(item.product_id) : null,
  name: item.name,
  price_rwf: item.price_rwf,
  quantity: item.quantity,
  subtotal_rwf: item.subtotal_rwf,
  image_url: item.image_url || null,
});

/** The admin's commission for an order (null = the commission rules apply). */
const serializeCommissionOverride = (override) =>
  override
    ? {
        percent: override.percent,
        reason: override.reason || '',
        set_at: override.set_at,
      }
    : null;

const serializeCommissionHistory = (history) =>
  (history || []).map((entry) => ({
    from_percent: entry.from_percent ?? null,
    to_percent: entry.to_percent ?? null,
    commission_rwf: entry.commission_rwf ?? null,
    vendor_payout_rwf: entry.vendor_payout_rwf ?? null,
    reason: entry.reason || '',
    at: entry.at,
  }));

// The commission can be changed until the kitchen is paid (or the order refunded).
const isCommissionEditable = (order) => ['unpaid', 'held'].includes(order.settlement_status || 'unpaid');

const orderTypeLabel = (order) => config.orders.orderTypeLabels[order.order_type || 'immediate'] || 'Order now';

/**
 * Verification documents: private files have no public URL; they are opened
 * through `download_path` (relative to the API, signed in). Outside links stay links.
 */
const serializeVerificationDocuments = (vendor, downloadBase) =>
  (vendor.verification_documents || []).map((doc, index) => {
    const isPrivate = isPrivateRef(doc.url);
    return {
      label: doc.label || '',
      url: isPrivate ? null : doc.url,
      private: isPrivate,
      download_path: isPrivate ? `${downloadBase}/${index}` : null,
      file_type: /\.pdf$/i.test(doc.url || '') ? 'pdf' : /\.(png|jpe?g|webp|gif)$/i.test(doc.url || '') ? 'image' : 'other',
      uploaded_at: doc.uploaded_at,
    };
  });

/** A vendor's pending request to change their type (null when none). */
function serializeVendorTypeRequest(vendor) {
  const request = vendor.vendor_type_request;
  if (!request?.vendor_type) return null;
  return {
    vendor_type: request.vendor_type,
    vendor_type_label: vendorTypeLabel(request.vendor_type),
    reason: request.reason || '',
    requested_at: request.requested_at || null,
  };
}

/* ------------------------------ catalogue ------------------------------ */

/** A food category. */
function serializeCategory(category) {
  return {
    id: String(category._id),
    name: category.name,
    icon_url: category.icon_url || null,
    vendor_types: category.vendor_types || [],
  };
}

/** Compact vendor card used in feed / nearby / search lists. */
function serializeVendorCard(vendor, { distanceKm } = {}) {
  const [lng, lat] = lngLatOf(vendor);
  return {
    id: String(vendor._id),
    name: vendor.name,
    vendor_type: vendor.vendor_type,
    vendor_type_label: vendorTypeLabel(vendor.vendor_type),
    service: serviceOf(vendor.vendor_type),
    // Where customers find it: food, groceries or marketplace (a shop).
    listing: listingOf(vendor.vendor_type),
    // Caterers, chefs and meal-prep kitchens take advance orders only.
    advance_only: !orderingRulesFor(vendor).order_now,
    // Takes orders anywhere in Rwanda (events), bringing far orders itself.
    nationwide: nationwideFor(vendor).enabled,
    rating: vendor.rating,
    estimated_prep_time: vendor.estimated_prep_time,
    distance_km: typeof distanceKm === 'number' ? round1(distanceKm) : null,
    banner_image_url: vendor.banner_image_url || null,
    avatar_url: vendor.profile_image_url || null,
    delivery_available: Boolean(vendor.delivery_available),
    is_open: isVendorLive(vendor),
    location: {
      latitude: typeof lat === 'number' ? lat : null,
      longitude: typeof lng === 'number' ? lng : null,
    },
  };
}

/** A vendor card on the nearby map/list, with its neighbourhood. */
function serializeNearbyVendor(vendor, { distanceKm } = {}) {
  return {
    ...serializeVendorCard(vendor, { distanceKm }),
    neighborhood: vendor.neighborhood || null,
  };
}

/** The badges the system gives a dish (services/popularityService.js); vendors can't set them. */
const popularityFlags = (dish) => ({
  is_popular: Boolean(dish.is_popular),
  is_best_seller: Boolean(dish.is_best_seller),
  is_kitchen_best_seller: Boolean(dish.is_kitchen_best_seller),
});

/** A dish in "Popular dishes" on the home feed. `isNew`: the reserved New slot. */
function serializePopularDish(dish, { isNew = false } = {}) {
  return {
    id: String(dish._id),
    name: dish.name,
    description: dish.description || '',
    price_rwf: dish.price_rwf,
    image_url: dish.image_url || null,
    is_available: Boolean(dish.is_available),
    // The dish's own preparation time, else the kitchen's usual one.
    estimated_prep_time: dish.preparation_time_minutes > 0 ? dish.preparation_time_minutes : dish.vendor?.estimated_prep_time ?? null,
    vendor_name: dish.vendor?.name ?? null,
    vendor_id: String(dish.vendor_id),
    ...popularityFlags(dish),
    is_new: Boolean(isNew),
  };
}

/**
 * A dish in the customer "All Dishes" list, with its kitchen's open state and,
 * when the kitchen is closed, its next opening time (from its weekly hours).
 */
function serializeDishListing(dish, { nextOpening = null } = {}) {
  const vendor = dish.vendor || {};
  const isOpen = isVendorLive(vendor);
  return {
    id: String(dish._id),
    name: dish.name,
    description: dish.description || '',
    price_rwf: dish.price_rwf,
    image_url: dish.image_url || null,
    is_available: Boolean(dish.is_available),
    is_preorder: Boolean(dish.is_preorder),
    preorder_cutoff: dish.preorder_cutoff || '',
    has_options: Boolean(dish.has_options),
    category_id: dish.category_id ? String(dish.category_id) : null,
    category_name: dish.category?.name ?? null,
    estimated_prep_time: dish.prep_minutes ?? dish.preparation_time_minutes ?? null,
    rating: vendor.rating ?? 0,
    vendor_id: String(dish.vendor_id),
    vendor: {
      id: String(vendor._id ?? dish.vendor_id),
      name: vendor.name ?? null,
      vendor_type: vendor.vendor_type ?? null,
      vendor_type_label: vendor.vendor_type ? vendorTypeLabel(vendor.vendor_type) : null,
      service: vendor.vendor_type ? serviceOf(vendor.vendor_type) : null,
      is_open: isOpen,
      opens_at: isOpen ? null : nextOpening,
    },
  };
}

/** A dish in search results. */
function serializeSearchDish(dish, { distanceKm } = {}) {
  return {
    id: String(dish._id),
    name: dish.name,
    description: dish.description || '',
    price_rwf: dish.price_rwf,
    image_url: dish.image_url || null,
    vendor_id: String(dish.vendor_id),
    vendor_name: dish.vendor?.name ?? null,
    vendor_type: dish.vendor?.vendor_type ?? null,
    vendor_type_label: dish.vendor?.vendor_type ? vendorTypeLabel(dish.vendor.vendor_type) : null,
    category_name: dish.category?.name ?? null,
    distance_km: typeof distanceKm === 'number' ? round1(distanceKm) : null,
    relevance_score: 0,
  };
}

/** A dish on a kitchen's public menu, with its options. */
function serializeMenuItem(item, options = []) {
  return {
    id: String(item._id),
    name: item.name,
    description: item.description || '',
    price_rwf: item.price_rwf,
    is_available: Boolean(item.is_available),
    is_preorder: Boolean(item.is_preorder),
    preorder_cutoff: item.preorder_cutoff || '',
    image_url: item.image_url || null,
    // This dish's own preparation time (null: not set by the kitchen).
    estimated_prep_time: item.preparation_time_minutes > 0 ? item.preparation_time_minutes : null,
    department_id: item.department_id ? String(item.department_id._id || item.department_id) : null,
    options: options.map(serializeMenuItemOption),
    ...popularityFlags(item),
  };
}

/** A vendor's "Tomorrow's Special" announcement. */
function serializeVendorSpecial(special) {
  if (!special || (!special.text && !special.delivery_at)) return null;
  const cutoffAt = special.cutoff_at ?? null;
  const isActive = Boolean(special.is_active);
  return {
    text: special.text || '',
    cutoff_at: cutoffAt,
    delivery_at: special.delivery_at ?? null,
    is_active: isActive,
    is_orderable: Boolean(
      isActive && cutoffAt && new Date(cutoffAt).getTime() > Date.now()
    ),
    updated_at: special.updated_at ?? null,
  };
}

/** Vendor card tailored for the "Tomorrow's Specials" feed. */
function serializeVendorSpecialCard(vendor) {
  return {
    ...serializeVendorCard(vendor, { distanceKm: vendor.distance_km }),
    neighborhood: vendor.neighborhood || null,
    special: serializeVendorSpecial(vendor.special),
  };
}

/** A kitchen's public page; `menu` is passed through as built by the caller. */
function serializeVendorStorefront(vendor, { menu, distanceKm } = {}) {
  const [lng, lat] = lngLatOf(vendor);
  return {
    id: String(vendor._id),
    name: vendor.name,
    vendor_type: vendor.vendor_type,
    vendor_type_label: vendorTypeLabel(vendor.vendor_type),
    service: serviceOf(vendor.vendor_type),
    // Where customers find it: food, groceries or marketplace (a shop).
    listing: listingOf(vendor.vendor_type),
    rating: vendor.rating,
    estimated_prep_time: vendor.estimated_prep_time,
    delivery_available: Boolean(vendor.delivery_available),
    is_open: isVendorLive(vendor),
    location: {
      neighborhood: vendor.neighborhood || null,
      address: vendor.address || null,
      latitude: lat,
      longitude: lng,
    },
    banner_image_url: vendor.banner_image_url || null,
    avatar_url: vendor.profile_image_url || null,
    distance_km: typeof distanceKm === 'number' ? round1(distanceKm) : null,
    special: serializeVendorSpecial(vendor.special),
    menu,
  };
}

/** Authenticated vendor profile (never exposes the password hash). */
function serializeVendorAccount(vendor) {
  const [lng, lat] = lngLatOf(vendor);
  return {
    id: String(vendor._id),
    name: vendor.name,
    vendor_type: vendor.vendor_type,
    vendor_type_label: vendorTypeLabel(vendor.vendor_type),
    service: serviceOf(vendor.vendor_type),
    // Where customers find it: food, groceries or marketplace (a shop).
    listing: listingOf(vendor.vendor_type),
    vendor_type_request: serializeVendorTypeRequest(vendor),
    ordering: orderingRulesFor(vendor),
    nationwide: nationwideFor(vendor),
    owner_name: vendor.owner_name || null,
    description: vendor.description || '',
    email: vendor.email || null,
    phone: vendor.phone || null,
    rating: vendor.rating,
    estimated_prep_time: vendor.estimated_prep_time,
    is_active: Boolean(vendor.is_active),
    is_open: vendor.is_open === undefined ? true : Boolean(vendor.is_open),
    // Open AND location shared recently, i.e. what customers actually see.
    is_live: isVendorLive(vendor),
    delivery_available: Boolean(vendor.delivery_available),
    banner_image_url: vendor.banner_image_url || null,
    profile_image_url: vendor.profile_image_url || null,
    food_category_ids: (vendor.food_category_ids || []).map(String),
    food_categories: vendor.food_categories || [],
    operating_hours: (vendor.operating_hours || []).map((entry) => ({
      day: entry.day,
      open_time: entry.open_time || '',
      close_time: entry.close_time || '',
      is_closed: Boolean(entry.is_closed),
    })),
    special: serializeVendorSpecial(vendor.special),
    payment_information: vendor.payment_information || {},
    verification_status: vendor.verification_status || 'pending',
    verification_documents: serializeVerificationDocuments(vendor, '/vendor/documents'),
    available_balance_rwf: vendor.available_balance ?? 0,
    total_sales_rwf: vendor.total_sales ?? 0,
    commission_percent: config.vendor.commissionPercent,
    location: {
      neighborhood: vendor.neighborhood || null,
      address: vendor.address || null,
      latitude: lat,
      longitude: lng,
      updated_at: vendor.location_updated_at ?? null,
      accuracy_m: vendor.location_accuracy_m ?? null,
    },
    created_at: vendor.created_at,
    updated_at: vendor.updated_at,
  };
}

/** One choice in a dish's option group. */
function serializeMenuItemOption(option) {
  return {
    id: String(option._id),
    group_name: option.group_name || 'Options',
    name: option.name,
    additional_price_rwf: option.additional_price_rwf || 0,
    is_available: Boolean(option.is_available),
    sort_order: option.sort_order ?? 0,
  };
}

/** A dish as the kitchen edits it (adds notes, recipe, counts and the system's popularity score). */
function serializeVendorMenuItem(item, options = []) {
  const category = item.category_id;
  const categoryPopulated =
    category && typeof category === 'object' && category.name !== undefined;
  return {
    id: String(item._id),
    name: item.name,
    description: item.description || '',
    price_rwf: item.price_rwf,
    preparation_time_minutes: item.preparation_time_minutes ?? 0,
    is_available: Boolean(item.is_available),
    is_preorder: Boolean(item.is_preorder),
    preorder_cutoff: item.preorder_cutoff || '',
    // Set by the system from customer activity (read-only for the kitchen).
    ...popularityFlags(item),
    popularity_score: item.popularity_score ?? 0,
    image_url: item.image_url || null,
    category: categoryPopulated
      ? { id: String(category._id), name: category.name }
      : category
        ? { id: String(category), name: null }
        : null,
    options: options.map(serializeMenuItemOption),
    department_id: item.department_id ? String(item.department_id._id || item.department_id) : null,
    preparation_notes: item.preparation_notes || '',
    recipe: (item.recipe || []).map((r) => ({ inventory_item_id: String(r.inventory_item_id), quantity: r.quantity })),
    orders_count: item.orders_count ?? 0,
    created_at: item.created_at,
    updated_at: item.updated_at,
  };
}

/* ----------------------------- vendor orders ----------------------------- */

const toVendorStatus = (status) =>
  config.vendor.internalToVendorStatus[status] || status;

const vendorStatusLabel = (status) =>
  config.vendor.orderStatusLabels[status] || status;

/**
 * What the kitchen can do with an order right now, by the same rules the
 * server enforces in vendorOrderService.updateStatus: unpaid orders can only
 * be cancelled; once a worker has collected it, it can't be cancelled; a
 * scheduled order can be marked ready only near its slot (`ready_available_at`).
 */
function vendorOrderActions(order, status) {
  let allowed = config.vendor.orderTransitions[status] || [];
  // Unpaid orders can only be cancelled, except dine-in bills the kitchen
  // settles later (its payment rule lets preparation start before payment).
  const laterBill = order.payment_method === 'in_person' && order.payment_gate !== 'preparation';
  if (order.payment_status !== 'paid' && !laterBill) allowed = allowed.filter((next) => next === 'cancelled');
  // Big events: no handover until the balance is paid.
  if (balanceUnpaid(order)) allowed = allowed.filter((next) => next !== 'ready');
  if (['picked_up', 'out_for_delivery', 'delivered'].includes(order.status)) {
    allowed = allowed.filter((next) => next !== 'cancelled');
  }
  let readyAvailableAt = null;
  if (allowed.includes('ready') && order.order_type && order.order_type !== 'immediate' && order.scheduled_for && !isKitchenDelivered(order)) {
    const from = new Date(new Date(order.scheduled_for).getTime() - config.orders.schedule.readyWindowMinutes * 60 * 1000);
    if (from > new Date()) {
      readyAvailableAt = from;
      allowed = allowed.filter((next) => next !== 'ready');
    }
  }
  return { allowed, readyAvailableAt };
}

/** A big-event order's booking (guests, plate, service), or null for other orders. */
function serializeOrderEvent(order) {
  const event = order.event;
  if (!event?.guests) return null;
  return {
    package_name: event.package_name || '',
    guests: event.guests,
    price_per_plate_rwf: event.price_per_plate_rwf,
    menu: event.menu || [],
    portion: event.portion || '',
    service_style_label: event.service_style_label || '',
    service_details: event.service_details || '',
    delivery_details: event.delivery_details || '',
  };
}

/**
 * An order as the kitchen sees it: vendor statuses (new/accepted/...), the
 * actions allowed right now, tickets, table and money.
 * @param {object} order
 * @param {{customer?: object}} [options] the customer, when the caller loaded them
 */
function serializeVendorOrder(order, { customer } = {}) {
  const status = toVendorStatus(order.status);
  const actions = vendorOrderActions(order, status);

  // Pickup orders, and orders the kitchen delivers itself, end with the customer's code.
  const isPickup = usesHandoverCode(order);
  const pickupAttemptsLeft = Math.max(
    0,
    dispatchSettingsService.current().pickup_code_max_attempts - (order.pickup_code_attempts || 0)
  );

  return {
    id: String(order._id),
    order_number: order.order_number,
    status,
    status_label: vendorStatusLabel(status),
    // Only what the server will accept right now (see vendorOrderActions).
    allowed_next_statuses: actions.allowed,
    ready_available_at: actions.readyAvailableAt,
    fulfillment: order.fulfillment || 'delivery',
    fulfillment_label: config.orders.fulfillmentLabels[order.fulfillment || 'delivery'],
    event: serializeOrderEvent(order),
    // Big events paid in two parts: the deposit and whether the balance is in.
    deposit:
      order.deposit?.balance_rwf != null
        ? {
            deposit_rwf: order.deposit.deposit_rwf,
            balance_rwf: order.deposit.balance_rwf,
            balance_due_at: order.deposit.balance_due_at,
            balance_paid_at: order.deposit.balance_paid_at ?? null,
            balance_unpaid: balanceUnpaid(order),
          }
        : null,
    // Too far for platform workers: the kitchen brings it and keeps the travel fee.
    kitchen_delivers: isKitchenDelivered(order),
    // Only for orders the customer collects (or the kitchen brings): the
    // vendor completes them with the customer's code.
    can_confirm_pickup: isPickup && order.status === 'ready' && pickupAttemptsLeft > 0 && !balanceUnpaid(order),
    pickup_attempts_left: isPickup ? pickupAttemptsLeft : null,
    collected_at: order.collected_at ?? null,
    created_at: order.created_at,
    updated_at: order.updated_at,
    completed_at: order.completed_at ?? null,
    cancelled_at: order.cancelled_at ?? null,
    cancel_reason: order.cancel_reason || null,
    customer: customer
      ? {
          id: String(customer._id),
          name: customer.name,
          phone_number: customer.phone_number,
        }
      : null,
    items: (order.items || []).map((item) => ({
      ...orderItemBase(item),
      id: item._id ? String(item._id) : null,
      ...(item.item_type === 'product' ? groceryItemFields(item) : {}),
      department_id: item.department_id ? String(item.department_id) : null,
      department_name: item.department_name || null,
      ticket_id: item.ticket_id ? String(item.ticket_id) : null,
      note: item.note || '',
      service_status: item.service_status || 'pending',
      options: (item.options || []).map((option) => ({
        option_id: option.option_id ? String(option.option_id) : null,
        group_name: option.group_name || 'Options',
        name: option.name,
        additional_price_rwf: option.additional_price_rwf || 0,
      })),
    })),
    // One ticket per department preparing part of the order.
    tickets: (order.tickets || []).map((ticket) => ({
      id: String(ticket._id),
      code: ticket.code,
      department_id: ticket.department_id ? String(ticket.department_id) : null,
      department_name: ticket.department_name,
      status: ticket.status,
      ready_at: ticket.ready_at ?? null,
    })),
    table: order.table?.table_id ? { id: String(order.table.table_id), label: order.table.label } : null,
    guest_name: order.guest?.name || null,
    source: order.source || 'marketplace',
    priority: order.priority || 'normal',
    assigned_staff: order.assigned_staff?.name ? { id: order.assigned_staff.id, name: order.assigned_staff.name } : null,
    collector: order.collector?.name ? { id: order.collector.id, name: order.collector.name } : null,
    kitchen_courier: order.kitchen_courier ? { staff_id: String(order.kitchen_courier.staff_id), name: order.kitchen_courier.name, status: order.kitchen_courier.status } : null,
    invoice_id: order.invoice_id ? String(order.invoice_id) : null,
    subtotal_rwf: order.subtotal_rwf,
    delivery_fee_rwf: order.delivery_fee_rwf,
    delivery_distance_km: order.delivery_distance_km ?? null,
    total_amount_rwf: order.total_rwf,
    commission_percent: order.commission_percent ?? 0,
    commission_rwf: order.commission_rwf ?? 0,
    vendor_payout_rwf: order.vendor_payout_rwf ?? 0,
    rider_payout_rwf: order.rider_payout_rwf ?? 0,
    settlement_status: order.settlement_status || 'unpaid',
    commission_override: serializeCommissionOverride(order.commission_override),
    commission_history: serializeCommissionHistory(order.commission_history),
    commission_editable: isCommissionEditable(order),
    payment_method: order.payment_method,
    payment_status: order.payment_status,
    order_type: order.order_type || 'immediate',
    service: order.service || 'food',
    order_type_label: orderTypeLabel(order),
    scheduled_for: order.scheduled_for ?? null,
    special_text: order.special_text || '',
    delivery_location: { ...order.delivery_location },
    eta_minutes: order.eta_minutes ?? null,
    prep_minutes: order.prep_minutes ?? null,
    estimated_delivery_at: order.estimated_delivery_at ?? null,
    status_history: (order.status_history || []).map((entry) => ({
      status: toVendorStatus(entry.status),
      label: vendorStatusLabel(toVendorStatus(entry.status)),
      at: entry.at,
      note: entry.note || '',
    })),
  };
}

/** The kitchen dashboard's counters and money totals (net of commission). */
function serializeVendorDashboard({
  todayOrders,
  pendingOrders,
  completedOrders,
  todaySalesRwf,
  totalSalesRwf,
  availableBalanceRwf,
  newOrders = 0,
  preparingOrders = 0,
  readyOrders = 0,
  completedOrdersTotal = 0,
  cancelledOrders = 0,
  activeSalesRwf = 0,
  commissionPercent = 0,
  withdrawnRwf = 0,
}) {
  const commissionRate = commissionPercent / 100;
  const netEarnedRwf = Math.round(totalSalesRwf * (1 - commissionRate));
  const pendingBalanceRwf = Math.round(activeSalesRwf * (1 - commissionRate));

  return {
    today_orders: todayOrders,
    pending_orders: pendingOrders,
    completed_orders: completedOrders,
    today_sales_rwf: todaySalesRwf,
    total_sales_rwf: totalSalesRwf,
    available_balance_rwf: availableBalanceRwf,
    new_orders: newOrders,
    preparing_orders: preparingOrders,
    ready_orders: readyOrders,
    completed_orders_total: completedOrdersTotal,
    cancelled_orders: cancelledOrders,
    pending_balance_rwf: pendingBalanceRwf,
    commission_percent: commissionPercent,
    net_earned_rwf: netEarnedRwf,
    withdrawn_rwf: withdrawnRwf,
  };
}

/* --------------------------- delivery / drivers --------------------------- */

const deliveryStatusLabel = (status) =>
  config.delivery.statusLabels[status] || status;

/** Authenticated driver profile (never exposes the password hash). */
function serializeDriverAccount(driver) {
  const [lng, lat] = lngLatOf(driver);
  return {
    id: String(driver._id),
    name: driver.name,
    phone: driver.phone || null,
    email: driver.email || null,
    vehicle_type: driver.vehicle_type || 'motorcycle',
    plate_number: driver.plate_number || '',
    license_number: driver.license_number || '',
    rating: driver.rating ?? 5,
    rating_count: driver.rating_count ?? 0,
    is_online: Boolean(driver.is_online),
    is_available: Boolean(driver.is_available),
    status: driver.status || 'offline',
    active_deliveries_count: driver.active_deliveries_count ?? 0,
    max_active_deliveries: dispatchSettingsService.current().max_active_deliveries,
    completed_deliveries: driver.completed_deliveries ?? 0,
    total_earnings_rwf: driver.total_earnings_rwf ?? 0,
    available_balance_rwf: driver.available_balance_rwf ?? 0,
    profile_image_url: driver.profile_image_url || null,
    verification_status: driver.verification_status || 'approved',
    current_location: {
      latitude: lat,
      longitude: lng,
      updated_at: driver.location_updated_at ?? null,
    },
    created_at: driver.created_at,
    updated_at: driver.updated_at,
  };
}

/** When a kitchen still cooking should be done: order time + its preparation time (null once ready). */
function expectedReadyAt(delivery, order, vendor) {
  if (isKitchenReady(delivery) || !order?.created_at) return null;
  const prepMinutes = Number(order.prep_minutes) || Number(vendor?.estimated_prep_time) || DEFAULT_PREP_MINUTES;
  return new Date(new Date(order.created_at).getTime() + prepMinutes * 60000);
}

/**
 * A delivery job as drivers (and the delivery screens) see it.
 * @param {object} delivery
 * @param {object} [options]
 * @param {object} [options.order] the order, for its items, progress and preparation time
 * @param {object} [options.vendor] the kitchen, when not populated on the delivery
 * @param {object} [options.customer] the customer, when not populated on the delivery
 * @param {number} [options.distanceFromDriverKm]
 * @param {boolean} [options.revealCustomer=true] false hides the customer's phone and the order progress
 */
function serializeDelivery(delivery, options = {}) {
  const {
    order,
    distanceFromDriverKm,
    revealCustomer = true,
  } = options;

  const vendor = options.vendor || populatedOrNull(delivery.vendor_id);
  const customer = options.customer || populatedOrNull(delivery.customer_id);

  // Only a vendor record with a name counts; otherwise the pickup address stands in.
  const knownVendor = vendor && vendor.name ? vendor : null;
  const vendorCoordinates = knownVendor?.location?.coordinates;
  const [vLng, vLat] = Array.isArray(vendorCoordinates) ? vendorCoordinates : [null, null];
  const pickupRules = deliverySettings.current();

  return {
    id: String(delivery._id),
    order_id: String(delivery.order_id),
    order_number: delivery.order_number,
    status: delivery.status,
    status_label: deliveryStatusLabel(delivery.status),
    allowed_next_statuses: config.delivery.transitions[delivery.status] || [],
    driver_id: delivery.driver_id ? String(delivery.driver_id._id || delivery.driver_id) : null,
    vendor: knownVendor
      ? {
          id: String(knownVendor._id),
          name: knownVendor.name,
          phone: knownVendor.phone || null,
          avatar_url: knownVendor.profile_image_url || null,
          address: knownVendor.address || delivery.pickup_location?.address || null,
          neighborhood: knownVendor.neighborhood || delivery.pickup_location?.neighborhood || null,
          latitude: vLat ?? delivery.pickup_location?.latitude ?? null,
          longitude: vLng ?? delivery.pickup_location?.longitude ?? null,
        }
      : {
          id: String(delivery.vendor_id),
          name: null,
          phone: null,
          address: delivery.pickup_location?.address || null,
          neighborhood: delivery.pickup_location?.neighborhood || null,
          latitude: delivery.pickup_location?.latitude ?? null,
          longitude: delivery.pickup_location?.longitude ?? null,
        },
    customer: {
      id: customer ? String(customer._id) : String(delivery.customer_id),
      name: customer?.name || null,
      phone_number: revealCustomer ? customer?.phone_number || null : null,
    },
    pickup_location: { ...delivery.pickup_location },
    delivery_location: { ...delivery.delivery_location },
    route_distance_km: round1(delivery.route_distance_km),
    distance_from_driver_km:
      typeof distanceFromDriverKm === 'number' ? round1(distanceFromDriverKm) : null,
    delivery_fee_rwf: delivery.delivery_fee_rwf,
    promised_earnings_rwf: delivery.promised_earnings_rwf,
    payment_method: delivery.payment_method || null,
    // Every delivery is confirmed with the customer's code; the worker never
    // sees it, only whether the customer could be sent one.
    otp_required: true,
    otp_code_sent: Boolean(delivery.otp_code_hash || delivery.otp_code) && delivery.otp_channel !== 'none',
    otp_customer_has_no_channel: delivery.otp_channel === 'none',
    // Private proof photos have no public link (admins open them by id).
    proof_photo_url: isPrivateRef(delivery.proof_photo_url) ? null : delivery.proof_photo_url || null,
    has_proof_photo: Boolean(delivery.proof_photo_url),
    dispatched_at: delivery.dispatch?.last_broadcast_at ?? null,
    offer_expires_at: delivery.dispatch?.offer_expires_at ?? null,
    // Offered at placement: the kitchen may still be cooking.
    kitchen_ready: isKitchenReady(delivery),
    ready_at: delivery.ready_at ?? null,
    expected_ready_at: expectedReadyAt(delivery, order, knownVendor),
    // This worker's own pickup clock (fixed when it started)...
    pickup_started_at: delivery.pickup_started_at ?? null,
    pickup_warn_at: delivery.pickup_warn_at ?? null,
    pickup_due_at: delivery.pickup_due_at ?? null,
    pickup_reassign_at: delivery.pickup_reassign_at ?? null,
    // ...and the admin's current rules, shown before accepting.
    pickup_rules: {
      warning_minutes: pickupRules.warning_minutes,
      charge_after_minutes: pickupRules.charge_after_minutes,
      reassign_after_minutes: pickupRules.reassign_after_minutes,
    },
    pickup_grace_minutes: delivery.pickup_started_at && delivery.pickup_due_at
      ? Math.round((new Date(delivery.pickup_due_at) - new Date(delivery.pickup_started_at)) / 60000)
      : pickupRules.charge_after_minutes,
    late_pickup: delivery.late_pickup?.flagged_at
      ? {
          flagged_at: delivery.late_pickup.flagged_at,
          minutes_late: delivery.late_pickup.minutes_late ?? null,
          charge_status: delivery.late_pickup.charge_status || 'pending',
          charge_rwf: delivery.late_pickup.charge_rwf ?? null,
          penalty_percent: delivery.late_pickup.penalty_percent ?? null,
          note: delivery.late_pickup.note || '',
        }
      : null,
    // What the worker was paid for this delivery and what was kept as a
    // late-pickup penalty (taken out of this order's delivery fee only).
    paid_earnings_rwf: delivery.paid_earnings_rwf ?? null,
    earnings_penalty_rwf: delivery.earnings_penalty_rwf ?? 0,
    // The assigned driver follows the order the way the customer does.
    order_progress:
      revealCustomer && order
        ? {
            status: order.status,
            label: config.orders.statusLabels[order.status] || order.status,
            history: (order.status_history || []).map((entry) => ({
              status: entry.status,
              label: config.orders.statusLabels[entry.status] || entry.status,
              at: entry.at,
              note: entry.note || '',
            })),
          }
        : null,
    assigned_at: delivery.assigned_at ?? null,
    picked_up_at: delivery.picked_up_at ?? null,
    out_for_delivery_at: delivery.out_for_delivery_at ?? null,
    delivered_at: delivery.delivered_at ?? null,
    completed_at: delivery.completed_at ?? null,
    cancelled_at: delivery.cancelled_at ?? null,
    cancel_reason: delivery.cancel_reason || null,
    created_at: delivery.created_at,
    updated_at: delivery.updated_at,
    items: (order?.items || []).map((item) => ({
      ...orderItemBase(item),
      options: (item.options || []).map((option) => ({
        group_name: option.group_name || 'Options',
        name: option.name,
        additional_price_rwf: option.additional_price_rwf || 0,
      })),
    })),
    status_history: (delivery.status_history || []).map((entry) => ({
      status: entry.status,
      label: deliveryStatusLabel(entry.status),
      at: entry.at,
      note: entry.note || '',
      by: entry.by || 'system',
    })),
  };
}

/* ----------------------- notifications and withdrawals ----------------------- */

/** An in-app notification (legacy delivery codes are hidden). */
function serializeNotification(notification) {
  // Delivery codes are never shown in the app any more: older notifications
  // that still hold one are shown without it.
  const legacyCode = notification.type === 'delivery_code' && notification.data?.otp_code;
  const { otp_code: _hidden, ...data } = notification.data || {};
  return {
    id: String(notification._id),
    type: notification.type || 'general',
    title: notification.title,
    body: legacyCode
      ? 'Your delivery confirmation code was sent to you. Open the order to have it sent again to your verified email.'
      : notification.body,
    order_id: notification.order_id ? String(notification.order_id) : null,
    data: notification.type === 'delivery_code' ? data : notification.data || {},
    sms_status: notification.sms_status || 'pending',
    read: Boolean(notification.read_at),
    read_at: notification.read_at ?? null,
    created_at: notification.created_at,
  };
}

/** A payout request as the vendor or driver who made it sees it. */
function serializeWithdrawal(withdrawal) {
  return {
    id: String(withdrawal._id),
    amount_rwf: withdrawal.amount_rwf,
    method: withdrawal.method,
    method_label: withdrawal.method_label || withdrawal.method,
    account_number: withdrawal.account_number || null,
    account_name: withdrawal.account_name || null,
    bank_name: withdrawal.bank_name || null,
    status: withdrawal.status,
    reference: withdrawal.reference || null,
    failure_reason: withdrawal.failure_reason || null,
    processed_at: withdrawal.processed_at ?? null,
    created_at: withdrawal.created_at,
  };
}

/* -------------------------------- admin -------------------------------- */

/**
 * An admin account with its role and permissions.
 * @param {object} admin
 * @param {{usesDefaultPassword?: boolean}} [options] adds `uses_default_password` only when given
 */
function serializeAdmin(admin, { usesDefaultPassword } = {}) {
  return {
    id: String(admin._id),
    name: admin.name,
    email: admin.email,
    role: access.roleKey(admin.role),
    role_label: access.roleLabel(admin.role),
    is_owner: admin.role === access.OWNER_ROLE,
    // What this admin may do (decided by their role).
    permissions: access.permissionsFor(admin),
    is_active: admin.is_active !== false,
    phone: admin.phone || null,
    two_factor_enabled: Boolean(admin.two_factor_enabled && admin.phone),
    ...(usesDefaultPassword !== undefined ? { uses_default_password: usesDefaultPassword } : {}),
    last_login_at: admin.last_login_at ?? null,
    created_at: admin.created_at,
  };
}

/** A vendor for the admin screens: review state, documents, balances. */
function serializeAdminVendor(vendor) {
  const [lng, lat] = lngLatOf(vendor);
  return {
    id: String(vendor._id),
    name: vendor.name,
    owner_name: vendor.owner_name || '',
    vendor_type: vendor.vendor_type,
    vendor_type_label: vendorTypeLabel(vendor.vendor_type),
    service: serviceOf(vendor.vendor_type),
    // Where customers find it: food, groceries or marketplace (a shop).
    listing: listingOf(vendor.vendor_type),
    vendor_type_request: serializeVendorTypeRequest(vendor),
    // Approved kitchens: the type only changes through the vendor's request.
    vendor_type_locked: isTypeLocked(vendor),
    ordering: orderingRulesFor(vendor),
    nationwide: nationwideFor(vendor),
    phone: vendor.phone || null,
    email: vendor.email || null,
    neighborhood: vendor.neighborhood || null,
    address: vendor.address || null,
    status: vendor.verification_status || 'approved',
    is_active: vendor.is_active !== false,
    is_open: vendor.is_open !== false,
    is_featured: Boolean(vendor.is_featured),
    rating: vendor.rating ?? 0,
    delivery_available: Boolean(vendor.delivery_available),
    total_sales_rwf: vendor.total_sales ?? 0,
    available_balance_rwf: vendor.available_balance ?? 0,
    rejection_reason: vendor.rejection_reason || '',
    suspension_reason: vendor.suspension_reason || '',
    documents_reviewed_at: vendor.documents_reviewed_at ?? null,
    verification_documents: serializeVerificationDocuments(vendor, `/admin/vendors/${vendor._id}/documents`),
    profile_image_url: vendor.profile_image_url || null,
    banner_image_url: vendor.banner_image_url || null,
    // The kitchen's registered position (entered by the vendor, not GPS).
    location: {
      latitude: typeof lat === 'number' ? lat : null,
      longitude: typeof lng === 'number' ? lng : null,
      updated_at: vendor.location_updated_at ?? null,
    },
    created_at: vendor.created_at,
    updated_at: vendor.updated_at,
  };
}

/** A customer account for the admin screens. */
function serializeAdminCustomer(customer) {
  return {
    id: String(customer._id),
    name: customer.name,
    phone_number: customer.phone_number,
    profile_image_url: customer.profile_image_url || null,
    is_verified: Boolean(customer.is_verified),
    is_active: customer.is_active !== false,
    last_login_at: customer.last_login_at ?? null,
    created_at: customer.created_at,
  };
}

/** Whether a driver's last reported position is recent enough for dispatch to use it. */
const isFreshForDispatch = (updatedAt) =>
  Boolean(updatedAt) &&
  Date.now() - new Date(updatedAt).getTime() <= dispatchSettingsService.current().location_max_age_minutes * 60000;

/** A driver for the admin screens, with account state and live position. */
function serializeAdminDriver(driver) {
  const [lng, lat] = lngLatOf(driver);
  return {
    id: String(driver._id),
    name: driver.name,
    phone: driver.phone || null,
    email: driver.email || null,
    vehicle_type: driver.vehicle_type || 'motorcycle',
    plate_number: driver.plate_number || '',
    license_number: driver.license_number || '',
    status: driver.status || 'offline',
    verification_status: driver.verification_status || 'approved',
    is_online: Boolean(driver.is_online),
    is_available: Boolean(driver.is_available),
    is_active: driver.is_active !== false,
    rating: driver.rating ?? 5,
    rating_count: driver.rating_count ?? 0,
    completed_deliveries: driver.completed_deliveries ?? 0,
    active_deliveries_count: driver.active_deliveries_count ?? 0,
    total_earnings_rwf: driver.total_earnings_rwf ?? 0,
    available_balance_rwf: driver.available_balance_rwf ?? 0,
    rejection_reason: driver.rejection_reason || '',
    suspension_reason: driver.suspension_reason || '',
    profile_image_url: driver.profile_image_url || null,
    location: {
      latitude: typeof lat === 'number' ? lat : null,
      longitude: typeof lng === 'number' ? lng : null,
      // When the phone last reported it; dispatch ignores positions older
      // than the admin's location age rule.
      updated_at: driver.location_updated_at ?? null,
      heading: driver.location_heading ?? null,
      speed_mps: driver.location_speed_mps ?? null,
      accuracy_m: driver.location_accuracy_m ?? null,
      counts_for_dispatch: isFreshForDispatch(driver.location_updated_at),
    },
    created_at: driver.created_at,
    updated_at: driver.updated_at,
  };
}

/** An order's delivery price record for admins (null when the order has none). */
function serializeDeliveryPricing(pricing) {
  if (!pricing) return null;
  return {
    mode: pricing.mode,
    distance_m: pricing.distance_m,
    distance_km: pricing.distance_km ?? null,
    distance_source: pricing.distance_source,
    duration_minutes: pricing.duration_minutes ?? null,
    base_fee_rwf: pricing.base_fee_rwf ?? null,
    per_meter_rwf: pricing.per_meter_rwf ?? null,
    per_km_fee_rwf: pricing.per_km_fee_rwf ?? null,
    min_fee_rwf: pricing.min_fee_rwf ?? null,
    max_fee_rwf: pricing.max_fee_rwf ?? null,
    range: pricing.range ?? null,
    formula_fee_rwf: pricing.formula_fee_rwf ?? null,
    fee_rwf: pricing.fee_rwf,
    priced_at: pricing.priced_at ?? null,
  };
}

/**
 * The customer-facing label of an order status, worded for what the order
 * holds (products are packed, not cooked) and how it reaches the customer.
 */
function customerStatusLabel(order, contents) {
  return (
    (order.status === 'preparing' && PREPARING_LABEL[contents]) ||
    (order.fulfillment === 'pickup' && config.orders.pickupStatusLabels[order.status]) ||
    (isKitchenDelivered(order) && config.orders.vendorDeliveryStatusLabels[order.status]) ||
    config.orders.statusLabels[order.status] ||
    order.status
  );
}

/** An order with everything an admin may see: parties, money, pricing and handover state. */
function serializeAdminOrder(order) {
  const vendor = populatedOrNull(order.vendor_id);
  const customer = populatedOrNull(order.customer_id);
  const driver = populatedOrNull(order.driver_id);
  const contents = contentsOf(order);
  const maxPickupAttempts = dispatchSettingsService.current().pickup_code_max_attempts;

  return {
    id: String(order._id),
    order_number: order.order_number,
    status: order.status,
    status_label: customerStatusLabel(order, contents),
    fulfillment: order.fulfillment || 'delivery',
    fulfillment_label: config.orders.fulfillmentLabels[order.fulfillment || 'delivery'],
    contents,
    // Pickup and kitchen-delivered orders: where the handover stands (the code itself is never sent).
    pickup:
      usesHandoverCode(order)
        ? {
            code_sent_at: order.pickup_code_sent_at ?? null,
            wrong_attempts: order.pickup_code_attempts || 0,
            max_attempts: maxPickupAttempts,
            locked: (order.pickup_code_attempts || 0) >= maxPickupAttempts,
            collected_at: order.collected_at ?? null,
          }
        : null,
    created_at: order.created_at,
    updated_at: order.updated_at,
    completed_at: order.completed_at ?? null,
    cancelled_at: order.cancelled_at ?? null,
    cancel_reason: order.cancel_reason || null,
    vendor: vendor
      ? { id: String(vendor._id), name: vendor.name, neighborhood: vendor.neighborhood || null }
      : order.vendor_id
        ? { id: String(order.vendor_id), name: null, neighborhood: null }
        : null,
    customer: customer
      ? { id: String(customer._id), name: customer.name, phone_number: customer.phone_number }
      : order.customer_id
        ? { id: String(order.customer_id), name: null, phone_number: null }
        : null,
    driver: driver
      ? { id: String(driver._id), name: driver.name, phone: driver.phone || null }
      : null,
    items: (order.items || []).map((item) => ({
      ...orderItemBase(item),
      ...(item.item_type === 'product' ? groceryItemFields(item) : {}),
    })),
    subtotal_rwf: order.subtotal_rwf,
    delivery_fee_rwf: order.delivery_fee_rwf,
    delivery_distance_km: order.delivery_distance_km ?? null,
    // How the standard delivery fee was calculated (approved route + prices).
    delivery_pricing: serializeDeliveryPricing(order.delivery_pricing),
    total_amount_rwf: order.total_rwf,
    commission_percent: order.commission_percent ?? 0,
    commission_rwf: order.commission_rwf ?? 0,
    vendor_payout_rwf: order.vendor_payout_rwf ?? 0,
    rider_payout_rwf: order.rider_payout_rwf ?? 0,
    settlement_status: order.settlement_status || 'unpaid',
    commission_override: serializeCommissionOverride(order.commission_override),
    commission_history: serializeCommissionHistory(order.commission_history),
    commission_editable: isCommissionEditable(order),
    payment_method: order.payment_method,
    payment_status: order.payment_status,
    order_type: order.order_type || 'immediate',
    service: order.service || 'food',
    order_type_label: orderTypeLabel(order),
    scheduled_for: order.scheduled_for ?? null,
    special_text: order.special_text || '',
    delivery_location: { ...order.delivery_location },
    eta_minutes: order.eta_minutes ?? null,
    prep_minutes: order.prep_minutes ?? null,
    estimated_delivery_at: order.estimated_delivery_at ?? null,
    status_history: (order.status_history || []).map((entry) => ({
      status: entry.status,
      label: (entry.status === 'preparing' && PREPARING_LABEL[contents]) || config.orders.statusLabels[entry.status] || entry.status,
      at: entry.at,
      note: entry.note || '',
    })),
  };
}

/** Platform (system admin) money account summary. */
function serializePlatformAccount(account = {}) {
  const n = (value) => value ?? 0;
  const unreconciled = n(account.unreconciled_rwf);
  return {
    // Money that should be in the platform's real account right now...
    cash_balance_rwf: n(account.cash_balance_rwf),
    // ...and what it is made of.
    held_balance_rwf: n(account.held_balance_rwf),
    vendor_payable_rwf: n(account.vendor_payable_rwf),
    driver_payable_rwf: n(account.driver_payable_rwf),
    refunds_owed_rwf: n(account.refunds_owed_rwf),
    // Paid in by businesses for their hosts, not yet paid out to the hosts.
    host_payable_rwf: n(account.host_payable_rwf),
    total_advert_payments_rwf: n(account.total_advert_payments_rwf),
    commission_balance_rwf: n(account.commission_balance_rwf),
    reconciliation: {
      balanced: unreconciled === 0,
      unreconciled_rwf: unreconciled,
    },
    total_collected_rwf: n(account.total_collected_rwf),
    total_refunded_rwf: n(account.total_refunded_rwf),
    total_commission_rwf: n(account.total_commission_rwf),
    total_vendor_earnings_rwf: n(account.total_vendor_earnings_rwf),
    total_driver_earnings_rwf: n(account.total_driver_earnings_rwf),
    // Late-pickup penalties kept from riders' delivery fees.
    total_driver_penalties_rwf: n(account.total_driver_penalties_rwf),
    // Actually paid out to vendors / riders (completed withdrawals).
    total_vendor_payouts_rwf: n(account.total_vendor_payouts_rwf),
    total_driver_payouts_rwf: n(account.total_driver_payouts_rwf),
    computed_at: account.computed_at ?? null,
  };
}

/** A single platform money-ledger entry. */
function serializeTransaction(transaction = {}) {
  const order = populatedOrNull(transaction.order_id);
  return {
    id: String(transaction._id),
    type: transaction.type,
    direction: transaction.direction,
    status: transaction.status,
    amount_rwf: transaction.amount_rwf,
    order_id: order ? String(order._id) : transaction.order_id ? String(transaction.order_id) : null,
    order_number: order?.order_number ?? null,
    vendor_id: transaction.vendor_id ? String(transaction.vendor_id) : null,
    driver_id: transaction.driver_id ? String(transaction.driver_id) : null,
    customer_id: transaction.customer_id ? String(transaction.customer_id) : null,
    reference: transaction.reference || '',
    description: transaction.description || '',
    metadata: transaction.metadata || {},
    created_at: transaction.created_at,
  };
}

/** A customer payment for the admin screens. */
function serializeAdminPayment(payment) {
  const order = populatedOrNull(payment.order_id);
  const customer = populatedOrNull(payment.customer_id);
  return {
    id: String(payment._id),
    order_id: order ? String(order._id) : String(payment.order_id),
    order_number: order?.order_number ?? null,
    customer: customer
      ? { id: String(customer._id), name: customer.name, phone_number: customer.phone_number }
      : null,
    amount_rwf: payment.amount_rwf,
    method: payment.method,
    provider: payment.provider,
    status: payment.status,
    reference: payment.reference,
    failure_reason: payment.failure_reason || '',
    paid_at: payment.paid_at ?? null,
    created_at: payment.created_at,
  };
}

/** A vendor or driver payout request for the admin screens, with where to send the money. */
function serializeAdminWithdrawal(withdrawal) {
  const populated = (ref) => (ref && typeof ref === 'object' && ref._id ? ref : null);
  const vendor = populated(withdrawal.vendor_id);
  const driver = populated(withdrawal.driver_id);
  const payeeType = withdrawal.payee_type === 'driver' ? 'driver' : 'vendor';
  const payee = payeeType === 'driver' ? driver : vendor;
  const idOf = (ref) => (ref ? String(ref._id || ref) : null);
  return {
    id: String(withdrawal._id),
    payee_type: payeeType,
    payee_id: idOf(payeeType === 'driver' ? withdrawal.driver_id : withdrawal.vendor_id),
    payee_name: payee?.name ?? null,
    payee_phone: payee?.phone ?? null,
    // Where to send the money: the number given on the request, falling back
    // to the vendor's saved payout details.
    account_number:
      withdrawal.account_number ||
      vendor?.payment_information?.mobile_money_number ||
      vendor?.payment_information?.account_number ||
      null,
    account_name:
      withdrawal.account_name || vendor?.payment_information?.account_name || payee?.name || null,
    bank_name: withdrawal.bank_name || (withdrawal.method === 'bank_transfer' ? vendor?.payment_information?.bank_name || null : null),
    vendor_id: idOf(withdrawal.vendor_id),
    vendor_name: vendor?.name ?? null,
    driver_id: idOf(withdrawal.driver_id),
    driver_name: driver?.name ?? null,
    amount_rwf: withdrawal.amount_rwf,
    method: withdrawal.method,
    method_label: withdrawal.method_label || withdrawal.method,
    status: withdrawal.status,
    reference: withdrawal.reference || null,
    failure_reason: withdrawal.failure_reason || null,
    processed_at: withdrawal.processed_at ?? null,
    created_at: withdrawal.created_at,
  };
}

/** A commission rule (global, per vendor type, vendor or category). */
function serializeAdminCommission(commission) {
  const vendor = populatedOrNull(commission.vendor_id);
  const category = populatedOrNull(commission.category_id);
  return {
    id: String(commission._id),
    name: commission.name,
    scope: commission.scope,
    vendor_id: commission.vendor_id ? String(commission.vendor_id._id || commission.vendor_id) : null,
    vendor_name: vendor?.name ?? null,
    category_id: commission.category_id
      ? String(commission.category_id._id || commission.category_id)
      : null,
    category_name: category?.name ?? null,
    vendor_type: commission.vendor_type || '',
    vendor_type_label: commission.vendor_type ? vendorTypeLabel(commission.vendor_type) : '',
    percentage: commission.percentage,
    fixed_fee_rwf: commission.fixed_fee_rwf ?? 0,
    is_active: commission.is_active !== false,
    created_at: commission.created_at,
    updated_at: commission.updated_at,
  };
}

/** A complaint with its conversation and internal notes. */
function serializeAdminComplaint(complaint) {
  return {
    id: String(complaint._id),
    reference: complaint.reference,
    subject: complaint.subject,
    description: complaint.description || '',
    category: complaint.category,
    priority: complaint.priority,
    status: complaint.status,
    raised_by: {
      user_id: complaint.raised_by?.user_id ? String(complaint.raised_by.user_id) : null,
      role: complaint.raised_by?.role || 'guest',
      name: complaint.raised_by?.name || '',
      phone: complaint.raised_by?.phone || '',
    },
    related: {
      order_id: complaint.related?.order_id ? String(complaint.related.order_id) : null,
      vendor_id: complaint.related?.vendor_id ? String(complaint.related.vendor_id) : null,
      driver_id: complaint.related?.driver_id ? String(complaint.related.driver_id) : null,
    },
    assigned_to: complaint.assigned_to ? String(complaint.assigned_to) : null,
    // The conversation with the user (support replies are what the user sees).
    messages: (complaint.messages || []).map((message) => ({
      id: String(message._id),
      author_role: message.author_role,
      author_name: message.author_name || '',
      body: message.body,
      at: message.at,
    })),
    unread: Boolean(complaint.unread_by_admin),
    last_message_at: complaint.last_message_at || complaint.created_at,
    notes: (complaint.notes || []).map((note) => ({
      author_id: note.author_id ? String(note.author_id) : null,
      author_name: note.author_name || 'Admin',
      body: note.body || '',
      at: note.at,
    })),
    resolved_at: complaint.resolved_at ?? null,
    created_at: complaint.created_at,
    updated_at: complaint.updated_at,
  };
}

/** One entry of the admin audit log. */
function serializeAdminAction(log) {
  return {
    id: String(log._id),
    admin_id: log.admin_id ? String(log.admin_id) : null,
    admin_name: log.admin_name || '',
    admin_email: log.admin_email || '',
    action: log.action,
    target_type: log.target_type,
    target_id: log.target_id || '',
    target_label: log.target_label || '',
    metadata: log.metadata || {},
    ip: log.ip || '',
    created_at: log.created_at,
  };
}

module.exports = {
  serializeOrderEvent,
  serializeCategory,
  serializeVendorCard,
  serializeVendorSpecial,
  serializeVendorSpecialCard,
  serializeNearbyVendor,
  serializePopularDish,
  serializeDishListing,
  serializeSearchDish,
  serializeMenuItem,
  serializeVendorStorefront,
  serializeVendorAccount,
  serializeMenuItemOption,
  serializeVendorMenuItem,
  serializeVendorOrder,
  serializeVendorDashboard,
  serializeWithdrawal,
  serializeDriverAccount,
  serializeDelivery,
  serializeNotification,
  serializeAdmin,
  serializeAdminVendor,
  serializeAdminCustomer,
  serializeAdminDriver,
  serializeAdminOrder,
  serializeAdminPayment,
  serializeAdminWithdrawal,
  serializeAdminCommission,
  serializeAdminComplaint,
  serializeAdminAction,
  serializePlatformAccount,
  serializeTransaction,
};
