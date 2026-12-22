const { runInBackground } = require('../utils/background');
const config = require('../config');
const ApiError = require('../utils/ApiError');
const { parseAdminListQuery, parseEnum, parseOptionalText, parseObjectId } = require('../utils/adminValidators');
const refundRepository = require('../repositories/refundRepository');
const orderRepository = require('../repositories/orderRepository');
const paymentRepository = require('../repositories/paymentRepository');
const transactionRepository = require('../repositories/transactionRepository');
const notificationService = require('./notificationService');
const adminActionLogService = require('./adminActionLogService');
const { activeProvider } = require('./payoutProviders');

const MOBILE_MONEY_PHONE = /^0(78|79|73|72)\d{7}$/;
const REFUND_STATUSES = ['pending', 'completed', 'failed'];

const formatRwf = (amount) => `${Number(amount || 0).toLocaleString('en-US')} RWF`;

const networkOf = (phone = '') => (/^07[89]/.test(phone) ? 'MTN MoMo' : /^07[23]/.test(phone) ? 'Airtel Money' : 'Mobile money');

const destinationLabel = (destination = {}) =>
  destination.type === 'card'
    ? `card ending ${destination.card_last4 || '····'}`
    : `${networkOf(destination.phone)} ${destination.phone || ''}`.trim();

const normalizePhone = (raw) => {
  let digits = String(raw ?? '').replace(/[^\d]/g, '');
  if (digits.startsWith('250')) digits = digits.slice(3);
  if (!digits.startsWith('0')) digits = `0${digits}`;
  return digits;
};

const STATUS_LABELS = {
  pending: 'Refund in progress',
  completed: 'Refunded',
  failed: 'Refund failed',
};

const serializeRefund = (refund, { admin = false } = {}) => {
  if (!refund) return null;
  const out = {
    id: String(refund._id),
    order_id: refund.order_id ? String(refund.order_id?._id || refund.order_id) : null,
    // TAXI refunds have a booking instead of an order (order_number = its reference).
    taxi_booking_id: refund.taxi_booking_id ? String(refund.taxi_booking_id) : null,
    // Only on refunds of a nearby service booking (older responses stay as they were).
    ...(refund.neighbour_booking_id ? { neighbour_booking_id: String(refund.neighbour_booking_id) } : {}),
    order_number: refund.order_number || '',
    kind: refund.kind || 'order_cancelled',
    kind_label: refund.kind === 'delivery_fee_adjustment' ? 'Delivery fee reduced' : refund.kind === 'item_unavailable' ? 'Dish not available' : refund.kind === 'order_change' ? 'Order changed' : refund.kind === 'taxi_booking' ? 'Taxi ride' : refund.kind === 'neighbour_booking' ? 'Nearby service' : 'Order cancelled',
    special_delivery_request_id: refund.special_delivery_request_id ? String(refund.special_delivery_request_id) : null,
    amount_rwf: refund.amount_rwf,
    status: refund.status,
    status_label: STATUS_LABELS[refund.status] || refund.status,
    payment_method: refund.payment_method,
    destination: {
      type: refund.destination?.type || 'mobile_money',
      phone: refund.destination?.phone || '',
      card_last4: refund.destination?.card_last4 || '',
      label: destinationLabel(refund.destination),
    },
    cancelled_by: refund.cancelled_by,
    reason: refund.reason || '',
    reference: refund.reference || '',
    failure_reason: refund.failure_reason || '',
    // The customer may give another mobile money number until it is sent.
    can_change_destination: refund.status !== 'completed',
    expected_within_hours: config.refunds.expectedWithinHours,
    created_at: refund.created_at,
    completed_at: refund.completed_at,
    failed_at: refund.failed_at,
  };
  if (admin) {
    const customer = refund.customer_id && typeof refund.customer_id === 'object' && refund.customer_id.name ? refund.customer_id : null;
    const vendor = refund.vendor_id && typeof refund.vendor_id === 'object' && refund.vendor_id.name ? refund.vendor_id : null;
    out.customer = customer ? { id: String(customer._id), name: customer.name, phone: customer.phone_number } : null;
    out.vendor = vendor ? { id: String(vendor._id), name: vendor.name } : null;
    out.provider = refund.provider;
    out.attempts = refund.attempts || 0;
  }
  return out;
};

