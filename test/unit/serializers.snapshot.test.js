/**
 * Snapshot of every serializer's output for a wide range of records, so a
 * refactor of src/utils/serializers.js can prove the API responses did not
 * change. The output is compared as exact JSON text: key order, null versus
 * missing, and `undefined` values (written as "[undefined]") all count.
 *
 * The clock is fixed at NOW. Some labels and limits come from config and the
 * settings defaults, so after changing those on purpose, re-record with:
 *   UPDATE_SNAPSHOTS=1 node --test test/unit/serializers.snapshot.test.js
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');
const s = require('../../src/utils/serializers');

const SNAPSHOT_FILE = path.join(__dirname, '__snapshots__', 'serializers.snapshot.json');
const NOW = Date.parse('2026-12-12T10:00:00.000Z');
const at = (minutesFromNow) => new Date(NOW + minutesFromNow * 60000);
let seq = 0;
const id = () => new mongoose.Types.ObjectId((++seq).toString(16).padStart(24, '0'));

/** Runs `fn` with Date.now() and `new Date()` pinned to NOW. */
function atFixedTime(fn) {
  const RealDate = global.Date;
  class FixedDate extends RealDate {
    constructor(...args) {
      if (args.length) super(...args);
      else super(NOW);
    }
    static now() {
      return NOW;
    }
  }
  global.Date = FixedDate;
  try {
    return fn();
  } finally {
    global.Date = RealDate;
  }
}

const toText = (value) => JSON.stringify(value, (key, v) => (v === undefined ? '[undefined]' : v), 2);

/* ------------------------------- fixtures ------------------------------- */

const categoryId = id();
const vendorFull = {
  _id: id(),
  name: 'Mama Kitchen',
  vendor_type: 'restaurant',
  rating: 4.6,
  estimated_prep_time: 25,
  banner_image_url: '/uploads/banner.jpg',
  profile_image_url: '/uploads/avatar.jpg',
  delivery_available: true,
  is_open: true,
  is_active: true,
  is_featured: true,
  neighborhood: 'Kimihurura',
  address: 'KG 7 Ave',
  location: { type: 'Point', coordinates: [30.0912, -1.9536] },
  location_updated_at: at(-30),
  location_accuracy_m: 12,
  owner_name: 'Aline',
  description: 'Home cooking',
  email: 'mama@example.com',
  phone: '0788000001',
  food_category_ids: [categoryId],
  food_categories: ['Rwandan'],
  operating_hours: [
    { day: 'monday', open_time: '08:00', close_time: '20:00', is_closed: false },
    { day: 'sunday', is_closed: true },
  ],
  special: { text: 'Isombe tomorrow', cutoff_at: at(120), delivery_at: at(1500), is_active: true, updated_at: at(-60) },
  payment_information: { mobile_money_number: '0788000001', account_name: 'Aline U.' },
  verification_status: 'approved',
  verification_documents: [
    { label: 'ID', url: 'private-uploads/vendor-docs/id.pdf', uploaded_at: at(-9000) },
    { label: 'Shop photo', url: '/uploads/shop.JPG', uploaded_at: at(-9000) },
    { label: 'Website', url: 'https://example.com/licence' },
  ],
  vendor_type_request: { vendor_type: 'caterer', reason: 'We do events now', requested_at: at(-100) },
  available_balance: 45000,
  total_sales: 320000,
  rejection_reason: '',
  suspension_reason: '',
  documents_reviewed_at: at(-8000),
  nationwide: { admin_setting: true, travel_base_fee_rwf: 4000 },
  created_at: at(-100000),
  updated_at: at(-10),
};
const vendorMinimal = { _id: id(), name: 'Bare', vendor_type: 'other' };
const vendorClosedCaterer = {
  _id: id(),
  name: 'Big Events',
  vendor_type: 'caterer',
  is_open: false,
  is_active: false,
  location: { coordinates: ['x', 'y'] },
  special: { text: '', cutoff_at: at(-30), delivery_at: at(600), is_active: true },
  verification_status: 'pending',
  distance_km: 12.349,
};

