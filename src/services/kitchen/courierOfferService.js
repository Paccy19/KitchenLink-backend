const crypto = require('crypto');
const { runInBackground, logFailure } = require('../../utils/background');
const mongoose = require('mongoose');
const ApiError = require('../../utils/ApiError');
const { sendSms } = require('../../utils/sms');
const { Order, Vendor, KitchenStaff, KitchenRole, Delivery } = require('../../models');
const alerts = require('./alertService');

/**
 * The kitchen's own couriers and nearby delivery orders.
 *
 * With "our couriers first" on (Vendor.operations.delivery.own_couriers_first),
 * a paid nearby delivery order is offered to the kitchen's couriers (staff
 * whose role has `delivery.drive`) before KitchenLink delivery workers: they
 * get an alert and an SMS, and the first to take it (or the one a coordinator
 * assigns) delivers it. Nobody within the window: it goes to KitchenLink
 * workers as usual. A kitchen may also take any nearby order no KitchenLink
 * worker has accepted yet, and send one it took back to KitchenLink.
 *
 * Taking an order makes it 'vendor_delivery': the same order, payment and bill;
 * the customer gets a handover code for the courier, the kitchen's courier
 * completes it with that code, and the kitchen keeps the delivery fee
 * (settlementService: a kitchen-delivered order's fee is the kitchen's).
 */
const FINISHED = ['delivered', 'cancelled'];
const OPEN_DELIVERY = ['pending', 'ready_for_pickup']; // KitchenLink offers nobody accepted yet

const openOffer = (now = new Date()) => ({
  fulfillment: 'delivery',
  'kitchen_offer.until': { $gt: now },
  'kitchen_offer.released_at': null,
  'kitchen_offer.taken_at': null,
  status: { $nin: FINISHED },
});

const where = (order) => [order.delivery_location?.neighborhood, order.delivery_location?.address].filter(Boolean)[0] || 'the customer';

class CourierOfferService {
  /** Employees who deliver for the kitchen: their role carries `delivery.drive`. */
  async couriersOf(vendorId) {
    const roles = await KitchenRole.find({ vendor_id: vendorId, deleted_at: null, permissions: 'delivery.drive' }).select('_id').lean();
    if (!roles.length) return [];
    return KitchenStaff.find({ vendor_id: vendorId, is_current: true, deleted_at: null, is_active: { $ne: false }, role_ids: { $in: roles.map((r) => r._id) } })
      .select('name phone')
      .lean();
  }

  /** Filter of the nearby deliveries waiting for one of the kitchen's couriers. */
  openOfferFilter(vendorId, now = new Date()) {
    return { vendor_id: new mongoose.Types.ObjectId(String(vendorId)), ...openOffer(now) };
  }

