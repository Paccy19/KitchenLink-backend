const orderRepository = require('../repositories/orderRepository');
const vendorRepository = require('../repositories/vendorRepository');
const menuItemRepository = require('../repositories/menuItemRepository');
const transactionRepository = require('../repositories/transactionRepository');
const commissionService = require('./commissionService');
const { isKitchenDelivered } = require('../utils/fulfillment');

const roundRwf = (value) => Math.max(0, Math.round(Number(value) || 0));

/**
 * Money flow for orders (see platformLedgerService for the resulting books):
 *
 *  1. Customer pays   -> food + delivery is held by the platform
 *                        (`onPaymentSuccess`, cash in).
 *  2. Order completes -> the food part is allocated: the platform keeps its
 *                        commission (on the food subtotal only) and now OWES
 *                        the vendor `subtotal - commission` (`releaseOrder`).
 *  3. Rider delivers  -> the delivery fee is allocated: the platform now OWES
 *                        the rider their share of the fee
 *                        (`recordDriverPayout`). A worker who collected the
 *                        food late keeps a smaller share: the penalty comes
 *                        out of that order's fee and is the platform's
 *                        (`recordDriverPenalty`) — never the rider's wallet.
 *     Orders a nationwide kitchen delivered itself have no rider: the
 *     kitchen gets the whole travel fee with its food money in step 2.
 *  4. Withdrawal paid -> owed money actually leaves (adminPayoutService).
 *  Cancelled before completion -> the held amount is refunded (`refundOrder`).
 *
 * Only money that was actually received is ever allocated, and every step is
 * idempotent so the vendor, rider, admin and agent paths can all call it.
 */
class SettlementService {
  /** Compute the payout split for an order (commission is on food only). */
  async #computeSplit(order, percentOverride) {
    const subtotal = roundRwf(order.subtotal_rwf);
    const deliveryFee = roundRwf(order.delivery_fee_rwf);
    // The kitchen delivered it itself: the travel fee is the kitchen's (no commission on it).
    const kitchenTravelFee = isKitchenDelivered(order) ? deliveryFee : 0;
    // The order's stored percent is only a snapshot once settlement has begun;
    // before that it is the schema default (0) and must not be trusted.
    const snapshotPercent =
      order.settlement_status !== 'unpaid' ? order.commission_percent : null;
    // An admin's commission for this order beats the snapshot and the rules.
    const adminPercent = order.commission_override?.percent ?? null;
    const percent =
      percentOverride ??
      adminPercent ??
      snapshotPercent ??
      (await commissionService.resolvePercent({ vendorId: order.vendor_id }));

    const commissionRwf =
      order.commission_rwf != null && order.settlement_status !== 'unpaid'
        ? roundRwf(order.commission_rwf)
        : roundRwf((subtotal * percent) / 100);
    const vendorPayout =
      order.vendor_payout_rwf != null && order.settlement_status !== 'unpaid'
        ? roundRwf(order.vendor_payout_rwf)
        : subtotal - commissionRwf + kitchenTravelFee;
    const riderPayout =
      order.rider_payout_rwf != null && order.settlement_status !== 'unpaid'
        ? roundRwf(order.rider_payout_rwf)
        : deliveryFee - kitchenTravelFee;