const customer = { _id: id(), name: 'Jean', phone_number: '0788111222' };
const driverDoc = {
  _id: id(),
  name: 'Eric',
  phone: '0788100001',
  email: 'eric@example.com',
  vehicle_type: 'bicycle',
  plate_number: 'RA 123',
  license_number: 'L-9',
  rating: 4.2,
  rating_count: 31,
  is_online: true,
  is_available: false,
  is_active: true,
  status: 'busy',
  active_deliveries_count: 1,
  completed_deliveries: 120,
  total_earnings_rwf: 250000,
  available_balance_rwf: 12000,
  profile_image_url: '/uploads/eric.jpg',
  verification_status: 'approved',
  location: { coordinates: [30.06, -1.95] },
  location_updated_at: at(-2),
  location_heading: 90,
  location_speed_mps: 4.5,
  location_accuracy_m: 8,
  created_at: at(-50000),
  updated_at: at(-2),
};

const dish = (extra = {}) => ({
  _id: id(),
  name: 'Brochettes',
  description: 'Goat skewers',
  price_rwf: 3500,
  image_url: '/uploads/b.jpg',
  is_available: true,
  vendor_id: vendorFull._id,
  ...extra,
});

const option = (extra = {}) => ({ _id: id(), group_name: 'Size', name: 'Large', additional_price_rwf: 500, is_available: true, sort_order: 2, ...extra });

const item = (extra = {}) => ({
  _id: id(),
  menu_item_id: id(),
  name: 'Brochettes',
  price_rwf: 3500,
  quantity: 2,
  subtotal_rwf: 7000,
  image_url: '/uploads/b.jpg',
  options: [{ option_id: id(), group_name: 'Size', name: 'Large', additional_price_rwf: 500 }, { name: 'Pili pili' }],
  ...extra,
});
const productItem = (extra = {}) =>
  item({
    menu_item_id: null,
    item_type: 'product',
    product_id: id(),
    name: 'Rice',
    unit: 'kg',
    unit_amount: 5,
    quantity: 1,
    price_rwf: 9000,
    subtotal_rwf: 9000,
    options: [],
    ...extra,
  });

const history = (...statuses) => statuses.map((status, i) => ({ status, at: at(-60 + i * 5), ...(i === 1 ? { note: 'ok' } : {}) }));

const order = (extra = {}) => ({
  _id: id(),
  order_number: 'KL-1001',
  vendor_id: vendorFull._id,
  customer_id: customer._id,
  status: 'placed',
  payment_method: 'mobile_money',
  payment_status: 'paid',
  items: [item()],
  subtotal_rwf: 7000,
  delivery_fee_rwf: 1200,
  delivery_distance_km: 3.4,
  total_rwf: 8200,
  commission_percent: 10,
  commission_rwf: 700,
  vendor_payout_rwf: 6300,
  rider_payout_rwf: 1100,
  settlement_status: 'held',
  delivery_location: { address: 'KN 3 Rd', latitude: -1.95, longitude: 30.06 },
  status_history: history('placed'),
  created_at: at(-60),
  updated_at: at(-5),
  ...extra,
});