/**
 * Refunds for paid orders that were cancelled, and for special delivery fees
 * support reduced when resolving a dispute. Cancellations are opened automatically by the
 * settlement step when a held order is cancelled (by the customer, kitchen,
 * support, or a kitchen suspension); the money goes back the way the customer
 * paid. With a manual payout service an admin sends it and records the
 * transaction reference; an automatic service sends it immediately.
 */
class RefundService {
  /** Where the customer's money goes back: the way they paid. */
  #destinationFor(order) {
    const details = order.payment_details || {};
    return order.payment_method === 'card'
      ? { type: 'card', card_last4: String(details.card_number || '').slice(-4) }
      : { type: 'mobile_money', phone: details.phone || '' };
  }

  /**
   * Called once per cancelled paid order (after the held money is claimed).
   * Gives back what was paid (two-part orders: maybe only the deposit), less
   * any refund this order already had (a reduced special delivery fee).
   */
  async open(order, { by = 'system', reason = '' } = {}) {
    const paid = Math.round(Number(order.amount_paid_rwf ?? order.total_rwf) || 0);
    const alreadyRefunded = await refundRepository.totalForOrder(order._id, { exceptKind: 'order_cancelled' });
    const amount = Math.max(0, paid - alreadyRefunded);
    if (amount <= 0) return null;
    const refund = await refundRepository.createOnce({
      order_id: order._id,
      kind: 'order_cancelled',
      order_number: order.order_number || '',
      customer_id: order.customer_id,
      vendor_id: order.vendor_id || null,
      amount_rwf: amount,
      payment_method: order.payment_method || '',
      destination: this.#destinationFor(order),
      cancelled_by: by,
      reason: String(reason || '').slice(0, 200),
      provider: config.admin.owner.payoutProvider || 'manual',
    });
    return this.#dispatch(refund, `for cancelled order ${refund?.order_number}`);
  }

  /**
   * Support lowered an agreed special delivery fee while resolving a dispute
   * and the customer had already paid more than the new total: `amountRwf`
   * goes back to them. The order itself stays active (see
   * specialDeliveryService.resolveDispute, which lowers the order's fee and
   * total first, so the platform's books stay balanced).
   */
  async openDeliveryAdjustment(order, { amountRwf, reason = '', requestId = null } = {}) {
    const amount = Math.round(Number(amountRwf) || 0);
    if (amount <= 0) return null;
    const refund = await refundRepository.createOnce({
      order_id: order._id,
      kind: 'delivery_fee_adjustment',
      special_delivery_request_id: requestId,
      order_number: order.order_number || '',
      customer_id: order.customer_id,
      vendor_id: order.vendor_id || null,
      amount_rwf: amount,
      payment_method: order.payment_method || '',
      destination: this.#destinationFor(order),
      cancelled_by: 'admin',
      reason: String(reason || '').slice(0, 200),
      provider: config.admin.owner.payoutProvider || 'manual',
    });
    return this.#dispatch(refund, `(delivery fee reduced) on ${refund?.order_number}`);
  }

  /**
   * The kitchen couldn't make a dish of a paid app order and the customer kept
   * the rest: its price goes back to them. The caller has already lowered the
   * order's total (and kept what was paid in amount_paid_rwf), so the books
   * stay balanced. A second missing dish on the same order is added to the
   * refund while it hasn't been sent yet; returns null when it already was.
   */
  async openItemRefund(order, { amountRwf, reason = '', kind = 'item_unavailable' } = {}) {
    const amount = Math.round(Number(amountRwf) || 0);
    if (amount <= 0) return null;
    const { Refund } = require('../models');
    const what = kind === 'order_change' ? '(order changed)' : '(dish unavailable)';
    const existing = await Refund.findOne({ order_id: order._id, kind }).lean();
    if (existing) {
      if (existing.status !== 'pending') return null;
      const grown = await Refund.findOneAndUpdate(
        { _id: existing._id, status: 'pending' },
        { $inc: { amount_rwf: amount }, $set: { reason: String(reason || existing.reason || '').slice(0, 200) } },
        { returnDocument: 'after' }
      ).lean();
      return grown ? this.#dispatch(grown, `${what} on ${grown.order_number}`) : null;
    }
    const refund = await refundRepository.createOnce({
      order_id: order._id,
      kind,
      order_number: order.order_number || '',
      customer_id: order.customer_id,
      vendor_id: order.vendor_id || null,
      amount_rwf: amount,
      payment_method: order.payment_method || '',
      destination: this.#destinationFor(order),
      cancelled_by: 'customer',
      reason: String(reason || '').slice(0, 200),
      provider: config.admin.owner.payoutProvider || 'manual',
    });
    return this.#dispatch(refund, `${what} on ${refund?.order_number}`);
  }

  /**
   * TAXI: money back for a seat (taxiMoneyService decides how much). Same
   * queue as order refunds: sent automatically when a payout service is set
   * up, otherwise an admin sends it and records the reference.
   */
  async openTaxiRefund({ booking, amount, by = 'system', reason = '' }) {
    const { Refund } = require('../models');
    const refund = await Refund.create({
      taxi_booking_id: booking._id,
      kind: 'taxi_booking',
      order_number: booking.reference,
      customer_id: booking.passenger_customer_id,
      amount_rwf: amount,
      payment_method: 'mobile_money',
      destination: { type: 'mobile_money', phone: booking.payment_phone || '' },
      cancelled_by: { passenger: 'customer', driver: 'vendor', admin: 'admin' }[by] || 'system',
      reason: String(reason || '').slice(0, 300),
    });
    return this.#dispatch(refund.toObject(), `for taxi booking ${booking.reference}`);
  }

  /** MY NEIGHBOUR: money back for a service booking (nearbyServicesService decides how much). */
  async openNeighbourRefund({ booking, amount, by = 'system', reason = '' }) {
    const { Refund } = require('../models');
    const refund = await Refund.create({
      neighbour_booking_id: booking._id,
      kind: 'neighbour_booking',
      order_number: booking.reference,
      customer_id: booking.customer_id,
      amount_rwf: amount,
      payment_method: 'mobile_money',
      destination: { type: 'mobile_money', phone: booking.payment_phone || '' },
      cancelled_by: { customer: 'customer', provider: 'vendor', admin: 'admin' }[by] || 'system',
      reason: String(reason || '').slice(0, 300),
    });
    return this.#dispatch(refund.toObject(), `for service booking ${booking.reference}`);
  }

  /** Sends a new refund automatically when possible, otherwise asks an admin. */
  async #dispatch(refund, what) {
    if (!refund || refund.status !== 'pending') return refund;

    const sent = await this.#tryAutomatic(refund);
    if (sent) return sent;

    runInBackground('refundService: notifyAdmin', notificationService
      .notifyAdmin({
        type: 'refund_update',
        title: 'Refund to send',
        body: `${formatRwf(refund.amount_rwf)} ${what} goes back to ${destinationLabel(refund.destination)}.`,
        orderId: refund.order_id,
        link: `/admin-dashboard/refunds?refund=${refund._id}`,
      }));
    return refund;
  }

  /** With an automatic payout service, send it straight away. */
  async #tryAutomatic(refund) {
    const provider = activeProvider();
    const destination = { type: 'mobile_money', account_number: refund.destination.phone };
    if (!provider.automatic || refund.destination.type !== 'mobile_money' || !provider.supports(destination)) return null;
    const result = await provider
      .send({ amountRwf: refund.amount_rwf, destination, reference: `refund-${refund._id}` })
      .catch((error) => ({ status: 'failed', error: error?.message || 'payout service error' }));
    if (result.status === 'sent') return this.#complete(refund, { reference: result.providerReference });
    if (result.status === 'failed') return this.#fail(refund, { reason: `Payout service: ${result.error}` });
    return null;
  }

  async #complete(refund, { reference, admin = null }) {
    const done = await refundRepository.transition(refund._id, ['pending'], {
      status: 'completed',
      reference,
      completed_at: new Date(),
      processed_by: admin?._id || null,
      failure_reason: '',
      $inc: { attempts: 1 },
    });
    if (!done) {
      throw ApiError.conflict('This refund was just updated by someone else.', 'REFUND_CHANGED');
    }
    // The cash leaves the platform account now.
    await transactionRepository.create({
      type: 'refund',
      direction: 'debit',
      status: 'refunded',
      amount_rwf: done.amount_rwf,
      order_id: done.order_id || null,
      taxi_booking_id: done.taxi_booking_id || null,
      ...(done.neighbour_booking_id ? { neighbour_booking_id: done.neighbour_booking_id } : {}),
      customer_id: done.customer_id,
      reference: reference || done.order_number || '',
      description: `Refund for ${done.order_number} sent to ${destinationLabel(done.destination)}`,
      metadata: { refund_id: String(done._id), kind: done.kind || 'order_cancelled' },
    });
    // Only a cancellation refunds the order; a reduced delivery fee gives part
    // of the money back and the order goes on.
    if (done.kind === 'taxi_booking') {
      await require('./taxi/taxiMoneyService').onRefundSent(done);
    } else if (done.kind === 'neighbour_booking') {
      await require('./nearbyServicesService').onRefundSent(done);
    } else if ((done.kind || 'order_cancelled') === 'order_cancelled') {
      await orderRepository.update(done.order_id, { payment_status: 'refunded' });
      const payment = await paymentRepository.findLatestByOrder(done.order_id);
      if (payment && payment.status === 'successful') await paymentRepository.update(payment._id, { status: 'refunded' });
    }

    this.#notifyCustomer(done, 'Refund sent', `${formatRwf(done.amount_rwf)} for ${done.order_number} was sent back to your ${destinationLabel(done.destination)}${reference ? ` (ref ${reference})` : ''}.`);
    return done;
  }

  async #fail(refund, { reason, admin = null }) {
    const failed = await refundRepository.transition(refund._id, ['pending'], {
      status: 'failed',
      failure_reason: reason,
      failed_at: new Date(),
      processed_by: admin?._id || null,
      $inc: { attempts: 1 },
    });
    if (!failed) {
      throw ApiError.conflict('This refund was just updated by someone else.', 'REFUND_CHANGED');
    }
    this.#notifyCustomer(
      failed,
      'Refund could not be sent',
      `We could not send ${formatRwf(failed.amount_rwf)} for ${failed.order_number} to ${destinationLabel(failed.destination)}${reason ? ` (${reason})` : ''}. Open the order to give another mobile money number.`
    );
    return failed;
  }

  #notifyCustomer(refund, title, body) {
    runInBackground('refundService: notifyCustomerOrder', notificationService
      .notifyCustomerOrder(refund.customer_id, {
        orderId: refund.order_id,
        orderNumber: refund.order_number,
        title,
        body,
        type: 'refund_update',
        ...(refund.taxi_booking_id ? { link: `/taxi/bookings/${refund.taxi_booking_id}` } : {}),
        ...(refund.neighbour_booking_id ? { link: `/neighbour/services?booking=${refund.neighbour_booking_id}` } : {}),
      }));
  }

  /* ------------------------------ customers ------------------------------ */

  async forOrder(orderId) {
    return serializeRefund(await refundRepository.findByOrder(orderId));
  }

  async listForCustomer(customerId) {
    const refunds = await refundRepository.listByCustomer(customerId);
    return { refunds: refunds.map((refund) => serializeRefund(refund)) };
  }

  /** The customer gives the mobile money number to send the refund to. */
  async changeDestination(customerId, orderId, body = {}) {
    parseObjectId(orderId, 'order_id');
    const refund = await refundRepository.findForCustomer(customerId, orderId);
    if (!refund) throw ApiError.notFound('This order has no refund.', 'REFUND_NOT_FOUND');
    if (refund.status === 'completed') {
      throw ApiError.conflict('This refund was already sent.', 'REFUND_COMPLETED');
    }
    const phone = normalizePhone(body.phone);
    if (!MOBILE_MONEY_PHONE.test(phone)) {
      throw ApiError.badRequest('Enter a valid MTN or Airtel mobile money number.', {
        phone: 'expected a number like 0788123456',
      });
    }
    const updated = await refundRepository.transition(refund._id, ['pending', 'failed'], {
      status: 'pending',
      destination: { type: 'mobile_money', phone, card_last4: '' },
      failure_reason: '',
    });
    if (!updated) throw ApiError.conflict('This refund was already sent.', 'REFUND_COMPLETED');

    const sent = await this.#tryAutomatic(updated);
    if (!sent) {
      runInBackground('refundService: notifyAdmin', notificationService
        .notifyAdmin({
          type: 'refund_update',
          title: refund.status === 'failed' ? 'Refund ready to retry' : 'Refund number changed',
          body: `The customer wants ${formatRwf(updated.amount_rwf)} for ${updated.order_number} sent to ${destinationLabel(updated.destination)}.`,
          orderId: updated.order_id,
          link: `/admin-dashboard/refunds?refund=${updated._id}`,
        }));
    }
    return { refund: serializeRefund(sent || updated) };
  }

  /* -------------------------------- admins -------------------------------- */

  async adminList(query = {}) {
    const { limit, page, offset } = parseAdminListQuery(query, {
      defaultLimit: config.admin.limits.listDefault,
      maxLimit: config.admin.limits.listMax,
    });
    const status = parseEnum(query.status, REFUND_STATUSES, 'status');
    const search = typeof query.search === 'string' ? query.search.trim().slice(0, 60) : '';
    const [{ refunds, total }, totals] = await Promise.all([
      refundRepository.adminList({ status, search, limit, offset }),
      refundRepository.totals(),
    ]);
    return {
      items: refunds.map((refund) => serializeRefund(refund, { admin: true })),
      total,
      page,
      limit,
      summary: totals,
      payout_service: { automatic: Boolean(activeProvider().automatic), label: activeProvider().label },
    };
  }

  /**
   * Admin decision on a refund:
   *  - completed: the money was sent back (reference required)
   *  - failed:    it could not be sent (reason); the customer is asked for
   *               another number. Still owed.
   *  - pending:   retry a failed refund
   */
  async adminUpdate(refundId, { status, reference, reason } = {}, admin, req) {
    parseObjectId(refundId, 'refund_id');
    const next = parseEnum(status, REFUND_STATUSES, 'status');
    if (!next) {
      throw ApiError.badRequest('status is required.', { status: `expected one of: ${REFUND_STATUSES.join(', ')}` });
    }
    const refund = await refundRepository.findById(refundId);
    if (!refund) throw ApiError.notFound('Refund not found.', 'REFUND_NOT_FOUND');
    if (refund.status === 'completed') {
      throw ApiError.conflict('This refund was already sent and cannot be changed.', 'REFUND_COMPLETED');
    }

    let updated;
    if (next === 'completed') {
      if (refund.status !== 'pending') {
        throw ApiError.conflict('Retry the refund before marking it sent.', 'REFUND_NOT_PENDING');
      }
      const cleanReference = parseOptionalText(reference, { field: 'reference', max: 120 }) || '';
      if (!cleanReference) {
        throw ApiError.badRequest('Enter the transaction reference of the money you sent back.', {
          reference: 'required (e.g. the MoMo transaction id)',
        });
      }
      // No SMS code: this records a transfer the admin already made by hand
      // (the reference is the proof), it doesn't move money itself.
      updated = await this.#complete(refund, { reference: cleanReference, admin });
    } else if (next === 'failed') {
      if (refund.status !== 'pending') {
        throw ApiError.conflict('This refund is already marked failed.', 'REFUND_NOT_PENDING');
      }
      const cleanReason = parseOptionalText(reason, { field: 'reason', max: 200 }) || '';
      if (!cleanReason) {
        throw ApiError.badRequest('Say why the refund could not be sent.', { reason: 'required' });
      }
      updated = await this.#fail(refund, { reason: cleanReason, admin });
    } else {
      if (refund.status !== 'failed') {
        throw ApiError.conflict('Only a failed refund can be retried.', 'REFUND_NOT_FAILED');
      }
      updated = await refundRepository.transition(refund._id, ['failed'], { status: 'pending', failure_reason: '' });
      if (!updated) throw ApiError.conflict('This refund was just updated by someone else.', 'REFUND_CHANGED');
    }

    await adminActionLogService.record(
      admin,
      {
        action: `refund.${next}`,
        target_type: 'refund',
        target_id: refundId,
        target_label: refund.order_number,
        metadata: { amount_rwf: refund.amount_rwf, reference: updated.reference || undefined, reason: updated.failure_reason || undefined },
      },
      req
    );
    return { refund: serializeRefund(updated, { admin: true }) };
  }
}

module.exports = new RefundService();
module.exports.serializeRefund = serializeRefund;