  async #tellCouriers(order, { title, body, sms }) {
    await alerts.emit(order.vendor_id, 'deliveries', { title, body, link: '/vendor-dashboard/deliveries', permission: 'delivery.drive' });
    await alerts.emit(order.vendor_id, 'deliveries', { title, body, link: '/vendor-dashboard/deliveries', permission: 'delivery.assign_workers', admins: false });
    if (!sms) return;
    const couriers = await this.couriersOf(order.vendor_id);
    await Promise.all(couriers.filter((c) => c.phone).map((c) => sendSms(c.phone, sms).catch(logFailure('courierOfferService: sendSms'))));
  }

  /**
   * Called before a nearby delivery is offered to KitchenLink workers (when it
   * is paid, or when it is ready). True: the kitchen's couriers have it (or
   * will, once the kitchen accepts it), so KitchenLink workers are not offered
   * it yet. Couriers only see an order the kitchen (or the store) accepted.
   */
  async holdForKitchen(order, { ready = false } = {}) {
    if (!order || (order.fulfillment || 'delivery') !== 'delivery' || order.driver_id) return false;
    const now = new Date();
    const offer = order.kitchen_offer;
    if (offer?.released_at || offer?.taken_at) return false;
    if (offer?.until) {
      if (offer.until <= now) return false;
      if (ready) await this.#tellCouriers(order, { title: `${order.order_number} is ready: no courier yet`, body: `To ${where(order)}. Take it now, or it goes to KitchenLink delivery workers.` });
      return true;
    }
    if (!offer?.held_at) {
      const vendor = await Vendor.findById(order.vendor_id).select('operations.delivery').lean();
      if (!vendor?.operations?.delivery?.own_couriers_first) return false;
      if (!(await this.couriersOf(order.vendor_id)).length) return false;
      const claimed = await Order.findOneAndUpdate(
        { _id: order._id, 'kitchen_offer.held_at': null, 'kitchen_offer.offered_at': null },
        { $set: { kitchen_offer: { held_at: now, offered_at: null, until: null, released_at: null, taken_at: null } }, $push: { status_history: { status: order.status, at: now, note: "For the kitchen's couriers once the order is accepted" } } },
        { returnDocument: 'after' }
      ).lean();
      if (!claimed) return this.holdForKitchen(await Order.findById(order._id).lean(), { ready });
      order = claimed;
    }
    // Accepted already (or ready): the couriers' window opens now.
    if (order.status !== 'placed') await this.#open(order, { ready });
    return true;
  }

  /** Opens the couriers' window: they hear about it and have N minutes to take it. */
  async #open(order, { ready = false } = {}) {
    const vendor = await Vendor.findById(order.vendor_id).select('name operations.delivery').lean();
    const minutes = vendor?.operations?.delivery?.courier_window_minutes || 5;
    const now = new Date();
    const opened = await Order.findOneAndUpdate(
      { _id: order._id, fulfillment: 'delivery', 'kitchen_offer.held_at': { $ne: null }, 'kitchen_offer.offered_at': null, 'kitchen_offer.released_at': null, 'kitchen_offer.taken_at': null },
      { $set: { 'kitchen_offer.offered_at': now, 'kitchen_offer.until': new Date(now.getTime() + minutes * 60000) }, $push: { status_history: { status: order.status, at: now, note: `Offered to the kitchen's couriers for ${minutes} min` } } },
      { returnDocument: 'after' }
    ).lean();
    if (!opened) return;
    const fee = order.delivery_fee_rwf ? ` Delivery fee RWF ${order.delivery_fee_rwf.toLocaleString('en-US')} stays with the kitchen.` : '';
    await this.#tellCouriers(order, {
      title: `New delivery: ${order.order_number}${ready ? ' (ready now)' : ''}`,
      body: `To ${where(order)}. Take it within ${minutes} min, or it goes to KitchenLink delivery workers.${fee}`,
      sms: `${vendor?.name || 'KitchenLink'}: new delivery ${order.order_number} to ${where(order)}. Open Deliveries to take it within ${minutes} min.`,
    });
  }

  /**
   * The kitchen (or the store) accepted the order: a delivery waiting for
   * that now goes to the couriers. If the kitchen turned "our couriers first"
   * off or has no courier any more, KitchenLink workers get it instead.
   */
  async onAccepted(order) {
    if (!order) return;
    if (order.fulfillment === 'vendor_delivery' && !order.kitchen_courier) {
      await this.#tellCouriers(order, { title: `New delivery: ${order.order_number}`, body: `To ${where(order)}. Take it or assign a courier.` });
      return;
    }
    const offer = order.kitchen_offer;
    if (order.fulfillment !== 'delivery' || !offer?.held_at || offer.offered_at || offer.released_at || offer.taken_at) return;
    const vendor = await Vendor.findById(order.vendor_id).select('operations.delivery').lean();
    if (!vendor?.operations?.delivery?.own_couriers_first || !(await this.couriersOf(order.vendor_id)).length) {
      await this.releaseToPlatform(order._id, { reason: 'The kitchen has no courier for it' });
      return;
    }
    await this.#open(order);
  }

  /** The order the kitchen delivers is ready: its courier hears about it. */
  async readyForCourier(order) {
    if (!order?.kitchen_courier?.staff_id) {
      if (order) await this.#tellCouriers(order, { title: `${order.order_number} is ready: no courier yet`, body: `To ${where(order)}. Take it or assign a courier.` });
      return;
    }
    const title = `Collect ${order.order_number}: it's ready`;
    const body = `To ${where(order)}.`;
    await alerts.toStaff(order.vendor_id, String(order.kitchen_courier.staff_id), { title, body, link: '/vendor-dashboard/deliveries', type: 'deliveries' });
    const staff = await KitchenStaff.findById(order.kitchen_courier.staff_id).select('phone').lean();
    if (staff?.phone) runInBackground('courierOfferService: sendSms', sendSms(staff.phone, `${title}. ${body}`));
  }

  /** An employee was given a delivery: an alert and an SMS. */
  async tellAssigned(order, staff) {
    const title = `Deliver ${order.order_number}`;
    const body = `To ${where(order)}.${['ready', 'assigned'].includes(order.status) ? ' It is ready: collect it now.' : ' We will tell you when it is ready.'}`;
    await alerts.toStaff(order.vendor_id, String(staff._id), { title, body, link: '/vendor-dashboard/deliveries', type: 'deliveries' });
    if (staff.phone) runInBackground('courierOfferService: sendSms', sendSms(staff.phone, `${title}. ${body}`));
  }

  /**
   * The kitchen takes a nearby delivery order (its courier brings it). Only
   * while no KitchenLink worker has accepted it. The order becomes
   * 'vendor_delivery' and the customer gets the handover code for the courier.
   */
  async convertToKitchen(order, courier) {
    const now = new Date();
    const delivery = await Delivery.findOne({ order_id: order._id }).lean();
    if (delivery) {
      if (delivery.driver_id || !OPEN_DELIVERY.includes(delivery.status)) {
        throw ApiError.conflict('A KitchenLink delivery worker already has this order.', 'DRIVER_ASSIGNED');
      }
      // Withdrawn from KitchenLink workers (atomically: a worker accepting at the same moment wins).
      const removed = await Delivery.findOneAndDelete({ _id: delivery._id, driver_id: null, status: { $in: OPEN_DELIVERY } });
      if (!removed) throw ApiError.conflict('A KitchenLink delivery worker just took this order.', 'DRIVER_ASSIGNED');
    }
    const code = order.pickup_code || String(crypto.randomInt(100000, 1000000));
    const offer = order.kitchen_offer || {};
    const updated = await Order.findOneAndUpdate(
      { _id: order._id, fulfillment: 'delivery', driver_id: null, status: { $nin: FINISHED } },
      {
        $set: {
          fulfillment: 'vendor_delivery',
          delivery_id: null,
          kitchen_offer: { held_at: offer.held_at || null, offered_at: offer.offered_at || now, until: offer.until || null, released_at: offer.released_at || null, taken_at: now },
          kitchen_courier: courier,
          pickup_code: code,
          pickup_code_sent_at: now,
          pickup_code_attempts: 0,
        },
        $push: { status_history: { status: order.status, at: now, note: `The kitchen delivers it: ${courier.name}` } },
      },
      { returnDocument: 'after' }
    ).lean();
    if (!updated) throw ApiError.conflict('This order changed. Refresh and try again.', 'ORDER_CHANGED');
    // The delivery fee is the kitchen's now.
    await require('../settlementService').moveDeliveryFee(order._id);
    const vendor = await Vendor.findById(order.vendor_id).select('name').lean();
    runInBackground('courierOfferService: notifyPickupCode', require('../notificationService')
      .notifyPickupCode(order.customer_id, { orderNumber: order.order_number, code, orderId: order._id, vendorName: vendor?.name || '', ready: false, kitchenBrings: true }));
    return updated;
  }

  /**
   * Sends a nearby delivery to KitchenLink workers: the couriers' window
   * passed, a coordinator chose to, or a courier the kitchen gave it to
   * can't take it after all (before they collected the food).
   */
  async releaseToPlatform(orderId, { reason = 'Nobody in the kitchen took it in time', fromKitchen = false } = {}) {
    const now = new Date();
    let order;
    if (fromKitchen) {
      order = await Order.findOneAndUpdate(
        {
          _id: orderId,
          fulfillment: 'vendor_delivery',
          'kitchen_offer.taken_at': { $ne: null },
          status: { $nin: FINISHED },
          $or: [{ kitchen_courier: null }, { 'kitchen_courier.status': { $in: ['assigned', 'acknowledged', 'returned'] } }],
        },
        { $set: { fulfillment: 'delivery', kitchen_courier: null, 'kitchen_offer.released_at': now }, $push: { status_history: { status: 'ready', at: now, note: `Sent to KitchenLink delivery workers: ${reason}` } } },
        { returnDocument: 'after' }
      ).lean();
    } else {
      order = await Order.findOneAndUpdate(
        { _id: orderId, fulfillment: 'delivery', kitchen_offer: { $ne: null }, 'kitchen_offer.released_at': null, 'kitchen_offer.taken_at': null, status: { $nin: FINISHED } },
        { $set: { 'kitchen_offer.released_at': now }, $push: { status_history: { status: 'placed', at: now, note: `Sent to KitchenLink delivery workers: ${reason}` } } },
        { returnDocument: 'after' }
      ).lean();
    }
    if (!order) return null;
    if (fromKitchen) await require('../settlementService').moveDeliveryFee(order._id); // the fee goes back to the delivery worker
    await alerts.emit(order.vendor_id, 'deliveries', { title: `${order.order_number} went to KitchenLink delivery workers`, body: reason, link: '/vendor-dashboard/deliveries', permission: 'delivery.view_orders' });
    const deliveryService = require('../deliveryService');
    if (['ready', 'assigned'].includes(order.status)) await deliveryService.handleOrderReady(order);
    else if (order.payment_status === 'paid') await deliveryService.handleOrderPlaced(order);
    return order;
  }

  /** Offers whose window passed go to KitchenLink workers. */
  async sweep(now = new Date()) {
    const due = await Order.find({
      fulfillment: 'delivery',
      'kitchen_offer.until': { $lte: now },
      'kitchen_offer.released_at': null,
      'kitchen_offer.taken_at': null,
      status: { $nin: FINISHED },
    })
      .select('_id')
      .limit(100)
      .lean();
    for (const o of due) await this.releaseToPlatform(o._id).catch((error) => console.error('[courier offers]', error.message));
    return due.length;
  }

  start(intervalMs = 20 * 1000) {
    if (this.timer) return this.timer;
    this.timer = setInterval(() => this.sweep().catch((error) => console.error('[courier offers]', error.message)), intervalMs);
    this.timer.unref?.();
    return this.timer;
  }
}

module.exports = new CourierOfferService();