/** Every order shape worth recording, shared by the vendor and admin serializers. */
const ORDERS = {
  paid_new_delivery: order(),
  unpaid_mobile_money: order({ payment_status: 'pending' }),
  preparing_with_cancelled_item: order({
    status: 'preparing',
    items: [item(), item({ name: 'Chips', service_status: 'cancelled', department_id: id(), department_name: 'Grill', ticket_id: id(), note: 'no salt' })],
    tickets: [{ _id: id(), code: 'G-12', department_id: id(), department_name: 'Grill', status: 'preparing' }],
    status_history: history('placed', 'confirmed', 'preparing'),
  }),
  preparing_products_only: order({ status: 'preparing', service: 'grocery', items: [productItem(), productItem({ name: 'Milk', unit: 'l', unit_amount: 1, quantity: 3, substitution: 'ask', proposed_substitute: { name: 'Soy milk', price_rwf: 1500, subtotal_rwf: 4500, unit: 'l', proposed_at: at(-3) } })], status_history: history('placed', 'preparing') }),
  preparing_mixed: order({ status: 'preparing', items: [item(), productItem()], status_history: history('placed', 'preparing') }),
  picked_up: order({ status: 'picked_up', driver_id: driverDoc._id, status_history: history('placed', 'confirmed', 'preparing', 'ready', 'picked_up') }),
  delivered_paid_out: order({ status: 'delivered', settlement_status: 'paid', completed_at: at(-1), status_history: history('placed', 'delivered') }),
  refunded_after_cancel: order({
    status: 'cancelled',
    payment_status: 'refunded',
    settlement_status: 'refunded',
    cancelled_at: at(-2),
    cancel_reason: 'Kitchen closed early',
    commission_override: { percent: 0, reason: 'Refund', set_at: at(-2) },
    commission_history: [{ from_percent: 10, to_percent: 0, commission_rwf: 0, vendor_payout_rwf: 0, reason: 'Refund', at: at(-2) }, { at: at(-1) }],
  }),
  walk_in_dine_in_unpaid: order({
    source: 'walk_in',
    customer_id: null,
    fulfillment: 'dine_in',
    payment_method: 'in_person',
    payment_status: 'pending',
    status: 'confirmed',
    table: { table_id: id(), label: 'T4' },
    guest: { name: 'Table 4 guest' },
    priority: 'rush',
    assigned_staff: { id: 'staff-1', name: 'Waiter Ben' },
    invoice_id: id(),
    delivery_fee_rwf: 0,
    delivery_location: undefined,
  }),
  dine_in_pay_before_cooking: order({ fulfillment: 'dine_in', payment_method: 'in_person', payment_gate: 'preparation', payment_status: 'pending' }),
  pickup_ready: order({ fulfillment: 'pickup', status: 'ready', pickup_code_attempts: 1, pickup_code_sent_at: at(-10), collector: { id: 'c1', name: 'Packer' } }),
  pickup_locked: order({ fulfillment: 'pickup', status: 'ready', pickup_code_attempts: 99 }),
  pickup_collected: order({ fulfillment: 'pickup', status: 'delivered', collected_at: at(-1) }),
  kitchen_delivers_scheduled: order({
    fulfillment: 'vendor_delivery',
    status: 'preparing',
    order_type: 'scheduled',
    scheduled_for: at(600),
    kitchen_courier: { staff_id: id(), name: 'Driver Sam', status: 'on_the_way' },
    delivery_pricing: { mode: 'per_meter', distance_m: 8200, distance_source: 'route', fee_rwf: 3000 },
  }),
  scheduled_far_ahead: order({ status: 'preparing', order_type: 'scheduled', scheduled_for: at(600), special_text: 'Ring twice' }),
  scheduled_due_now: order({ status: 'preparing', order_type: 'scheduled', scheduled_for: at(5) }),
  event_deposit_balance_unpaid: order({
    status: 'preparing',
    order_type: 'event',
    scheduled_for: at(3000),
    event: { guests: 80, package_name: 'Wedding', price_per_plate_rwf: 8000, menu: ['Rice', 'Goat'], portion: 'full', service_style_label: 'Buffet' },
    deposit: { deposit_rwf: 320000, balance_rwf: 320000, balance_due_at: at(2000) },
  }),
  event_deposit_balance_paid: order({
    status: 'ready',
    fulfillment: 'pickup',
    event: { guests: 20 },
    deposit: { deposit_rwf: 50000, balance_rwf: 50000, balance_due_at: at(-100), balance_paid_at: at(-50) },
  }),
  populated_refs: order({
    vendor_id: vendorFull,
    customer_id: customer,
    driver_id: { _id: driverDoc._id, name: 'Eric' },
    delivery_pricing: { mode: 'range', distance_m: 3400, distance_km: 3.4, distance_source: 'google', duration_minutes: 11, base_fee_rwf: 500, per_meter_rwf: 0.2, per_km_fee_rwf: 200, min_fee_rwf: 800, max_fee_rwf: 3000, range: { from_km: 3, to_km: 5 }, formula_fee_rwf: 1180, fee_rwf: 1200, priced_at: at(-61) },
  }),
  minimal_missing_optionals: { _id: id(), order_number: 'KL-1', status: 'placed', total_rwf: 0 },
};

