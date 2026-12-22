const { runInBackground } = require('../utils/background');
/**
 * Customer orders: checkout (dishes and store products from one seller),
 * big-event bookings with a deposit and a balance, paying, cancelling,
 * switching a pickup order to delivery, and the order detail / tracking
 * views. The kitchen's side lives in vendorOrderService and services/kitchen;
 * delivery workers in deliveryService.
 *
 * A paid order is announced (#announcePaid): the kitchen hears about it,
 * delivery workers are offered it and the customer gets their handover code.
 * Unpaid orders are never shown to the kitchen.
 */
const crypto = require('crypto');
const { vendorTypeLabel, serviceOf, parseSellerService } = require('../config/vendorTypes');
const { groceryItemFields } = require('../utils/productUnits');
const vendorOrderingService = require('./vendorOrderingService');
const mongoose = require('mongoose');
const config = require('../config');
const ApiError = require('../utils/ApiError');
const { orderPrepMinutes } = require('../utils/prepTime');
const {
  parseDeliveryLocation,
  parsePaymentMethod,
  parsePaymentDetails,
  parseOrderType,
  parseFulfillment,
  parseScheduledFor,
} = require('../utils/validators');
const orderRepository = require('../repositories/orderRepository');
const paymentRepository = require('../repositories/paymentRepository');
const Payment = require('../models/Payment');
const cartRepository = require('../repositories/cartRepository');
const vendorRepository = require('../repositories/vendorRepository');
const deliveryRepository = require('../repositories/deliveryRepository');
const notificationService = require('./notificationService');
const settlementService = require('./settlementService');
const paypackService = require('./paypackService');
const deliveryPricingService = require('./deliveryPricingService');
const deliveryService = require('./deliveryService');
const deliveryCodeService = require('./deliveryCodeService');
const { isKitchenReady } = require('../utils/deliveryReady');
const orderNotifications = require('./orderNotifications');
const ticketService = require('./kitchen/ticketService');
const invoiceService = require('./kitchen/invoiceService');
const refundService = require('./refundService');
const { serializeRefund } = refundService;
const refundRepository = require('../repositories/refundRepository');
const { isVendorLive } = require('../utils/vendorPresence');
const { usesHandoverCode, isKitchenDelivered } = require('../utils/fulfillment');
const { contentsOf } = require('../utils/orderContents');
const { serializeOrderEvent } = require('../utils/serializers');
const { formatKigaliDateTime } = require('../utils/time');
const { Feedback, Customer, PackingTask } = require('../models');
const orderChangeService = require('./kitchen/orderChangeService');
const moduleService = require('./kitchen/moduleService');
const storeStock = require('./kitchen/storeStock');
const alertService = require('./kitchen/alertService');
const bigEventDeliveryService = require('./bigEventDeliveryService');
const specialDeliveryService = require('./specialDeliveryService');
const referralService = require('./referralService');
const {
  eventPackageFor,
  serializeEventOffer,
  priceEventOrder,
  parseEventOrder,
  depositPlan,
  EVENT_ORDER,
} = require('../config/eventPackages');

const { orders } = config;

/** Longest free-text note kept from the customer (delivery note, event note). */
const NOTE_MAX_LENGTH = 300;
/** Longest cancel reason or status note kept. */
const REASON_MAX_LENGTH = 200;

const PROVIDERS = {
  mobile_money: 'momo_mock',
  card: 'card_mock',
  ekash: 'ekash_mock',
  wallet: 'wallet',
};

/**
 * Simulated payments mark orders paid without collecting money, so they only
 * run on an explicit development server. On a live server checkout stops
 * here until a real payment provider is connected.
 */
const assertPaymentsAvailable = (method) => {
  if (config.payments.simulated && !config.explicitDev && !config.payments.forcedSimulation) {
    throw new ApiError(
      503,
      'PAYMENTS_NOT_CONFIGURED',
      "Online payment isn't available yet. Please try again later."
    );
  }
  // Card, eKash and wallet are off until they have a provider.
  if (!config.payments.enabledMethods.includes(method)) {
    throw new ApiError(400, 'PAYMENT_METHOD_UNAVAILABLE', 'Pay with mobile money (MTN or Airtel) for now.');
  }
};

const methodLabel = (code) =>
  orders.paymentMethods.find((m) => m.code === code)?.label ?? code;

const isCancellable = (status) =>
  ['placed', 'confirmed', 'preparing', 'ready'].includes(status);