    return {
      subtotal,
      deliveryFee,
      percent,
      commissionRwf,
      vendorPayout: Math.max(0, vendorPayout),
      riderPayout: Math.max(0, riderPayout),
      kitchenTravelFee,
      total: roundRwf(order.total_rwf) || subtotal + deliveryFee,
    };
  }

  /**
   * The order's commission and kitchen payout at `percent` (same rule as at
   * payment: commission on the food subtotal only; a kitchen that delivers
   * itself keeps the delivery fee). The rider's share never changes.
   */
  splitForPercent(order, percent) {
    const subtotal = roundRwf(order.subtotal_rwf);
    const kitchenTravelFee = isKitchenDelivered(order) ? roundRwf(order.delivery_fee_rwf) : 0;
    const commissionRwf = roundRwf((subtotal * percent) / 100);
    return {
      percent,
      commissionRwf,
      vendorPayout: Math.max(0, subtotal - commissionRwf + kitchenTravelFee),
    };
  }

  /**
   * Who brings a nearby order changed after payment (the kitchen's courier
   * took it, or the kitchen gave it back to KitchenLink workers): the held
   * delivery fee follows it, to the kitchen or to the delivery worker.
   */
  async moveDeliveryFee(orderId) {
    const order = await orderRepository.findById(orderId);
    if (!order || order.settlement_status !== 'held') return order;
    const split = this.splitForPercent(order, order.commission_percent || 0);
    return orderRepository.update(order._id, {
      commission_rwf: split.commissionRwf,
      vendor_payout_rwf: split.vendorPayout,
      rider_payout_rwf: isKitchenDelivered(order) ? 0 : roundRwf(order.delivery_fee_rwf),
    });
  }

  /**
   * Customer payment succeeded: snapshot the split and hold the amount paid
   * (`amountRwf`: the deposit of a two-part order; the full total otherwise).
   * If the order was already completed while unpaid, settle it right away.
   */
  async onPaymentSuccess(order, { amountRwf = null } = {}) {
    if (!order) return null;
    if (order.settlement_status === 'held' || order.settlement_status === 'settled') {
      return order;
    }

    const split = await this.#computeSplit(order, null);

    const claimed = await orderRepository.claimSettlement(order._id, 'unpaid', 'held', {
      commission_percent: split.percent,
      commission_rwf: split.commissionRwf,
      vendor_payout_rwf: split.vendorPayout,
      rider_payout_rwf: split.riderPayout,
    });
    if (!claimed) return orderRepository.findById(order._id);

    await transactionRepository.create({
      type: 'order_payment',
      direction: 'credit',
      status: 'held',
      amount_rwf: amountRwf ?? split.total,
      order_id: order._id,
      customer_id: order.customer_id,
      reference: order.order_number || '',
      description:
        amountRwf != null
          ? `Customer deposit held for ${order.order_number}`
          : `Customer payment held for ${order.order_number}`,
      metadata: {
        subtotal_rwf: split.subtotal,
        delivery_fee_rwf: split.deliveryFee,
        commission_percent: split.percent,
        commission_rwf: split.commissionRwf,
      },
    });

    const fresh = await orderRepository.findById(order._id);
    if (fresh) await require('./referralService').creditPayment(fresh);
    if (fresh?.status === 'delivered') {
      return this.releaseOrder(order._id);
    }
    return fresh;
  }

  /**
   * A two-part order's balance was paid: hold it with the deposit. The split
   * snapshot taken at the deposit already covers the whole order.
   */
  async onBalancePaid(order, amountRwf, { reference = '' } = {}) {
    const amount = roundRwf(amountRwf);
    if (!order || amount <= 0) return order;
    await transactionRepository.create({
      type: 'order_payment',
      direction: 'credit',
      status: 'held',
      amount_rwf: amount,
      order_id: order._id,
      customer_id: order.customer_id,
      reference: reference || order.order_number || '',
      description: `Customer balance held for ${order.order_number}`,
      metadata: { balance_payment: true },
    });
    return orderRepository.findById(order._id);
  }

  /**
   * A pickup order switched to delivery and the customer paid the delivery fee
   * separately: hold that money too and owe it to the rider (like a normal
   * delivery fee). `order` is the already-switched order.
   */
  async onDeliveryFeeAdded(order, feeRwf, { reference = '' } = {}) {
    const fee = roundRwf(feeRwf);
    if (!order || fee <= 0) return order;
    await transactionRepository.create({
      type: 'order_payment',
      direction: 'credit',
      status: 'held',
      amount_rwf: fee,
      order_id: order._id,
      customer_id: order.customer_id,
      reference: reference || order.order_number || '',
      description: `Delivery fee paid for ${order.order_number} (switched from pickup to delivery)`,
      metadata: { delivery_fee_rwf: fee, switched_from_pickup: true },
    });
    if (order.settlement_status === 'held') {
      // The snapshot taken at payment had no delivery fee for the rider.
      await orderRepository.update(order._id, { rider_payout_rwf: roundRwf(order.rider_payout_rwf || 0) + fee });
    }
    return orderRepository.findById(order._id);
  }

  /**
   * Order completed: allocate the held food money. The platform keeps its
   * commission and owes the vendor the rest (credited to their balance). The
   * delivery fee stays held until a rider is credited for it. Unpaid orders
   * are not settled: nothing was received to pay anyone with.
   */
  async releaseOrder(orderId) {
    const order = await orderRepository.findById(orderId);
    if (!order) return null;
    if (order.settlement_status !== 'held') return order;
    // A special delivery in dispute: the money stays held until support
    // resolves it (resolveDispute releases it, maybe with part refunded).
    if (order.special_delivery_request_id) {
      const { SpecialDeliveryRequest } = require('../models');
      const disputed = await SpecialDeliveryRequest.exists({ _id: order.special_delivery_request_id, status: 'disputed' });
      if (disputed) return order;
    }

    const split = await this.#computeSplit(order, null);
    const claimed = await orderRepository.claimSettlement(order._id, 'held', 'settled', {
      commission_percent: split.percent,
      commission_rwf: split.commissionRwf,
      vendor_payout_rwf: split.vendorPayout,
      rider_payout_rwf: split.riderPayout,
      settled_at: order.settled_at || new Date(),
      // No rider to pay: the travel fee leaves the held money with the food.
      ...(split.kitchenTravelFee ? { rider_payout_settled_at: order.rider_payout_settled_at || new Date() } : {}),
    });
    if (!claimed) return orderRepository.findById(order._id);

    // Vendor earns its food revenue (subtotal) and is owed it net of commission
    // (plus its travel fee when it delivered the order itself).
    await vendorRepository.incrementSales(order.vendor_id, {
      totalRwf: split.subtotal,
      balanceRwf: split.vendorPayout,
    });
    await require('./referralService').releaseOrder(order);
    // The business pays its hosts from what it just earned (and any older debts).
    await require('./hostChargeService').collectOwed(order.vendor_id);

    await Promise.all(
      (order.items || []).map((item) =>
        menuItemRepository.incrementOrdersCount(item.menu_item_id, item.quantity)
      )
    );

    await transactionRepository.create({
      type: 'commission',
      direction: 'internal',
      status: 'settled',
      amount_rwf: split.commissionRwf,
      order_id: order._id,
      reference: order.order_number || '',
      description: `Platform commission (${split.percent}%) for ${order.order_number}`,
      metadata: { commission_percent: split.percent, subtotal_rwf: split.subtotal },
    });

    await transactionRepository.create({
      type: 'vendor_earning',
      direction: 'internal',
      status: 'settled',
      amount_rwf: split.vendorPayout,
      order_id: order._id,
      vendor_id: order.vendor_id,
      reference: order.order_number || '',
      description: `Owed to vendor for ${order.order_number}`,
      metadata: {
        subtotal_rwf: split.subtotal,
        commission_rwf: split.commissionRwf,
        commission_percent: split.percent,
        ...(split.kitchenTravelFee ? { travel_fee_rwf: split.kitchenTravelFee } : {}),
      },
    });

    return orderRepository.findById(order._id);
  }

  /**
   * Rider delivered: the platform now owes them their share of the delivery
   * fee (their balance is credited by the caller). Records the allocation once
   * per order. `penaltyRwf` is what was kept out of the fee as a late-pickup
   * penalty, so the ledger shows both parts.
   */
  async recordDriverPayout(order, { driverId, amountRwf, penaltyRwf = 0, penaltyPercent = null }) {
    if (!order || !driverId) return null;
    const amount = roundRwf(amountRwf);
    if (amount <= 0) return null;

    const marked = await orderRepository.markRiderSettled(order._id);
    if (!marked?.modifiedCount) return null;

    return transactionRepository.create({
      type: 'driver_earning',
      direction: 'internal',
      status: 'settled',
      amount_rwf: amount,
      order_id: order._id,
      driver_id: driverId,
      reference: order.order_number || '',
      description: `Owed to delivery worker for delivering ${order.order_number}`,
      metadata: {
        delivery_fee_rwf: roundRwf(amount + penaltyRwf),
        penalty_rwf: roundRwf(penaltyRwf),
        penalty_percent: penaltyPercent,
      },
    });
  }

  /**
   * The late-pickup penalty kept by the platform: the share of the delivery
   * fee of a late order that the worker is not paid. It is the platform's own
   * money (like the commission), never taken from the worker's wallet.
   */
  async recordDriverPenalty(order, { driverId, amountRwf, percent = null }) {
    if (!order || !driverId) return null;
    const amount = roundRwf(amountRwf);
    if (amount <= 0) return null;

    return transactionRepository.create({
      type: 'driver_penalty',
      direction: 'internal',
      status: 'settled',
      amount_rwf: amount,
      order_id: order._id,
      driver_id: driverId,
      reference: order.order_number || '',
      description: `Late-pickup penalty (${percent ?? 0}%) kept from the delivery fee of ${order.order_number}`,
      metadata: { penalty_percent: percent },
    });
  }

  /**
   * Order cancelled before completion: the held amount becomes owed back to
   * the customer as a refund (`refundService`). The `refund` ledger entry is
   * written when the money is actually sent. Idempotent.
   * `context` = { by: 'customer' | 'vendor' | 'admin' | 'system', reason }.
   */
  async refundOrder(order, context = {}) {
    if (!order) return null;
    const fresh = await orderRepository.claimSettlement(order._id, 'held', 'refunded');
    if (!fresh) return orderRepository.findById(order._id);

    // Required here to avoid a load-order cycle (refundService -> notifications).
    await require('./referralService').reverseOrder(fresh, context.reason || 'Order refunded');
    await require('./refundService').open(fresh, context);
    return fresh;
  }
}

module.exports = new SettlementService();