const delivery = (extra = {}) => ({
  _id: id(),
  order_id: ORDERS.paid_new_delivery._id,
  order_number: 'KL-1001',
  vendor_id: vendorFull._id,
  customer_id: customer._id,
  status: 'pending',
  pickup_location: { address: 'KG 7 Ave', neighborhood: 'Kimihurura', latitude: -1.9536, longitude: 30.0912 },
  delivery_location: { address: 'KN 3 Rd', latitude: -1.95, longitude: 30.06 },
  route_distance_km: 3.456,
  delivery_fee_rwf: 1200,
  promised_earnings_rwf: 1100,
  ready_at: at(-5),
  created_at: at(-20),
  updated_at: at(-1),
  ...extra,
});

/* -------------------------------- cases -------------------------------- */

const CASES = {
  category_full: () => s.serializeCategory({ _id: categoryId, name: 'Rwandan', icon_url: '/i.png', vendor_types: ['restaurant'] }),
  category_minimal: () => s.serializeCategory({ _id: id(), name: 'Other' }),

  vendor_card_full: () => s.serializeVendorCard(vendorFull, { distanceKm: 2.345 }),
  vendor_card_minimal: () => s.serializeVendorCard(vendorMinimal),
  vendor_card_closed_caterer: () => s.serializeVendorCard(vendorClosedCaterer, { distanceKm: '3' }),
  nearby_vendor: () => s.serializeNearbyVendor(vendorFull, { distanceKm: 0.04 }),
  nearby_vendor_minimal: () => s.serializeNearbyVendor(vendorMinimal),
  special_card_full: () => s.serializeVendorSpecialCard({ ...vendorFull, distance_km: 1.25 }),
  special_card_expired: () => s.serializeVendorSpecialCard(vendorClosedCaterer),

  special_null: () => s.serializeVendorSpecial(null),
  special_empty: () => s.serializeVendorSpecial({ text: '', is_active: true }),
  special_orderable: () => s.serializeVendorSpecial(vendorFull.special),
  special_inactive: () => s.serializeVendorSpecial({ ...vendorFull.special, is_active: false }),
  special_past_cutoff: () => s.serializeVendorSpecial(vendorClosedCaterer.special),
  special_no_cutoff: () => s.serializeVendorSpecial({ delivery_at: at(100), is_active: true }),

  popular_dish_own_prep: () => s.serializePopularDish(dish({ preparation_time_minutes: 15, is_popular: 1, vendor: vendorFull })),
  popular_dish_vendor_prep_new: () => s.serializePopularDish(dish({ preparation_time_minutes: 0, is_best_seller: true, vendor: vendorFull }), { isNew: 'yes' }),
  popular_dish_minimal: () => s.serializePopularDish({ _id: id(), name: 'X', vendor_id: id() }),

  dish_listing_open: () => s.serializeDishListing(dish({ is_preorder: true, preorder_cutoff: '18:00', has_options: true, category_id: categoryId, category: { name: 'Grill' }, prep_minutes: 12, vendor: vendorFull }), { nextOpening: at(60) }),
  dish_listing_closed: () => s.serializeDishListing(dish({ preparation_time_minutes: 30, vendor: vendorClosedCaterer }), { nextOpening: at(600) }),
  dish_listing_no_vendor: () => s.serializeDishListing({ _id: id(), name: 'X', price_rwf: 100, vendor_id: id() }),

  search_dish_full: () => s.serializeSearchDish(dish({ vendor: vendorFull, category: { name: 'Grill' } }), { distanceKm: 4.44 }),
  search_dish_minimal: () => s.serializeSearchDish({ _id: id(), name: 'X', vendor_id: id() }),

  menu_item_full: () => s.serializeMenuItem(dish({ is_preorder: true, preorder_cutoff: '17:00', preparation_time_minutes: 20, department_id: { _id: id(), name: 'Grill' }, is_kitchen_best_seller: true }), [option(), option({ group_name: '', additional_price_rwf: 0, is_available: false, sort_order: undefined })]),
  menu_item_department_id: () => s.serializeMenuItem(dish({ department_id: id(), preparation_time_minutes: -1 })),
  menu_item_minimal: () => s.serializeMenuItem({ _id: id(), name: 'X', price_rwf: 1 }),

  storefront_full: () => s.serializeVendorStorefront(vendorFull, { menu: [{ category: 'Grill', items: [] }], distanceKm: 9.99 }),
  storefront_minimal: () => s.serializeVendorStorefront(vendorMinimal),

  vendor_account_full: () => s.serializeVendorAccount(vendorFull),
  vendor_account_minimal: () => s.serializeVendorAccount(vendorMinimal),
  vendor_account_closed: () => s.serializeVendorAccount(vendorClosedCaterer),

  menu_item_option_minimal: () => s.serializeMenuItemOption({ _id: id(), name: 'Plain' }),

  vendor_menu_item_populated_category: () => s.serializeVendorMenuItem(dish({ category_id: { _id: categoryId, name: 'Grill' }, preparation_time_minutes: 20, is_popular: true, popularity_score: 12.5, department_id: id(), preparation_notes: 'Marinate', recipe: [{ inventory_item_id: id(), quantity: 0.2 }], orders_count: 40, created_at: at(-1000), updated_at: at(-1) }), [option()]),
  vendor_menu_item_category_id: () => s.serializeVendorMenuItem(dish({ category_id: categoryId })),
  vendor_menu_item_category_null_name: () => s.serializeVendorMenuItem(dish({ category_id: { _id: categoryId, name: null } })),
  vendor_menu_item_minimal: () => s.serializeVendorMenuItem({ _id: id(), name: 'X', price_rwf: 1 }),

  order_event_none: () => s.serializeOrderEvent({}),
  order_event_full: () => s.serializeOrderEvent(ORDERS.event_deposit_balance_unpaid),

  vendor_dashboard_defaults: () => s.serializeVendorDashboard({ todayOrders: 1, pendingOrders: 2, completedOrders: 3, todaySalesRwf: 1000, totalSalesRwf: 10001, availableBalanceRwf: 500 }),
  vendor_dashboard_full: () => s.serializeVendorDashboard({ todayOrders: 4, pendingOrders: 1, completedOrders: 3, todaySalesRwf: 20000, totalSalesRwf: 333333, availableBalanceRwf: 90000, newOrders: 1, preparingOrders: 2, readyOrders: 3, completedOrdersTotal: 300, cancelledOrders: 7, activeSalesRwf: 15555, commissionPercent: 12.5, withdrawnRwf: 100000 }),

  driver_account_full: () => s.serializeDriverAccount(driverDoc),
  driver_account_minimal: () => s.serializeDriverAccount({ _id: id(), name: 'New' }),

  delivery_populated: () => s.serializeDelivery(delivery({ vendor_id: vendorFull, customer_id: customer, driver_id: { _id: driverDoc._id }, status: 'picked_up', otp_code_hash: 'h', otp_channel: 'sms', payment_method: 'mobile_money', proof_photo_url: '/uploads/proof.jpg', dispatch: { last_broadcast_at: at(-15), offer_expires_at: at(1) }, status_history: [{ status: 'pending', at: at(-20) }, { status: 'picked_up', at: at(-1), note: 'got it', by: 'driver' }] }), { order: ORDERS.picked_up, distanceFromDriverKm: 1.26 }),
  delivery_hidden_customer: () => s.serializeDelivery(delivery({ vendor_id: vendorFull, customer_id: customer }), { order: ORDERS.paid_new_delivery, distanceFromDriverKm: '1', revealCustomer: false }),
  delivery_options_override: () => s.serializeDelivery(delivery(), { vendor: { ...vendorMinimal, location: { coordinates: [30.1, -1.9] } }, customer }),
  delivery_unpopulated_not_ready: () => s.serializeDelivery(delivery({ ready_at: null, otp_channel: 'none', otp_code: '1234', proof_photo_url: 'private-uploads/proof/x.jpg' }), { order: { ...ORDERS.paid_new_delivery, prep_minutes: 40 } }),
  delivery_not_ready_vendor_prep: () => s.serializeDelivery(delivery({ ready_at: null, vendor_id: { ...vendorFull, location: undefined } }), { order: ORDERS.paid_new_delivery }),
  delivery_not_ready_default_prep: () => s.serializeDelivery(delivery({ ready_at: null }), { order: ORDERS.paid_new_delivery }),
  delivery_late_pickup: () => s.serializeDelivery(delivery({ status: 'delivered', pickup_started_at: at(-40), pickup_warn_at: at(-30), pickup_due_at: at(-25), pickup_reassign_at: at(-20), late_pickup: { flagged_at: at(-24), minutes_late: 6, charge_rwf: 200, penalty_percent: 20 }, paid_earnings_rwf: 900, earnings_penalty_rwf: 200, assigned_at: at(-40), picked_up_at: at(-18), out_for_delivery_at: at(-17), delivered_at: at(-5), completed_at: at(-5) }), { order: ORDERS.delivered_paid_out }),
  delivery_cancelled_minimal: () => s.serializeDelivery({ _id: id(), order_id: id(), vendor_id: id(), customer_id: id(), status: 'cancelled', cancelled_at: at(-3), cancel_reason: 'No driver' }),

  notification_general: () => s.serializeNotification({ _id: id(), title: 'Hi', body: 'Hello', read_at: at(-1), data: { a: 1 }, created_at: at(-2) }),
  notification_delivery_code_legacy: () => s.serializeNotification({ _id: id(), type: 'delivery_code', title: 'Code', body: 'Your code is 1234', order_id: id(), data: { otp_code: '1234', order_number: 'KL-1' }, sms_status: 'sent', created_at: at(-2) }),
  notification_delivery_code_clean: () => s.serializeNotification({ _id: id(), type: 'delivery_code', title: 'Code', body: 'Sent', created_at: at(-2) }),

  withdrawal_full: () => s.serializeWithdrawal({ _id: id(), amount_rwf: 5000, method: 'mobile_money', method_label: 'MTN MoMo', account_number: '0788', account_name: 'A', bank_name: 'BK', status: 'completed', reference: 'R1', processed_at: at(-1), created_at: at(-5) }),
  withdrawal_minimal: () => s.serializeWithdrawal({ _id: id(), amount_rwf: 1, method: 'bank_transfer', status: 'pending', created_at: at(-5) }),

  admin_owner_default_password: () => s.serializeAdmin({ _id: id(), name: 'Owner', email: 'o@x', role: 'super_admin', two_factor_enabled: true, phone: '0788', last_login_at: at(-1), created_at: at(-9) }, { usesDefaultPassword: true }),
  admin_legacy_role: () => s.serializeAdmin({ _id: id(), name: 'Sup', email: 's@x', role: 'support', is_active: false, two_factor_enabled: true, created_at: at(-9) }),
  admin_finance_password_flag_false: () => s.serializeAdmin({ _id: id(), name: 'Fin', email: 'f@x', role: 'finance_officer', created_at: at(-9) }, { usesDefaultPassword: false }),

  admin_vendor_full: () => s.serializeAdminVendor(vendorFull),
  admin_vendor_minimal: () => s.serializeAdminVendor(vendorMinimal),
  admin_vendor_closed: () => s.serializeAdminVendor(vendorClosedCaterer),

  admin_customer_full: () => s.serializeAdminCustomer({ ...customer, profile_image_url: '/p.jpg', is_verified: true, is_active: false, last_login_at: at(-1), created_at: at(-9) }),
  admin_customer_minimal: () => s.serializeAdminCustomer(customer),

  admin_driver_recent_location: () => s.serializeAdminDriver(driverDoc),
  admin_driver_stale_location: () => s.serializeAdminDriver({ ...driverDoc, location_updated_at: at(-600) }),
  admin_driver_minimal: () => s.serializeAdminDriver({ _id: id(), name: 'New' }),

  platform_account_empty: () => s.serializePlatformAccount(),
  platform_account_unbalanced: () => s.serializePlatformAccount({ cash_balance_rwf: 100, held_balance_rwf: 50, vendor_payable_rwf: 30, driver_payable_rwf: 10, refunds_owed_rwf: 5, commission_balance_rwf: 4, unreconciled_rwf: 1, total_collected_rwf: 1000, total_refunded_rwf: 20, total_commission_rwf: 90, total_vendor_earnings_rwf: 800, total_driver_earnings_rwf: 90, total_driver_penalties_rwf: 3, total_vendor_payouts_rwf: 700, total_driver_payouts_rwf: 80, computed_at: at(0) }),

  transaction_populated_order: () => s.serializeTransaction({ _id: id(), type: 'refund', direction: 'out', status: 'completed', amount_rwf: 8200, order_id: { _id: ORDERS.refunded_after_cancel._id, order_number: 'KL-1001' }, vendor_id: vendorFull._id, driver_id: driverDoc._id, customer_id: customer._id, reference: 'T1', description: 'Refund', metadata: { reason: 'x' }, created_at: at(-1) }),
  transaction_order_id_only: () => s.serializeTransaction({ _id: id(), type: 'payment', direction: 'in', status: 'completed', amount_rwf: 100, order_id: id(), created_at: at(-1) }),
  transaction_empty: () => s.serializeTransaction({ _id: id() }),

  admin_payment_populated: () => s.serializeAdminPayment({ _id: id(), order_id: { _id: id(), order_number: 'KL-9' }, customer_id: customer, amount_rwf: 8200, method: 'mobile_money', provider: 'paypack', status: 'refunded', reference: 'P1', failure_reason: '', paid_at: at(-50), created_at: at(-51) }),
  admin_payment_ids_failed: () => s.serializeAdminPayment({ _id: id(), order_id: id(), customer_id: id(), amount_rwf: 100, method: 'card', provider: 'sim', status: 'failed', reference: 'P2', failure_reason: 'Declined', created_at: at(-51) }),

  admin_withdrawal_vendor_saved_details: () => s.serializeAdminWithdrawal({ _id: id(), vendor_id: vendorFull, amount_rwf: 20000, method: 'mobile_money', status: 'pending', created_at: at(-3) }),
  admin_withdrawal_vendor_bank: () => s.serializeAdminWithdrawal({ _id: id(), vendor_id: { ...vendorFull, payment_information: { account_number: '0001', bank_name: 'BK' } }, amount_rwf: 20000, method: 'bank_transfer', status: 'completed', reference: 'W1', processed_at: at(-1), created_at: at(-3) }),
  admin_withdrawal_driver: () => s.serializeAdminWithdrawal({ _id: id(), payee_type: 'driver', driver_id: { _id: driverDoc._id, name: 'Eric', phone: '0788100001' }, amount_rwf: 5000, method: 'mobile_money', method_label: 'MoMo', account_number: '0788100001', status: 'failed', failure_reason: 'Wrong number', created_at: at(-3) }),
  admin_withdrawal_unpopulated: () => s.serializeAdminWithdrawal({ _id: id(), vendor_id: id(), amount_rwf: 1, method: 'bank_transfer', status: 'pending', created_at: at(-3) }),

  admin_commission_populated: () => s.serializeAdminCommission({ _id: id(), name: 'Grill deal', scope: 'vendor', vendor_id: { _id: vendorFull._id, name: 'Mama Kitchen' }, category_id: { _id: categoryId, name: 'Grill' }, vendor_type: 'restaurant', percentage: 8, fixed_fee_rwf: 100, created_at: at(-9), updated_at: at(-1) }),
  admin_commission_ids: () => s.serializeAdminCommission({ _id: id(), name: 'Global', scope: 'global', vendor_id: id(), category_id: id(), percentage: 10, is_active: false, created_at: at(-9) }),

  admin_complaint_full: () => s.serializeAdminComplaint({ _id: id(), reference: 'C-1', subject: 'Late', description: 'Very late', category: 'delivery', priority: 'high', status: 'open', raised_by: { user_id: customer._id, role: 'customer', name: 'Jean', phone: '0788' }, related: { order_id: id(), vendor_id: vendorFull._id, driver_id: driverDoc._id }, assigned_to: id(), messages: [{ _id: id(), author_role: 'customer', author_name: 'Jean', body: 'Where?', at: at(-5) }, { _id: id(), author_role: 'support', body: 'Checking', at: at(-4) }], unread_by_admin: true, last_message_at: at(-4), notes: [{ author_id: id(), author_name: 'Ann', body: 'Called', at: at(-3) }, { at: at(-2) }], resolved_at: at(-1), created_at: at(-6), updated_at: at(-1) }),
  admin_complaint_minimal: () => s.serializeAdminComplaint({ _id: id(), reference: 'C-2', subject: 'Hi', category: 'other', priority: 'low', status: 'open', created_at: at(-6) }),

  admin_action_full: () => s.serializeAdminAction({ _id: id(), admin_id: id(), admin_name: 'Ann', admin_email: 'a@x', action: 'vendor.approve', target_type: 'vendor', target_id: 'v1', target_label: 'Mama', metadata: { a: 1 }, ip: '127.0.0.1', created_at: at(-1) }),
  admin_action_minimal: () => s.serializeAdminAction({ _id: id(), action: 'login', target_type: 'admin', created_at: at(-1) }),
};