const generateOrderNumber = () => {
  const date = new Date();
  const ymd =
    date.getFullYear().toString() +
    String(date.getMonth() + 1).padStart(2, '0') +
    String(date.getDate()).padStart(2, '0');
  return `OFK-${ymd}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
};

const generateReference = (provider) =>
  `${provider.toUpperCase()}-${Date.now()}-${crypto.randomInt(100000, 999999)}`;

/** The six-digit code the customer gives the kitchen at handover (pickup, kitchen delivery). */
const newHandoverCode = () => String(crypto.randomInt(100000, 1000000));

/** A trimmed, length-limited text from the request, or '' when it isn't a string. */
const cleanText = (value, maxLength) => (typeof value === 'string' ? value.trim().slice(0, maxLength) : '');

const CLOSED_DELIVERY_STATUSES = ['completed', 'cancelled', 'rejected'];

// A pickup order can switch to delivery until it is collected or cancelled.
const SWITCHABLE_STATUSES = ['placed', 'confirmed', 'preparing', 'ready'];

/**
 * Customer-facing view of the delivery leg: where the proof-of-delivery code
 * was sent, and whether it can be sent again (while the delivery is in flight,
 * once the food is ready). A grocery order also shows the code itself to its
 * customer (no email needed); food orders never do.
 */
const serializeOrderDelivery = (delivery, order = null) => {
  if (!delivery) return null;
  // The code is shared once the food is ready (the delivery itself may exist
  // earlier: immediate orders are offered to drivers at placement).
  const closed =
    CLOSED_DELIVERY_STATUSES.includes(delivery.status) ||
    Boolean(delivery.otp_verified_at) ||
    !isKitchenReady(delivery);
  return {
    id: String(delivery._id),
    status: delivery.status,
    status_label: config.delivery.statusLabels[delivery.status] || delivery.status,
    otp_required: true,
    otp_verified: Boolean(delivery.otp_verified_at),
    // Food: never the code itself (verified email or SMS; the screen says where).
    // Grocery: the code is shown here to the customer (and sent by SMS when possible).
    ...deliveryCodeService.describe(delivery, { showCode: order?.service === 'grocery' }),
    can_resend_code: !closed,
  };
};

const serializePayment = (payment) => {
  if (!payment) return null;
  return {
    id: String(payment._id),
    method: payment.method,
    method_label: methodLabel(payment.method),
    provider: payment.provider,
    status: payment.status,
    amount_rwf: payment.amount_rwf,
    reference: payment.reference,
    failure_reason: payment.failure_reason || null,
    paid_at: payment.paid_at ?? null,
  };
};

const serializePaymentDetails = (order) => {
  const details = order.payment_details || {};
  const cardNumber = details.card_number || '';
  return {
    phone: details.phone || '',
    card_last4: cardNumber ? cardNumber.slice(-4) : '',
    card_expiry: details.card_expiry || '',
  };
};

// Once collected or cancelled, the pickup code is no longer shown.
const PICKUP_CODE_HIDDEN = ['delivered', 'completed', 'cancelled'];

/**
 * Pickup orders: where to collect the food and the code to give the kitchen,
 * shown from placement (like a delivery code) until the food is collected.
 * `order.pickup_code` is only present when the caller loaded it for the
 * customer (it is never selected by default).
 */
const serializePickup = (order, vendor) => {
  if (!usesHandoverCode(order)) return null;
  const [lng, lat] = vendor?.location?.coordinates ?? [null, null];
  const awaiting = order.status === 'ready';
  return {
    address: vendor?.address || null,
    neighborhood: vendor?.neighborhood || null,
    latitude: lat,
    longitude: lng,
    vendor_phone: vendor?.phone || null,
    code: PICKUP_CODE_HIDDEN.includes(order.status) ? null : order.pickup_code || null,
    ready_for_collection: awaiting,
    collected_at: order.collected_at ?? null,
    // The kitchen brings it (nationwide kitchen, far away): the customer gives
    // this code to the kitchen at handover instead of collecting.
    kitchen_delivers: isKitchenDelivered(order),
  };
};

const fulfillmentFields = (order, vendor) => ({
  fulfillment: order.fulfillment || 'delivery',
  // 'food', 'products' or 'mixed': the tracking screen names what is coming.
  contents: contentsOf(order),
  fulfillment_label: orders.fulfillmentLabels[order.fulfillment || 'delivery'],
  pickup: serializePickup(order, vendor),
});

// Grocery orders are packed by a shop, not cooked.
const GROCERY_STATUS_LABELS = { placed: 'Sent to the shop', confirmed: 'Accepted by the shop', preparing: 'Packing your groceries', ready: 'Packed and ready' };

/**
 * The status as the customer reads it. Pickup orders are "collected", not
 * "delivered"; neither they nor kitchen-delivered orders get a rider.
 */
const customerStatusLabel = (order, status = order.status) =>
  (order.service === 'grocery' && GROCERY_STATUS_LABELS[status]) ||
  // Products are packed, not cooked: the label follows what is in the order.
  (status === 'preparing' && order.fulfillment !== 'dine_in' && { products: 'Preparing your products', mixed: 'Preparing your order' }[contentsOf(order)]) ||
  (order.fulfillment === 'pickup' && orders.pickupStatusLabels[status]) ||
  (order.fulfillment === 'dine_in' && orders.dineInStatusLabels[status]) ||
  (isKitchenDelivered(order) && orders.vendorDeliveryStatusLabels[status]) ||
  orders.statusLabels[status];

/**
 * Two-part orders (big events): the deposit paid when ordering and the
 * balance due a day before the event. Null for orders paid in one go.
 */
const serializeDeposit = (order) => {
  const deposit = order.deposit;
  if (deposit?.balance_rwf == null) return null;
  const balancePaid = Boolean(deposit.balance_paid_at);
  return {
    deposit_rwf: deposit.deposit_rwf,
    balance_rwf: deposit.balance_rwf,
    balance_due_at: deposit.balance_due_at,
    balance_paid_at: deposit.balance_paid_at ?? null,
    amount_paid_rwf: order.amount_paid_rwf ?? 0,
    amount_due_rwf: balancePaid ? 0 : deposit.balance_rwf,
    // The customer can pay the balance once the deposit is in, until handover.
    can_pay_balance:
      !balancePaid && order.payment_status === 'paid' && !['cancelled', 'delivered'].includes(order.status),
    overdue: !balancePaid && Boolean(deposit.balance_due_at) && new Date(deposit.balance_due_at) < new Date(),
  };
};

const orderTypeLabel = (order) => orders.orderTypeLabels[order.order_type || 'immediate'] || 'Order now';

const serializeStatusHistory = (order) =>
  order.status_history.map((entry) => ({
    status: entry.status,
    at: entry.at,
    note: entry.note || '',
  }));

/** The full order as the customer sees it (checkout, detail, list, pay, cancel). */
const serializeDetail = (order, vendor, payment, delivery, refund = null) => ({
  id: String(order._id),
  order_number: order.order_number,
  ...fulfillmentFields(order, vendor),
  order_type: order.order_type || 'immediate',
  service: order.service || 'food',
  order_type_label: orderTypeLabel(order),
  scheduled_for: order.scheduled_for ?? null,
  special_text: order.special_text || '',
  event: serializeOrderEvent(order),
  deposit: serializeDeposit(order),
  status: order.status,
  status_label: customerStatusLabel(order),
  payment_method: order.payment_method,
  payment_method_label: methodLabel(order.payment_method),
  payment_status: order.payment_status,
  payment_details: serializePaymentDetails(order),
  // What the kitchen told the customer (a delay, a dish it can't make) and the choices.
  // (Required here: customerIssueService itself requires this file.)
  issues: require('./kitchen/customerIssueService').serialize(order),
  // Changes the customer asked for after the kitchen started, and the answers.
  changes: orderChangeService.serialize(order),
  created_at: order.created_at,
  updated_at: order.updated_at,
  vendor: vendor
    ? {
        id: String(vendor._id),
        name: vendor.name,
        vendor_type: vendor.vendor_type,
        vendor_type_label: vendorTypeLabel(vendor.vendor_type),
        banner_image_url: vendor.banner_image_url || null,
        rating: vendor.rating,
        // The customer ordered from this kitchen, so they can always call it.
        phone: vendor.phone || null,
      }
    : null,
  items: order.items.map((item) => ({
    id: String(item._id),
    // 'menu' (a dish) or 'product' (from the kitchen's store): one order holds both.
    item_type: item.item_type || 'menu',
    menu_item_id: item.menu_item_id ? String(item.menu_item_id) : null,
    product_id: item.product_id ? String(item.product_id) : null,
    variant_name: item.variant_name || '',
    ...(item.customization && Object.keys(item.customization instanceof Map ? Object.fromEntries(item.customization) : item.customization).length ? { customization: item.customization instanceof Map ? Object.fromEntries(item.customization) : item.customization } : {}),
    // Whether the customer can take it off or have fewer now, by asking, or not.
    change: orderChangeService.itemChange(order, item),
    name: item.name,
    price_rwf: item.price_rwf,
    quantity: item.quantity,
    subtotal_rwf: item.subtotal_rwf,
    image_url: item.image_url || null,
    department_name: item.department_name || null,
    service_status: item.service_status || 'pending',
    ...(item.item_type === 'product' ? groceryItemFields(item) : {}),
  })),
  // Each department's part of the order and how far it is.
  departments: ticketService.ticketProgress(order),
  table: order.table?.label ? { label: order.table.label } : null,
  subtotal_rwf: order.subtotal_rwf,
  delivery_fee_rwf: order.delivery_fee_rwf,
  delivery_distance_km: order.delivery_distance_km ?? null,
  delivery_distance_m: order.delivery_pricing?.distance_m ?? order.big_event_delivery?.distance_m ?? null,
  // Big events the kitchen delivers: how the delivery fee was set.
  big_event_delivery: order.big_event_delivery
    ? {
        mode: order.big_event_delivery.mode,
        fee_rwf: order.big_event_delivery.fee_rwf,
        distance_m: order.big_event_delivery.distance_m ?? null,
        special_delivery_reference: order.big_event_delivery.special_delivery_reference ?? null,
        quotation_reference: order.big_event_delivery.quotation_reference ?? null,
      }
    : null,
  special_delivery_request_id: order.special_delivery_request_id ? String(order.special_delivery_request_id) : null,
  total_rwf: order.total_rwf,
  delivery_location: { ...order.delivery_location },
  payment: serializePayment(payment),
  delivery: serializeOrderDelivery(delivery, order),
  rider: order.rider?.name ? { name: order.rider.name, phone: order.rider.phone } : null,
  status_history: serializeStatusHistory(order),
  eta_minutes: order.eta_minutes ?? null,
  prep_minutes: order.prep_minutes ?? null,
  estimated_delivery_at: order.estimated_delivery_at ?? null,
  cancelled_at: order.cancelled_at ?? null,
  cancel_reason: order.cancel_reason || null,
  // Money going back to the customer for a cancelled paid order.
  refund,
});

/** The tracking screen: the timeline of steps for this kind of order, and who is bringing it. */
const serializeTracking = (order, vendor, payment, delivery) => {
  const historyByStatus = new Map(
    (order.status_history || []).map((entry) => [entry.status, entry.at])
  );

  const steps =
    order.fulfillment === 'dine_in'
      ? orders.dineInTimeline
      : order.fulfillment === 'pickup'
      ? orders.pickupTimeline
      : isKitchenDelivered(order)
        ? orders.vendorDeliveryTimeline
        : orders.timeline;
  const timeline = steps.map((status) => ({
    status,
    label: customerStatusLabel(order, status),
    completed: historyByStatus.has(status),
    at: historyByStatus.get(status) ?? null,
  }));

  if (order.status === 'cancelled') {
    timeline.push({
      status: 'cancelled',
      label: orders.statusLabels.cancelled,
      completed: true,
      at: order.cancelled_at ?? null,
    });
  }

  const [lng, lat] = vendor?.location?.coordinates ?? [null, null];

  return {
    order_id: String(order._id),
    order_number: order.order_number,
    ...fulfillmentFields(order, vendor),
    order_type: order.order_type || 'immediate',
    service: order.service || 'food',
    order_type_label: orderTypeLabel(order),
    scheduled_for: order.scheduled_for ?? null,
    special_text: order.special_text || '',
    status: order.status,
    status_label: customerStatusLabel(order),
    placed_at: order.created_at,
    last_updated_at: order.updated_at,
    payment: payment
      ? {
          method: payment.method,
          method_label: methodLabel(payment.method),
          status: payment.status,
          amount_rwf: payment.amount_rwf,
          reference: payment.reference,
        }
      : null,
    eta_minutes: order.status === 'delivered' ? 0 : order.eta_minutes ?? null,
    prep_minutes: order.prep_minutes ?? null,
    estimated_delivery_at: order.estimated_delivery_at ?? null,
    rider: order.rider?.name
      ? { name: order.rider.name, phone: order.rider.phone }
      : null,
    vendor: vendor
      ? {
          id: String(vendor._id),
          name: vendor.name,
          neighborhood: vendor.neighborhood || null,
          location: { latitude: lat, longitude: lng },
        }
      : null,
    delivery_location: { ...order.delivery_location },
    delivery: serializeOrderDelivery(delivery, order),
    departments: ticketService.ticketProgress(order),
    timeline,
    status_history: serializeStatusHistory(order),
  };
};

/** "Sat 12 Dec, 14:00" in Kigali time. */
const kigaliDateTime = (date) => (date ? formatKigaliDateTime(date) : 'date to confirm');

/**
 * Pre-orders are for the kitchen's "Tomorrow's Special": it must be on, still
 * open for orders, and have a delivery time, which becomes the order's slot.
 */
function preorderSpecial(vendor) {
  const special = vendor.special || {};
  if (!special.is_active || !special.text) {
    throw ApiError.conflict(
      'This kitchen has no pre-order special right now.',
      'SPECIAL_NOT_AVAILABLE'
    );
  }
  if (!special.cutoff_at || new Date(special.cutoff_at).getTime() <= Date.now()) {
    throw ApiError.conflict(
      "This kitchen's pre-order special has passed its order-before time.",
      'SPECIAL_CUTOFF_PASSED'
    );
  }
  if (!special.delivery_at) {
    throw ApiError.conflict(
      'This special is missing a delivery time.',
      'SPECIAL_MISSING_DELIVERY_AT'
    );
  }
  return { scheduledFor: new Date(special.delivery_at), specialText: special.text };
}

/**
 * The kitchen brings far orders itself, so they can't be for right now, and
 * a scheduled one must leave the kitchen time to cook and then travel there.
 */
function assertFarOrderTiming(vendor, quote, { orderType, scheduledFor, prepMinutes }) {
  if (orderType === 'immediate') {
    throw ApiError.conflict(
      `This address is ${Math.round(quote.distance_km)} km from ${vendor.name || 'the kitchen'}, so the kitchen brings the food itself. Schedule the order so they have time to travel.`,
      'SCHEDULE_FAR_ORDER'
    );
  }
  if (!scheduledFor) return;
  const needMinutes = prepMinutes + Math.ceil(quote.duration_minutes ?? quote.distance_km * 2);
  if (scheduledFor.getTime() < Date.now() + needMinutes * 60 * 1000) {
    const hours = Math.ceil(needMinutes / 60);
    throw ApiError.conflict(
      `${vendor.name || 'The kitchen'} needs about ${hours} hour${hours === 1 ? '' : 's'} to prepare and travel ${Math.round(quote.distance_km)} km. Pick a later time.`,
      'FAR_ORDER_TOO_SOON'
    );
  }
}

class OrderService {
  paymentMethods() {
    const methods = orders.paymentMethods.filter((m) => config.payments.enabledMethods.includes(m.code));
    return { payment_methods: methods };
  }

  /**
   * A newly paid immediate order and delivery workers. Its delivery is
   * created and linked to the order (delivery_id) before the customer is
   * answered, so the order is complete (#16). Offering it to nearby workers
   * (in-app + SMS) runs in the background: it never writes to the order, and
   * a slow SMS provider must not hold up the payment. Failures are logged,
   * never thrown.
   */
  async #offerToDrivers(order) {
    const delivery = await deliveryService.prepareOrderPlaced(order).catch((error) => {
      console.error(`[delivery] could not create the delivery of ${order?.order_number}:`, error.message);
      return null;
    });
    if (!delivery) return;
    // Through runInBackground so tests can wait for it (drain); the failure
    // message stays the same.
    runInBackground(
      'orderService: dispatch',
      deliveryService.dispatch({ deliveryId: delivery._id }).catch((error) =>
        console.error(`[delivery] could not offer ${order?.order_number} to delivery workers:`, error.message)
      )
    );
  }

  async #loadOrder(customerId, orderId) {
    if (!mongoose.isValidObjectId(orderId)) {
      throw ApiError.badRequest('order_id must be a valid id.', {
        order_id: 'expected a valid MongoDB id',
      });
    }
    const order = await orderRepository.findByCustomerAndId(customerId, orderId);
    if (!order) {
      throw ApiError.notFound('Order not found.', 'ORDER_NOT_FOUND');
    }
    return order;
  }

  async #loadWithVendor(order) {
    const [vendor, payment, delivery] = await Promise.all([
      vendorRepository.findById(order.vendor_id),
      paymentRepository.findLatestByOrder(order._id),
      deliveryRepository.findByOrderId(order._id),
    ]);
    return { order, vendor, payment, delivery };
  }

  /**
   * Charges the customer. `part`: 'full' (the whole order), 'deposit' (the
   * first half of a two-part order) or 'balance' (its second half).
   */
  async #initiatePayment(order, method, simulate, { part = 'full' } = {}) {
    assertPaymentsAvailable(method);
    const provider = PROVIDERS[method];
    const amount =
      part === 'deposit' ? order.deposit.deposit_rwf : part === 'balance' ? order.deposit.balance_rwf : order.total_rwf;

    // A real provider: the customer approves a prompt on their phone and
    // Paypack confirms later (webhook, or checkPayment), so it stays processing.
    if (!config.payments.simulated) {
      const phone = order.payment_details?.phone;
      if (!phone) throw ApiError.badRequest('Enter the mobile money number to pay with.', { phone: 'required' });
      const pending = await paymentRepository.create({
        order_id: order._id,
        customer_id: order.customer_id,
        amount_rwf: amount,
        method,
        provider: 'paypack',
        status: 'processing',
        part,
        reference: generateReference('paypack'),
      });
      try {
        const sent = await paypackService.cashin({ amountRwf: amount, phone });
        const payment = await paymentRepository.update(pending._id, { provider_reference: sent.reference });
        return { paymentStatus: 'pending', payment, amount };
      } catch (error) {
        console.error('[payments] Paypack cashin failed:', error.message);
        await paymentRepository.update(pending._id, { status: 'failed', failure_reason: 'The payment prompt could not be sent.' });
        throw new ApiError(502, 'PAYMENT_PROVIDER_UNAVAILABLE', "We couldn't reach mobile money just now. Please try again in a moment.");
      }
    }

    let payment = await paymentRepository.create({
      order_id: order._id,
      customer_id: order.customer_id,
      amount_rwf: amount,
      method,
      provider,
      status: 'processing',
      part,
      reference: generateReference(provider),
    });

    if (simulate === 'fail') {
      payment = await paymentRepository.update(payment._id, {
        status: 'failed',
        failure_reason: 'Payment was declined by the provider.',
      });
      return { paymentStatus: 'failed', payment };
    }

    payment = await paymentRepository.update(payment._id, {
      status: 'successful',
      paid_at: new Date(),
    });

    // Hold the money on the platform account. The first payment also
    // snapshots the commission/payout split for the whole order.
    if (part === 'balance') {
      await settlementService.onBalancePaid(order, amount, { reference: payment.reference });
    } else {
      await settlementService.onPaymentSuccess(order, { amountRwf: part === 'deposit' ? amount : null });
      // An agreed special delivery is confirmed once its order is paid.
      if (order.special_delivery_request_id) {
        await specialDeliveryService
          .onOrderPaid(order)
          .catch((error) => console.error('[special-delivery] could not confirm:', error.message));
      }
    }

    return { paymentStatus: 'paid', payment, amount };
  }

  /**
   * The basket's checkout: reads the request, checks the cart and the
   * seller, prices the order (food, products and delivery), creates it and
   * charges it. Validation order matters: the first problem found is the one
   * the customer sees.
   */
  async checkout(customerId, body) {
    const request = this.#parseCheckout(body);
    const { isPickup, deliveryLocation, paymentMethod, paymentDetails, simulate, orderType } = request;
    let { scheduledFor } = request;
    let specialText = '';

    // One basket, one order: the seller's dishes and its store products
    // together. `service` picks the basket (food unless the app says grocery).
    const service = parseSellerService(body?.service);
    const { entries, productEntries, vendorId } = await this.#checkoutCart(customerId, service);
    const vendor = await this.#checkoutVendor(vendorId, service, orderType);
    if (orderType === 'preorder') ({ scheduledFor, specialText } = preorderSpecial(vendor));

    const items = entries.map((entry) => ({
      item_type: 'menu',
      menu_item_id: entry.menu_item_id._id,
      name: entry.menu_item_id.name,
      price_rwf: entry.menu_item_id.price_rwf,
      quantity: entry.quantity,
      subtotal_rwf: entry.menu_item_id.price_rwf * entry.quantity,
      image_url: entry.menu_item_id.image_url || '',
    }));
    // Store products: priced now for the kitchen's rules; their stock is taken
    // just before the order is created (storeStock.reserve).
    if (productEntries.length) await moduleService.assertActive(vendor._id, 'store', { audience: 'public' });
    const catalog = require('./marketCatalogService');
    const wantedProducts = [];
    for (const entry of productEntries) {
      // What the customer typed in, checked again against the product as it is now.
      const typed = entry.customization instanceof Map ? Object.fromEntries(entry.customization) : entry.customization;
      const customization = (entry.product_id.customizations || []).length || (typed && Object.keys(typed).length) ? await catalog.checkCustomization(entry.product_id, typed) : {};
      wantedProducts.push({
        product_id: entry.product_id._id,
        variant_id: entry.variant_key && entry.variant_key !== 'none' ? entry.variant_key : null,
        quantity: entry.quantity,
        substitution: entry.substitution || 'similar',
        ...(Object.keys(customization).length ? { customization } : {}),
      });
    }
    const productPreview = productEntries.map((entry) => {
      const variant = entry.variant_key && entry.variant_key !== 'none' ? (entry.product_id.variants || []).find((v) => String(v._id) === entry.variant_key) : null;
      // The price right now (a promotional price while its promotion is on), as storeStock.reserve charges it.
      return storeStock.sellingPrice(entry.product_id, variant).price_rwf * entry.quantity;
    });

    const subtotal = items.reduce((sum, item) => sum + item.subtotal_rwf, 0) + productPreview.reduce((sum, n) => sum + n, 0);
    // Preparation time of this order: its slowest dish (each dish has its own time).
    const prepMinutes = orderPrepMinutes(entries.map((entry) => entry.menu_item_id), vendor);
    // Type rules: advance-only kitchens, notice, minimum order, basket size
    // and daily capacity (config/vendorTypes.js RULES).
    await vendorOrderingService.assertOrderAllowed(vendor, {
      orderType,
      scheduledFor,
      subtotal,
      itemCount: items.reduce((sum, item) => sum + item.quantity, 0) + wantedProducts.reduce((sum, item) => sum + item.quantity, 0),
    });
    // Delivery is priced by road distance from the kitchen to the drop-off and
    // charged on top of the food; the rider receives it in full. Pickup is free.
    // Beyond the platform delivery range a nationwide kitchen brings the food
    // itself for its own travel fee ('vendor_delivery'); other kitchens can't.
    const quote = isPickup
      ? { fulfillment: 'pickup', delivery_fee_rwf: 0, distance_km: null, distance_source: null, duration_minutes: 0 }
      : deliveryPricingService.assertDeliverable(await deliveryPricingService.quote(vendor, deliveryLocation));
    const kitchenBrings = quote.fulfillment === 'vendor_delivery';
    if (kitchenBrings) assertFarOrderTiming(vendor, quote, { orderType, scheduledFor, prepMinutes });

    // Pickup and kitchen-delivered orders are completed with the customer's code.
    const usesCode = isPickup || kitchenBrings;
    const fee = quote.delivery_fee_rwf;
    const total = subtotal + fee;
    const etaMinutes = prepMinutes + (isPickup ? 0 : quote.duration_minutes ?? 15);
    const now = new Date();

    // Store products: take their stock now (never oversold), then one order holds everything.
    const productLines = wantedProducts.length ? await storeStock.reserve(vendor._id, wantedProducts) : [];
    const orderedSubtotal = items.reduce((sum, item) => sum + item.subtotal_rwf, 0) + productLines.reduce((sum, line) => sum + line.subtotal_rwf, 0);
    if (orderedSubtotal !== subtotal) {
      await storeStock.release(productLines);
      throw ApiError.conflict('A price in your cart just changed. Check your cart and try again.', 'CART_PRICE_CHANGED');
    }
    // Each dish goes to the department that prepares it (one ticket each); store products to the store ticket.
    const orderNumber = generateOrderNumber();
    const split = await ticketService.buildTickets(vendor._id, [...items, ...productLines], orderNumber);
    const hostReferral = await referralService.resolveForOrder(customerId, vendor._id, body.referral_code);
    let order;
    try {
      order = await orderRepository.create({
        order_number: orderNumber,
        customer_id: customerId,
        vendor_id: vendor._id,
        ...(hostReferral ? { host_referral: hostReferral } : {}),
        items: split.items,
        tickets: split.tickets,
        subtotal_rwf: subtotal,
        delivery_fee_rwf: fee,
        delivery_distance_km: quote.distance_km,
        delivery_distance_source: quote.distance_source,
        // The approved route and prices, kept so the fee never changes later.
        delivery_pricing: deliveryPricingService.pricingRecord(quote),
        total_rwf: total,
        fulfillment: quote.fulfillment,
        // Pickup orders get their code at once (like a delivery code), so the
        // customer can see it from the start; the kitchen accepts it once ready.
        ...(usesCode
          ? { pickup_code: newHandoverCode(), pickup_code_sent_at: now, pickup_code_attempts: 0 }
          : {}),
        delivery_location: deliveryLocation,
        payment_method: paymentMethod,
        payment_details: paymentDetails,
        payment_status: 'pending',
        order_type: orderType,
        service: serviceOf(vendor.vendor_type),
        scheduled_for: scheduledFor,
        special_text: specialText,
        status: 'placed',
        status_history: [
          {
            status: 'placed',
            at: now,
            note: `Order placed (${orders.orderTypeLabels[orderType] || 'Order now'}${isPickup ? ', customer pickup' : kitchenBrings ? ', delivered by the kitchen' : ''})`,
          },
        ],
        eta_minutes: orderType === 'immediate' ? etaMinutes : null,
        prep_minutes: prepMinutes,
        estimated_delivery_at:
          orderType === 'immediate'
            ? new Date(now.getTime() + etaMinutes * 60 * 1000)
            : scheduledFor,
      });
    } catch (error) {
      // No order: the products taken for it go back.
      await storeStock.release(productLines);
      throw error;
    }
    await referralService.attachRedemption(order);

    const { updatedOrder, payment } = await this.#payAndAnnounce(order, { vendor, paymentMethod, simulate });

    // Products sold: their stock history.
    if (productLines.length) await storeStock.logMovements(vendor._id, order.items || productLines, { reason: 'order', sign: -1, order, note: 'Sold' });

    // Only this basket: the other service's basket stays.
    await cartRepository.clear(customerId, service);

    return serializeDetail({ ...order, ...updatedOrder }, vendor, payment);
  }

  /**
   * Checkout step 1: the request itself. Pickup needs no address (only the
   * customer's note is kept). Payment is checked before anything else is
   * looked up: no order without a way to really pay.
   */
  #parseCheckout(body) {
    const fulfillment = parseFulfillment(body?.fulfillment);
    const isPickup = fulfillment === 'pickup';
    const deliveryLocation = isPickup
      ? { note: cleanText(body?.delivery_location?.note, NOTE_MAX_LENGTH) }
      : parseDeliveryLocation(body?.delivery_location);
    const paymentMethod = parsePaymentMethod(body?.payment_method);
    const paymentDetails = parsePaymentDetails(paymentMethod, body?.payment_details);
    assertPaymentsAvailable(paymentMethod);
    const simulate = body?.payment_simulate;
    const orderType = parseOrderType(body?.order_type);
    // The kitchen type sets the real notice / days-ahead window (checked
    // later, once the kitchen is known); this only rejects past or absurd slots.
    const scheduledFor =
      orderType === 'scheduled' ? parseScheduledFor(body?.scheduled_for, { minLeadMinutes: 0, maxDaysAhead: 366 }) : null;
    return { isPickup, deliveryLocation, paymentMethod, paymentDetails, simulate, orderType, scheduledFor };
  }

  /** Checkout step 2: the basket's lines, all available and all from one seller. */
  async #checkoutCart(customerId, service) {
    const cartLines = await cartRepository.list(customerId, service);
    const entries = cartLines.filter((entry) => entry.item_type !== 'product' && entry.menu_item_id);
    const productEntries = cartLines.filter((entry) => entry.item_type === 'product' && entry.product_id);
    if (entries.length === 0 && productEntries.length === 0) {
      throw new ApiError(400, 'CART_EMPTY', 'Your cart is empty.');
    }

    const unavailable = entries
      .filter((entry) => !entry.menu_item_id.is_available)
      .map((entry) => entry.menu_item_id.name);
    if (unavailable.length > 0) {
      throw ApiError.conflict(
        `These items are no longer available: ${unavailable.join(', ')}.`,
        'CART_ITEM_UNAVAILABLE'
      );
    }

    const vendorIds = [...new Set([
      ...entries.map((entry) => String(entry.menu_item_id.vendor_id)),
      ...productEntries.map((entry) => String(entry.product_id.vendor_id)),
    ])];
    if (vendorIds.length > 1) {
      throw ApiError.conflict(
        'Checkout supports one kitchen at a time. Your cart has items from multiple kitchens.',
        'CART_VENDOR_CONFLICT'
      );
    }
    return { entries, productEntries, vendorId: vendorIds[0] };
  }

  /**
   * Checkout step 3: the seller takes orders. Immediate orders need the
   * kitchen open right now; scheduled orders and pre-orders are for later,
   * when the vendor will have opened again.
   */
  async #checkoutVendor(vendorId, service, orderType) {
    const vendor = await vendorRepository.findById(vendorId);
    if (!vendor || !vendor.is_active) {
      throw ApiError.conflict(`This ${service === 'grocery' ? 'shop' : 'kitchen'} is currently closed.`, 'VENDOR_UNAVAILABLE');
    }
    if (orderType === 'immediate' && !isVendorLive(vendor)) {
      throw ApiError.conflict(
        'This kitchen is closed right now. Schedule your order for later instead.',
        'VENDOR_CLOSED'
      );
    }
    return vendor;
  }

  /**
   * An order just got paid (now, or when the provider confirmed): the kitchen
   * hears about it, nearby delivery workers are offered it, and the customer
   * gets their pickup / handover code.
   */
  async #announcePaid(order, vendor) {
    runInBackground('orderService: newOrder', orderNotifications.newOrder(order));
    // Every paid order gets its invoice (already paid online), before the
    // customer is answered: the order screens and the kitchen read it at once.
    await invoiceService.ensureForOrder(order._id).catch((error) =>
      console.error(`[invoice] could not create the invoice of ${order?.order_number}:`, error.message)
    );
    // Its delivery is linked before the customer is answered (see #offerToDrivers).
    await this.#offerToDrivers(order);
    // Store products in it: whoever handles store orders hears about it (alert + the dashboard's ring).
    const storeLines = (order.items || []).filter((i) => i.item_type === 'product');
    if (storeLines.length) {
      await alertService.emit(order.vendor_id, 'store', {
        title: `New store order: ${order.order_number}`,
        body: storeLines.map((i) => `${i.quantity}× ${i.name}`).join(', ').slice(0, 200),
        link: '/vendor-dashboard/store?tab=orders',
        permission: 'picking.view_tasks',
      });
    }
    // A big event: whoever handles event orders hears about it (the admins always do).
    if (order.event?.guests) {
      await alertService.emit(order.vendor_id, 'events', {
        title: `New big event: ${order.event.guests} guests`,
        body: `${order.event.package_name || 'Event'} · ${kigaliDateTime(order.scheduled_for)} · ${order.order_number}`,
        link: '/vendor-dashboard/bookings',
        permission: 'events.orders',
      });
    }
    if (!order.pickup_code) return;
    notificationService
      .notifyPickupCode(order.customer_id, {
        orderNumber: order.order_number,
        code: order.pickup_code,
        orderId: order._id,
        vendorName: vendor?.name || '',
        address: [vendor?.address, vendor?.neighborhood].filter(Boolean).join(', '),
        ready: false,
        kitchenBrings: isKitchenDelivered(order),
      })
      .catch((error) => console.error('[pickup] could not send pickup code:', error.message));
  }

  /**
   * Paypack reported on a payment (webhook or checkPayment). Safe to call
   * repeatedly: only a payment still processing changes, once.
   */
  async settleProviderPayment(providerReference, status) {
    if (status === 'processing') return null;
    const payment = await Payment.findOneAndUpdate(
      { provider_reference: providerReference, status: 'processing' },
      status === 'successful'
        ? { $set: { status: 'successful', paid_at: new Date() } }
        : { $set: { status: 'failed', failure_reason: 'The payment was not approved on the phone.' } },
      { returnDocument: 'after' }
    );
    if (!payment || payment.status !== 'successful') return payment;

    const order = await orderRepository.findById(payment.order_id);
    const vendor = await vendorRepository.findById(order.vendor_id);
    if (payment.part === 'balance') {
      await settlementService.onBalancePaid(order, payment.amount_rwf, { reference: payment.reference });
      await this.#afterBalancePaid(order, payment.amount_rwf, vendor);
      return payment;
    }
    await settlementService.onPaymentSuccess(order, { amountRwf: payment.part === 'deposit' ? payment.amount_rwf : null });
    const updated = await orderRepository.update(order._id, {
      payment_status: 'paid',
      ...(payment.part === 'deposit' ? { amount_paid_rwf: payment.amount_rwf } : {}),
    });
    await this.#announcePaid({ ...order, ...updated }, vendor);
    return payment;
  }

  /**
   * The customer's app asks how the payment is going; when Paypack's webhook
   * is late, the status is asked from Paypack directly.
   */
  async checkPayment(customerId, orderId) {
    const order = await this.#loadOrder(customerId, orderId);
    const latest = await paymentRepository.findLatestByOrder(order._id);
    if (latest?.status === 'processing' && latest.provider === 'paypack' && latest.provider_reference) {
      try {
        await this.settleProviderPayment(latest.provider_reference, await paypackService.transactionStatus(latest.provider_reference));
      } catch (error) {
        console.error('[payments] Paypack status check failed:', error.message);
      }
    }
    return this.getDetail(customerId, orderId);
  }

  /**
   * After an order is created: charge it, then tell the kitchen (paid orders
   * only), offer it to delivery workers, send a pickup / handover code, and
   * let the admins know. Shared by the basket checkout and big-event orders.
   */
  async #payAndAnnounce(order, { vendor, paymentMethod, simulate }) {
    const total = order.total_rwf;
    // Two-part orders (big events) take the deposit now, the balance later.
    const twoPart = order.deposit?.deposit_rwf != null;
    const { paymentStatus, payment, amount } = await this.#initiatePayment(
      order,
      paymentMethod,
      simulate,
      { part: twoPart ? 'deposit' : 'full' }
    );

    const updatedOrder = await orderRepository.update(order._id, {
      payment_status: paymentStatus,
      ...(twoPart && paymentStatus === 'paid' ? { amount_paid_rwf: amount } : {}),
    });
    // The kitchen only hears about orders that are paid for; nearby delivery
    // workers are offered the order at the same moment.
    if (paymentStatus === 'paid') await this.#announcePaid({ ...order, ...updatedOrder }, vendor);

    runInBackground('orderService: notifyAdmin', notificationService
      .notifyAdmin({
        type: 'order_placed',
        title: 'New order placed',
        body: `${order.order_number} · ${Number(total).toLocaleString()} RWF at ${vendor.name || 'a vendor'}.`,
        orderId: order._id,
        link: `/admin-dashboard/orders?order=${order._id}`,
        data: {
          order_id: String(order._id),
          order_number: order.order_number,
          vendor_name: vendor.name || null,
          total_rwf: total,
          payment_status: paymentStatus,
          order_type: order.order_type,
          scheduled_for: order.scheduled_for ? new Date(order.scheduled_for).toISOString() : null,
        },
      }));

    if (paymentStatus === 'failed') {
      runInBackground('orderService: notifyAdmin', notificationService
        .notifyAdmin({
          type: 'payment_failed',
          title: 'Payment failed',
          body: `Payment for ${order.order_number} (${Number(total).toLocaleString()} RWF) did not go through.`,
          orderId: order._id,
          link: `/admin-dashboard/payments`,
          data: {
            order_id: String(order._id),
            order_number: order.order_number,
            total_rwf: total,
          },
        }));
    }

    return { updatedOrder, payment };
  }

  /**
   * Big events: the kitchen, its offer and the price for the customer's
   * choices (guests, delivery or pick-up, and where the event is). Delivery
   * is priced by the platform (bigEventDeliveryService): starting fee + road
   * meters × rate, inside the kitchen's coverage and up to the automatic
   * ceiling. Otherwise `delivery.status` is 'negotiation_required' and the
   * fee comes from an accepted special delivery quotation
   * (`agreement`, when the caller passes one), never from the client.
   */
  async #priceEvent(body = {}, { requireLocation = true, agreement = null } = {}) {
    const { guests, pickup, packageId: chosen } = parseEventOrder(body);
    if (!mongoose.isValidObjectId(body.vendor_id)) {
      throw ApiError.badRequest('vendor_id must be a valid id.', { vendor_id: 'expected a valid id' });
    }
    const vendor = await vendorRepository.findActiveById(body.vendor_id);
    if (!vendor) throw ApiError.notFound('Kitchen not found.', 'VENDOR_NOT_FOUND');
    // New quotes and bookings need the Big events module (booked events carry on either way).
    await moduleService.assertActive(vendor._id, 'big_events', { audience: 'public' });
    const offer = eventPackageFor(vendor);
    // The kitchen's packages for these guests (cheapest first), or all of them.
    const packages = (serializeEventOffer(vendor, guests) ?? serializeEventOffer(vendor))?.packages ?? [];
    // No choice yet: the cheapest package for these guests.
    const packageId = chosen || packages[0]?.id || null;

    let deliveryLocation;
    let delivery = null;
    if (pickup) {
      deliveryLocation = { note: cleanText(body.delivery_location?.note, NOTE_MAX_LENGTH) };
    } else if (agreement) {
      // The agreed special delivery: its destination, its locked fee.
      const { request, quotation } = agreement;
      const note = cleanText(body.delivery_location?.note, NOTE_MAX_LENGTH);
      deliveryLocation = { ...request.delivery_location, note: note || request.delivery_location.note || '' };
      delivery = {
        status: 'negotiated',
        fee_rwf: request.agreed_fee_rwf,
        distance_m: request.route?.distance_m ?? null,
        distance_source: request.route?.distance_source ?? null,
        record: {
          mode: 'negotiated',
          fee_rwf: request.agreed_fee_rwf,
          distance_m: request.route?.distance_m ?? null,
          distance_source: request.route?.distance_source ?? null,
          auto_ceiling_rwf: request.auto_ceiling_rwf ?? null,
          formula_fee_rwf: request.calculated_fee_rwf ?? null,
          in_coverage: !(request.trigger_reasons || []).includes('outside_coverage'),
          destination_district: request.destination_district ?? null,
          special_delivery_reference: request.reference,
          quotation_id: quotation._id,
          quotation_reference: quotation.reference,
          pickup: request.pickup,
          dropoff: { latitude: request.delivery_location.latitude, longitude: request.delivery_location.longitude },
          priced_at: new Date(),
        },
      };
    } else if (!requireLocation && body.delivery_location?.latitude == null) {
      // Quote before the customer has pinned the event: food price only.
      deliveryLocation = null;
      delivery = { status: vendor.delivery_coverage?.big_event_enabled ? 'pending_location' : 'unavailable', fee_rwf: null };
    } else {
      // A quote only needs the pin; the order also needs the written address.
      const location = body.delivery_location || {};
      deliveryLocation = parseDeliveryLocation(
        requireLocation ? location : { ...location, address: location.address || 'Event venue' }
      );
      delivery = await bigEventDeliveryService.priceFor(vendor, deliveryLocation);
      if (delivery.status === 'automatic') delivery.record = bigEventDeliveryService.automaticRecord(delivery);
    }
    const price = priceEventOrder(offer, guests, {
      packageId,
      pickup,
      deliveryFeeRwf: delivery && ['automatic', 'negotiated'].includes(delivery.status) ? delivery.fee_rwf : null,
    });
    const route = delivery?.distance_m != null ? { distance_km: delivery.distance_m / 1000, source: delivery.distance_source } : null;
    return { vendor, offer, packages, guests, pickup, deliveryLocation, route, price, delivery };
  }

  /**
   * Big events: the kitchen's offer and the exact price before paying (no
   * order is created). Without the event's location a delivery quote has the
   * food price only (`delivery_fee_rwf` null).
   */
  async eventQuote(body = {}) {
    const { vendor, offer, packages, pickup, route, price, delivery } = await this.#priceEvent(body, { requireLocation: false });
    const { package: pkg, ...amounts } = price;
    const { record: _record, pickup: _pickup, dropoff: _dropoff, ...deliveryInfo } = delivery || {};
    return {
      vendor: {
        id: String(vendor._id),
        name: vendor.name,
        neighborhood: vendor.neighborhood || null,
        address: vendor.address || null,
        avatar_url: vendor.profile_image_url || null,
      },
      // The package priced, the kitchen's other packages to switch to, and
      // the shared delivery fee.
      offer: {
        package: pkg,
        packages: packages.map(({ id, name, description, min_guests, max_guests, from_price_per_plate_rwf }) => ({
          id,
          name,
          description,
          min_guests,
          max_guests,
          from_price_per_plate_rwf,
        })),
        delivery_details: offer.delivery_details,
        delivers: Boolean(vendor.delivery_coverage?.big_event_enabled),
      },
      // Big-event delivery: 'automatic' (fee_rwf is the platform's price),
      // 'negotiation_required' (request a special delivery), 'unavailable'
      // (pick-up only) or 'pending_location' (pin the event first).
      delivery: pickup ? null : deliveryInfo,
      quote: {
        ...amounts,
        package_id: pkg.id,
        fulfillment: pickup ? 'pickup' : 'vendor_delivery',
        distance_km: route ? Math.round(route.distance_km * 10) / 10 : null,
        distance_source: route?.source ?? null,
        min_lead_hours: EVENT_ORDER.min_lead_hours,
        // Paid in two parts: this much now, the rest a day before the event.
        deposit_percent: EVENT_ORDER.deposit_percent,
        balance_due_hours_before: EVENT_ORDER.balance_due_hours_before,
        deposit_rwf: depositPlan(price.total_rwf, Date.now()).deposit_rwf,
        balance_rwf: depositPlan(price.total_rwf, Date.now()).balance_rwf,
      },
    };
  }

  /**
   * Big events: the customer orders the kitchen's event plate for their
   * guests, for a date and time at least a day away. The kitchen brings it
   * (and keeps its delivery fee) or the customer picks it up; either way the
   * kitchen finishes the order with the customer's code, like other orders it
   * hands over itself. Payment, the kitchen's orders and payouts work as for
   * any order.
   */
  async eventCheckout(customerId, body = {}) {
    const paymentMethod = parsePaymentMethod(body.payment_method);
    const paymentDetails = parsePaymentDetails(paymentMethod, body.payment_details);
    assertPaymentsAvailable(paymentMethod);

    const eventAt = parseScheduledFor(body.event_at, { minLeadMinutes: 0, maxDaysAhead: EVENT_ORDER.max_days_ahead });
    if (eventAt.getTime() < Date.now() + EVENT_ORDER.min_lead_hours * 60 * 60 * 1000) {
      throw ApiError.badRequest(
        `Big events must be booked at least ${EVENT_ORDER.min_lead_hours / 24} days ahead, so the kitchen can prepare and you have time to pay the balance. Pick a later date.`,
        { event_at: `expected at least ${EVENT_ORDER.min_lead_hours} hours from now` }
      );
    }

    // Delivery with an agreed special delivery: the accepted quotation's fee,
    // claimed for this order so it can't be used twice.
    const orderId = new mongoose.Types.ObjectId();
    const usesAgreement = body.fulfillment === 'delivery' && body.special_delivery_request_id;
    const agreement = usesAgreement
      ? await specialDeliveryService.claimForOrder(customerId, body.special_delivery_request_id, body.vendor_id, orderId)
      : null;
    try {
      return await this.#placeEventOrder(customerId, body, { eventAt, orderId, agreement, paymentMethod, paymentDetails });
    } catch (error) {
      if (agreement) await specialDeliveryService.releaseClaim(agreement.request._id, orderId).catch(() => null);
      throw error;
    }
  }

  async #placeEventOrder(customerId, body, { eventAt, orderId, agreement, paymentMethod, paymentDetails }) {
    const { vendor, offer, guests, pickup, deliveryLocation, route, price, delivery } = await this.#priceEvent(body, { agreement });
    if (!pickup && delivery?.status === 'unavailable') {
      throw new ApiError(409, 'BIG_EVENT_DELIVERY_UNAVAILABLE', delivery.message);
    }
    if (!pickup && delivery?.status === 'negotiation_required') {
      throw new ApiError(409, 'SPECIAL_DELIVERY_REQUIRED', delivery.message, {
        reasons: delivery.reasons,
        reason_messages: delivery.reason_messages,
      });
    }
    const pkg = price.package;
    const note = cleanText(body.note, NOTE_MAX_LENGTH);
    if (note) deliveryLocation.note = [deliveryLocation.note, note].filter(Boolean).join(' | ');

    const fulfillment = pickup ? 'pickup' : 'vendor_delivery';
    const menuSummary = pkg.menu.join(', ');
    // Half now, the rest a day before the event.
    const plan = depositPlan(price.total_rwf, eventAt);
    const now = new Date();
    const eventNumber = generateOrderNumber();
    const hostReferral = await referralService.resolveForOrder(customerId, vendor._id, body.referral_code);
    // The event plate is the kitchen's own ticket.
    const eventSplit = await ticketService.buildTickets(
      vendor._id,
      [
        {
          menu_item_id: null,
          name: `${pkg.name}${menuSummary ? ` (${menuSummary})` : ''}`.slice(0, 200),
          price_rwf: price.price_per_plate_rwf,
          quantity: guests,
          subtotal_rwf: price.food_total_rwf,
        },
      ],
      eventNumber
    );
    const order = await orderRepository.create({
      _id: orderId,
      order_number: eventNumber,
      ...(hostReferral ? { host_referral: hostReferral } : {}),
      source: 'event',
      tickets: eventSplit.tickets,
      customer_id: customerId,
      vendor_id: vendor._id,
      // How the delivery fee was set (platform formula or agreed quotation),
      // kept apart from the food subtotal and fixed from now on.
      big_event_delivery: pickup ? null : delivery?.record ?? null,
      special_delivery_request_id: !pickup && agreement ? agreement.request._id : null,
      items: eventSplit.items,
      event: {
        package_id: pkg.id,
        package_name: pkg.name,
        guests,
        price_per_plate_rwf: price.price_per_plate_rwf,
        menu: pkg.menu,
        portion: pkg.portion,
        service_style_label: pkg.service_style_label,
        service_details: pkg.service_details,
        delivery_details: pickup ? '' : offer.delivery_details,
      },
      subtotal_rwf: price.food_total_rwf,
      delivery_fee_rwf: price.delivery_fee_rwf,
      delivery_distance_km: route?.distance_km ?? null,
      delivery_distance_source: route?.source ?? null,
      total_rwf: price.total_rwf,
      deposit: { ...plan, balance_paid_at: null, reminders_sent: [] },
      fulfillment,
      // Completed with the customer's code at handover (collection or
      // delivery). The code is only created once the balance is paid.
      pickup_code_attempts: 0,
      delivery_location: deliveryLocation,
      payment_method: paymentMethod,
      payment_details: paymentDetails,
      payment_status: 'pending',
      order_type: 'scheduled',
      scheduled_for: eventAt,
      status: 'placed',
      status_history: [
        {
          status: 'placed',
          at: now,
          note: `Big event order: ${pkg.name} for ${guests} guests (${pickup ? 'customer pickup' : 'delivered by the kitchen'})`,
        },
      ],
      eta_minutes: null,
      estimated_delivery_at: eventAt,
    });
    await referralService.attachRedemption(order);

    // No code with the deposit: it comes with the balance (payBalance).
    const { updatedOrder, payment } = await this.#payAndAnnounce(order, { vendor, paymentMethod, simulate: body.payment_simulate });
    return serializeDetail({ ...order, ...updatedOrder }, vendor, payment);
  }

  /** The customer's orders, newest first, with refunds and their own reviews. Paged. */
  async list(customerId, query) {
    if (query.status && !orders.statuses.includes(query.status)) {
      throw ApiError.badRequest('status filter is invalid.', {
        status: `expected one of: ${orders.statuses.join(', ')}`,
      });
    }

    const parsePositiveInt = (value, fallback) => {
      const parsed = Number(value);
      return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
    };

    const limit = Math.min(
      parsePositiveInt(query.limit, config.limits.ordersDefault),
      config.limits.ordersMax
    );
    const page = parsePositiveInt(query.page, 1);
    const offset = (page - 1) * limit;

    const { orders: list, total } = await orderRepository.listByCustomer(customerId, {
      status: query.status,
      // Optional: one service's orders (food or grocery); every order otherwise.
      service: query.service ? parseSellerService(query.service) : null,
      limit,
      offset,
    });

    const refunds = new Map(
      (await refundRepository.listByOrders(list.map((order) => order._id))).map((refund) => [
        String(refund.order_id),
        serializeRefund(refund),
      ])
    );
    // The customer's own ratings of the delivered orders on this page (POST /orders/:id/review).
    const delivered = list.filter((order) => order.status === 'delivered').map((order) => order._id);
    const reviews = new Map(
      (delivered.length ? await Feedback.find({ order_id: { $in: delivered } }).select('order_id rating comment').lean() : [])
        .map((f) => [String(f.order_id), { rating: f.rating, comment: f.comment || '' }])
    );
    const detailed = await Promise.all(
      list.map(async (order) => {
        const { vendor, payment, delivery } = await this.#loadWithVendor(order);
        const detail = serializeDetail(order, vendor, payment, delivery, refunds.get(String(order._id)) || null);
        return { ...detail, my_review: order.status === 'delivered' ? reviews.get(String(order._id)) || null : null };
      })
    );

    return {
      orders: detailed,
      meta: { limit, page, offset, total, status: query.status || null },
    };
  }

  /**
   * Makes sure a delivery whose food is ready has a code sent to the customer
   * (deliveries from before codes were emailed, or that raced it).
   */
  async #ensureDeliveryCodeNotification(order, delivery) {
    if (!delivery || delivery.otp_verified_at || !isKitchenReady(delivery)) return;
    if (CLOSED_DELIVERY_STATUSES.includes(delivery.status)) return;
    try {
      await deliveryCodeService.issueIfMissing(delivery);
    } catch (error) {
      console.log(`[order] could not issue the delivery code: ${error?.message}`);
    }
  }

  /** The customer asks for their delivery code again (sent to their verified email). */
  async resendDeliveryCode(customerId, orderId) {
    await this.#loadOrder(customerId, orderId);
    return deliveryCodeService.resend(customerId, orderId);
  }

  /** One order in full; also makes sure a ready delivery's code was sent. */
  async getDetail(customerId, orderId) {
    const order = await this.#withPickupCode(await this.#loadOrder(customerId, orderId));
    const { vendor, payment, delivery } = await this.#loadWithVendor(order);
    await this.#ensureDeliveryCodeNotification(order, delivery);
    const detail = serializeDetail(order, vendor, payment, delivery, await refundService.forOrder(order._id));
    // The customer's own rating of this order, once given (POST /orders/:id/review).
    const review = order.status === 'delivered' ? await Feedback.findOne({ order_id: order._id }).select('rating comment').lean() : null;
    return { ...detail, my_review: review ? { rating: review.rating, comment: review.comment || '' } : null };
  }

  /** The customer answers the kitchen about a dish it can't make. */
  async respondToIssue(customerId, orderId, issueId, body = {}) {
    const order = await this.#loadOrder(customerId, orderId);
    // (Required here: customerIssueService itself requires this file.)
    await require('./kitchen/customerIssueService').respond(order, issueId, body?.choice, { customerId });
    return this.getDetail(customerId, orderId);
  }

  /**
   * The customer takes a dish off or has fewer: now if its department hasn't
   * started it, otherwise the department answers (orderChangeService).
   */
  async changeItem(customerId, orderId, body = {}) {
    const order = await ticketService.ensureTickets(await this.#loadOrder(customerId, orderId));
    const customer = await Customer.findById(customerId).select('name').lean();
    const actor = { type: 'customer', id: String(customerId), name: customer?.name || 'Customer' };
    const { result, refund_rwf: refund } = await orderChangeService.fromCustomer(order, body, actor);
    // The usual order detail, plus what happened: changed now, or asked the kitchen.
    return { ...(await this.getDetail(customerId, orderId)), change_result: { result, refund_rwf: refund } };
  }

  /** The customer's own pickup code, shown from placement until the food is collected. */
  async #withPickupCode(order) {
    if (!usesHandoverCode(order) || PICKUP_CODE_HIDDEN.includes(order.status)) return order;
    return { ...order, pickup_code: await orderRepository.findPickupCode(order._id) };
  }

  /** The customer gives the mobile money number their refund goes to. */
  async changeRefundDestination(customerId, orderId, body) {
    await this.#loadOrder(customerId, orderId);
    return refundService.changeDestination(customerId, orderId, body);
  }

  async listRefunds(customerId) {
    return refundService.listForCustomer(customerId);
  }

  /** The tracking screen, plus refund, the kitchen's own courier and the packing station. */
  async track(customerId, orderId) {
    const order = await this.#withPickupCode(await this.#loadOrder(customerId, orderId));
    const { vendor, payment, delivery } = await this.#loadWithVendor(order);
    await this.#ensureDeliveryCodeNotification(order, delivery);
    const packing = await PackingTask.findOne({ order_id: order._id, kind: { $in: ['delivery', 'pickup'] }, status: { $ne: 'cancelled' } }).select('status packed_at').lean();
    return {
      ...serializeTracking(order, vendor, payment, delivery),
      refund: await refundService.forOrder(order._id),
      // The kitchen's own courier (orders it delivers itself), and the packing station.
      kitchen_courier: order.kitchen_courier ? { name: order.kitchen_courier.name, status: order.kitchen_courier.status === 'on_the_way' ? 'in_transit' : order.kitchen_courier.status, updated_at: order.kitchen_courier.updated_at } : null,
      packing: packing ? { status: packing.status, packed_at: packing.packed_at } : null,
    };
  }

  /* ------------------------- pickup -> delivery switch ------------------------- */

  /** Checks a pickup order can still become a delivery and returns it with its kitchen. */
  async #switchable(customerId, orderId) {
    const order = await this.#loadOrder(customerId, orderId);
    if (order.fulfillment !== 'pickup') {
      throw ApiError.conflict('This order is already being delivered.', 'ALREADY_DELIVERY');
    }
    if (!SWITCHABLE_STATUSES.includes(order.status)) {
      throw ApiError.conflict(
        order.status === 'cancelled' ? 'This order was cancelled.' : 'This order was already collected.',
        'ORDER_NOT_SWITCHABLE'
      );
    }
    const vendor = await vendorRepository.findById(order.vendor_id);
    if (!vendor) throw ApiError.notFound('Kitchen not found.', 'VENDOR_NOT_FOUND');
    if (vendor.delivery_available === false) {
      throw ApiError.conflict(`${vendor.name} doesn't offer delivery, so this order can only be collected.`, 'DELIVERY_NOT_AVAILABLE');
    }
    return { order, vendor };
  }

  /** Switching to delivery uses platform delivery workers, so the address must be within their range. */
  #platformQuote(quote) {
    if (quote.fulfillment !== 'delivery') {
      throw ApiError.conflict(
        `This address is about ${Math.round(quote.distance_km)} km from the kitchen, beyond the ${quote.platform_max_km} km delivery workers cover. Collect the order, or contact the kitchen.`,
        'OUT_OF_DELIVERY_RANGE'
      );
    }
    return quote;
  }

  /**
   * The delivery fee for switching a pickup order to delivery to this
   * address (shown before the customer pays). Body: { delivery_location }.
   */
  async quoteSwitchToDelivery(customerId, orderId, body = {}) {
    const { order, vendor } = await this.#switchable(customerId, orderId);
    const deliveryLocation = parseDeliveryLocation(body.delivery_location);
    const quote = this.#platformQuote(await deliveryPricingService.quote(vendor, deliveryLocation));
    return {
      order_id: String(order._id),
      delivery_fee_rwf: quote.delivery_fee_rwf,
      distance_km: quote.distance_km,
      duration_minutes: quote.duration_minutes,
      new_total_rwf: Number(order.total_rwf) + quote.delivery_fee_rwf,
      // Paid orders pay just the fee now; unpaid ones pay the new total when they pay.
      pay_now_rwf: order.payment_status === 'paid' ? quote.delivery_fee_rwf : 0,
    };
  }

  /**
   * The customer chose pickup but now wants it delivered: they pay the
   * delivery fee for the new address, the pickup code is retired, and the
   * order is offered to nearby delivery workers (at once if the food is ready
   * or it's an immediate order; otherwise when the kitchen marks it ready).
   * Body: { delivery_location, payment_method, payment_details, payment_simulate }.
   */
  async switchToDelivery(customerId, orderId, body = {}) {
    const { order, vendor } = await this.#switchable(customerId, orderId);
    const deliveryLocation = parseDeliveryLocation(body.delivery_location);
    const quote = this.#platformQuote(await deliveryPricingService.quote(vendor, deliveryLocation));
    const fee = quote.delivery_fee_rwf;
    const now = new Date();
    const alreadyPaid = order.payment_status === 'paid';

    // Paid orders: charge the delivery fee first; nothing changes if it fails.
    let feePayment = null;
    if (alreadyPaid && fee > 0) {
      // A real provider confirms later, so the extra fee can't be charged in
      // this one step yet: refused rather than recorded as paid.
      if (!config.payments.simulated) {
        throw ApiError.conflict(
          "A paid pickup order can't be switched to delivery yet. Collect it, or ask the kitchen to cancel it and order again with delivery.",
          'SWITCH_NOT_AVAILABLE'
        );
      }
      assertPaymentsAvailable();
      const paymentMethod = parsePaymentMethod(body.payment_method);
      // Same payer checks as checkout (e.g. an MTN/Airtel number for Mobile Money).
      parsePaymentDetails(paymentMethod, body.payment_details);
      const provider = PROVIDERS[paymentMethod];
      feePayment = await paymentRepository.create({
        order_id: order._id,
        customer_id: order.customer_id,
        amount_rwf: fee,
        method: paymentMethod,
        provider,
        status: 'processing',
        reference: generateReference(provider),
      });
      if (body.payment_simulate === 'fail') {
        await paymentRepository.update(feePayment._id, {
          status: 'failed',
          failure_reason: 'Payment was declined by the provider.',
        });
        throw ApiError.badRequest('The delivery fee payment did not go through. Your order is still a pickup order.', {
          payment: 'declined',
        });
      }
      feePayment = await paymentRepository.update(feePayment._id, { status: 'successful', paid_at: now });
    }

    const switched = await orderRepository.switchPickupToDelivery(order._id, SWITCHABLE_STATUSES, {
      set: {
        delivery_location: deliveryLocation,
        delivery_fee_rwf: fee,
        delivery_distance_km: quote.distance_km,
        delivery_distance_source: quote.distance_source,
        delivery_pricing: deliveryPricingService.pricingRecord(quote),
      },
      inc: { total_rwf: fee },
      historyStatus: order.status,
      note: `Customer switched to delivery${fee ? ` (delivery fee ${fee.toLocaleString('en-US')} RWF${alreadyPaid ? ' paid' : ''})` : ''}`,
      at: now,
    });
    if (!switched) {
      // Collected or cancelled in the meantime: give the fee back.
      if (feePayment) await paymentRepository.update(feePayment._id, { status: 'refunded' });
      throw ApiError.conflict('This order was just collected or cancelled, so it can no longer be delivered.', 'ORDER_NOT_SWITCHABLE');
    }

    let current = switched;
    if (feePayment) {
      current = await settlementService.onDeliveryFeeAdded(switched, fee, { reference: feePayment.reference });
    }

    // Find a delivery worker: now if the food is ready or it's for now; scheduled orders wait for "ready".
    try {
      if (current.status === 'ready') await deliveryService.handleOrderReady(current);
      else if (alreadyPaid) await deliveryService.handleOrderPlaced(current);
    } catch (error) {
      console.error(`[delivery] could not dispatch switched order ${current.order_number}:`, error.message);
    }

    runInBackground('orderService: notifyVendor', notificationService
      .notifyVendor(current.vendor_id, {
        type: 'order_update',
        title: 'Order changed to delivery',
        body: `${current.order_number}: the customer can't collect it, so a delivery worker will pick it up instead. Their pickup code no longer applies.`,
        orderId: current._id,
        link: `/vendor-dashboard/orders?order=${current._id}`,
      }));

    return this.track(customerId, orderId);
  }

  /**
   * The customer cancels before the order is collected or a delivery worker
   * accepted it. A paid order becomes a refund owed to the customer.
   */
  async cancel(customerId, orderId, body) {
    const order = await this.#loadOrder(customerId, orderId);

    if (order.payment_lock_id) {
      throw ApiError.conflict('A seat payment is being processed for this order.', 'SEAT_PAYMENT_PENDING');
    }
    if (order.status === 'cancelled') {
      throw ApiError.conflict('Order is already cancelled.', 'ALREADY_CANCELLED');
    }
    if (!isCancellable(order.status)) {
      throw ApiError.conflict(
        'This order can no longer be cancelled.',
        'ORDER_NOT_CANCELLABLE'
      );
    }
    await deliveryService.assertCancellable(order._id);

    const reason = cleanText(body?.reason, REASON_MAX_LENGTH);

    // A paid order's money becomes a refund owed to the customer; the payment
    // shows "refunded" once the money has actually been sent back.
    if (order.payment_status === 'paid') {
      await settlementService.refundOrder(order, { by: 'customer', reason });
    }

    await deliveryService.cancelOpenDelivery(order._id, 'Order cancelled by the customer');
    const cancelledAt = new Date();
    const updated = await orderRepository.update(order._id, {
      status: 'cancelled',
      cancelled_at: cancelledAt,
      cancel_reason: reason,
    });
    if (!updated) throw ApiError.conflict('A seat payment started while this order was being cancelled.', 'SEAT_PAYMENT_PENDING');
    await orderRepository.pushHistory(order._id, {
      status: 'cancelled',
      at: cancelledAt,
      note: reason || 'Cancelled by customer',
    });
    runInBackground('orderService: customerCancelled', orderNotifications.customerCancelled(updated, reason));

    const { vendor } = await this.#loadWithVendor(updated);
    const payment = await paymentRepository.findLatestByOrder(order._id);
    const refund = await refundService.forOrder(order._id);
    return serializeDetail(updated, vendor, payment, null, refund);
  }

  /** Pays an unpaid order again (after a declined payment); two-part orders pay the deposit. */
  async pay(customerId, orderId, body) {
    const order = await this.#loadOrder(customerId, orderId);

    if (order.status === 'cancelled') {
      throw ApiError.conflict('Cancelled orders cannot be paid.', 'ORDER_NOT_PAYABLE');
    }
    if (order.payment_status === 'paid') {
      throw ApiError.conflict('This order is already paid.', 'ALREADY_PAID');
    }

    const method = body?.payment_method
      ? parsePaymentMethod(body.payment_method)
      : order.payment_method;
    const simulate = body?.payment_simulate;

    const twoPart = order.deposit?.deposit_rwf != null;
    const { paymentStatus, payment, amount } = await this.#initiatePayment(
      order,
      method,
      simulate,
      { part: twoPart ? 'deposit' : 'full' }
    );

    const updated = await orderRepository.update(order._id, {
      payment_method: method,
      payment_status: paymentStatus,
      ...(twoPart && paymentStatus === 'paid' ? { amount_paid_rwf: amount } : {}),
    });
    const { vendor } = await this.#loadWithVendor(updated);
    if (paymentStatus === 'paid') await this.#announcePaid(updated, vendor);
    return serializeDetail(updated, vendor, payment);
  }

  /**
   * Big events: the customer pays the balance (the second half) of a
   * two-part order, any time before the event and at the latest by
   * `deposit.balance_due_at`. Only then do they get the code to give the
   * kitchen at handover, and the kitchen can hand the food over.
   */
  async payBalance(customerId, orderId, body = {}) {
    const order = await this.#loadOrder(customerId, orderId);
    if (order.deposit?.balance_rwf == null) {
      throw ApiError.conflict('This order was paid in full when it was placed.', 'NO_BALANCE');
    }
    if (order.status === 'cancelled') {
      throw ApiError.conflict('Cancelled orders cannot be paid.', 'ORDER_NOT_PAYABLE');
    }
    if (order.payment_status !== 'paid') {
      throw ApiError.conflict('Pay the deposit first.', 'DEPOSIT_UNPAID');
    }
    if (order.deposit.balance_paid_at) {
      throw ApiError.conflict('The balance is already paid.', 'ALREADY_PAID');
    }

    const method = body.payment_method ? parsePaymentMethod(body.payment_method) : order.payment_method;
    // A new number / card for this payment; otherwise the one used for the deposit.
    if (body.payment_details) {
      Object.assign(order, await orderRepository.update(order._id, { payment_details: parsePaymentDetails(method, body.payment_details) }));
    }
    const { paymentStatus, payment, amount } = await this.#initiatePayment(order, method, body.payment_simulate, {
      part: 'balance',
    });
    const vendor = await vendorRepository.findById(order.vendor_id);
    // Mobile money: confirmed once the customer approves it on their phone.
    if (paymentStatus === 'pending') return serializeDetail(order, vendor, payment);
    if (paymentStatus !== 'paid') {
      throw new ApiError(402, 'PAYMENT_FAILED', payment.failure_reason || 'The payment did not go through. Please try again.');
    }
    const updated = await this.#afterBalancePaid(order, amount, vendor);
    return serializeDetail(await this.#withPickupCode(updated), vendor, payment);
  }

  /** Big events: the balance is paid, so the customer gets the handover code. */
  async #afterBalancePaid(order, amount, vendor) {
    const now = new Date();
    await orderRepository.pushHistory(order._id, {
      status: order.status,
      at: now,
      note: `Balance of ${amount.toLocaleString('en-US')} RWF paid`,
    });
    // Fully paid: now the customer gets the handover code.
    const code = newHandoverCode();
    const updated = await orderRepository.update(order._id, {
      'deposit.balance_paid_at': now,
      amount_paid_rwf: (order.amount_paid_rwf ?? order.deposit.deposit_rwf) + amount,
      pickup_code: code,
      pickup_code_sent_at: now,
      pickup_code_attempts: 0,
    });
    notificationService
      .notifyPickupCode(order.customer_id, {
        orderNumber: order.order_number,
        code,
        orderId: order._id,
        vendorName: vendor?.name || '',
        address: [vendor?.address, vendor?.neighborhood].filter(Boolean).join(', '),
        ready: false,
        kitchenBrings: isKitchenDelivered(order),
      })
      .catch((error) => console.error('[pickup] could not send event handover code:', error.message));
    runInBackground('orderService: notifyVendor', notificationService
      .notifyVendor(order.vendor_id, {
        type: 'order_update',
        title: 'Event order fully paid',
        body: `The customer paid the balance of ${order.order_number}. You can hand the food over with their code.`,
        orderId: order._id,
        link: `/vendor-dashboard/orders?order=${order._id}`,
      }));

    return updated;
  }

  /**
   * Agent endpoint (vendor / rider): advances order status.
   * Guarded by the x-agent-key header instead of a customer token.
   */
  async updateStatus(orderId, body) {
    if (!mongoose.isValidObjectId(orderId)) {
      throw ApiError.badRequest('order_id must be a valid id.', {
        order_id: 'expected a valid MongoDB id',
      });
    }

    const nextStatus = body?.status;
    // Completion happens only when the delivery worker confirms the
    // customer's code (driver app), never through this endpoint.
    if (nextStatus === 'delivered') {
      throw ApiError.conflict(
        `Orders are completed when the delivery worker confirms the customer's code.`,
        'COMPLETED_BY_DELIVERY_CODE'
      );
    }
    if (!orders.statuses.includes(nextStatus)) {
      throw ApiError.badRequest('status is invalid.', {
        status: `expected one of: ${orders.statuses.join(', ')}`,
      });
    }

    const order = await orderRepository.findById(orderId);
    if (!order) {
      throw ApiError.notFound('Order not found.', 'ORDER_NOT_FOUND');
    }

    const from = order.status;
    const terminal = ['cancelled', 'delivered'].includes(from);
    let validTransition = false;

    if (nextStatus === 'cancelled') {
      validTransition = isCancellable(from);
    } else if (!terminal && nextStatus !== 'cancelled') {
      const fromIndex = orders.timeline.indexOf(from);
      const toIndex = orders.timeline.indexOf(nextStatus);
      validTransition = fromIndex !== -1 && toIndex > fromIndex;
    }

    if (!validTransition) {
      throw new ApiError(
        400,
        'INVALID_STATUS_TRANSITION',
        `Cannot move order from "${from}" to "${nextStatus}".`
      );
    }
    if (nextStatus === 'cancelled' && order.payment_lock_id) {
      throw ApiError.conflict('A seat payment is being processed for this order.', 'SEAT_PAYMENT_PENDING');
    }

    const now = new Date();
    const update = { status: nextStatus };
    const note = cleanText(body?.note, REASON_MAX_LENGTH);

    if (nextStatus === 'cancelled') {
      update.cancelled_at = now;
      update.cancel_reason = note || 'Cancelled by kitchen';
    }

    let rider = order.rider;
    const bodyRider = body?.rider;
    if (bodyRider && typeof bodyRider.name === 'string') {
      rider = {
        name: bodyRider.name.trim().slice(0, 80),
        phone: typeof bodyRider.phone === 'string' ? bodyRider.phone.trim() : '',
      };
    }
    if (rider?.name) update.rider = rider;

    const payment = await paymentRepository.findLatestByOrder(order._id);

    const updated = await orderRepository.update(order._id, update);
    if (!updated && nextStatus === 'cancelled') {
      throw ApiError.conflict('A seat payment started while this order was being cancelled.', 'SEAT_PAYMENT_PENDING');
    }
    await orderRepository.pushHistory(order._id, {
      status: nextStatus,
      at: now,
      note: note || orders.statusLabels[nextStatus],
    });

    // Keep the money in step with the status change.
    if (nextStatus === 'cancelled') {
      await settlementService.refundOrder(order, { by: 'vendor', reason: update.cancel_reason });
      await deliveryService.cancelOpenDelivery(order._id);
    }

    const refreshed = await orderRepository.findById(order._id);
    const vendor = await vendorRepository.findById(refreshed.vendor_id);
    const delivery = await deliveryRepository.findByOrderId(refreshed._id);
    return serializeDetail(refreshed, vendor, payment, delivery);
  }
}

module.exports = new OrderService();