for (const [name, record] of Object.entries(ORDERS)) {
  CASES[`vendor_order__${name}`] = () => s.serializeVendorOrder(record);
  CASES[`admin_order__${name}`] = () => s.serializeAdminOrder(record);
}
CASES.vendor_order__with_customer = () => s.serializeVendorOrder(ORDERS.paid_new_delivery, { customer });

/* --------------------------------- test --------------------------------- */

test('serializers produce exactly the recorded output', () => {
  const actual = {};
  for (const [name, run] of Object.entries(CASES)) actual[name] = JSON.parse(toText(atFixedTime(run)));

  if (process.env.UPDATE_SNAPSHOTS === '1') {
    fs.mkdirSync(path.dirname(SNAPSHOT_FILE), { recursive: true });
    fs.writeFileSync(SNAPSHOT_FILE, `${toText(actual)}\n`);
    return;
  }
  assert.ok(fs.existsSync(SNAPSHOT_FILE), 'No snapshot recorded yet: run with UPDATE_SNAPSHOTS=1 first.');
  const expected = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'));
  assert.deepEqual(Object.keys(actual), Object.keys(expected), 'the list of cases changed');
  for (const name of Object.keys(expected)) {
    assert.equal(toText(actual[name]), toText(expected[name]), `serializer output changed for case "${name}"`);
  }
});
