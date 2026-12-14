const mongoose = require('mongoose');
const ApiError = require('../../utils/ApiError');
const { ProductReturn, Order, Product, StockMovement, Counter, Refund } = require('../../models');
const { quantityLabel } = require('../../utils/productUnits');
const activity = require('./activityService');

const oid = (id, field) => {
  if (!mongoose.isValidObjectId(id)) throw ApiError.badRequest(`${field} is invalid.`, { [field]: 'expected an id' });
  return new mongoose.Types.ObjectId(String(id));
};
const actorOf = (kitchen) => kitchen.actor || { type: 'system', id: null, name: '' };
const CONDITIONS = ['resellable', 'damaged'];

/**
 * Returns: products a customer brings back from a finished shop order.
 *
 * Money, for orders paid in the app (already settled: the shop was credited
 * its share and the platform its commission): the refund R goes back to the
 * customer through the refunds queue; the shop's balance gives back R less
 * the commission on it, and the platform gives back that commission. Owed to
 * the shop −(R−c), owner's commission −c, refunds owed +R: the books balance.
 * Orders paid in person are refunded by the shop at the till.
 */
class ReturnService {
  #serialize(r, kitchen) {
    return {
      id: String(r._id),
      number: r.number,
      order_id: String(r.order_id),
      order_number: r.order_number,
      status: r.status,
      reason: r.reason,
      refund_rwf: r.refund_rwf,
      refund_via: r.refund_via,
      lines: r.lines.map((l) => ({
        id: String(l._id),
        item_id: String(l.item_id),
        name: l.name,
        quantity: l.quantity,
        quantity_label: quantityLabel(l.quantity, l.unit || 'piece', l.unit_amount || 1),
        condition: l.condition,
        refund_rwf: l.refund_rwf,
      })),
      created_by: r.created_by?.name || '',
      created_at: r.created_at,
      decided_by: r.decided_by?.name || '',
      decided_at: r.decided_at,
      rejection_reason: r.rejection_reason || '',
      can_decide: r.status === 'pending' && kitchen.can('returns.approve') && (kitchen.isAdmin || r.created_by?.id !== actorOf(kitchen).id),
    };
  }

  async #order(kitchen, orderId) {
    const order = await Order.findOne({ _id: oid(orderId, 'order_id'), vendor_id: kitchen.vendorId }).lean();
    if (!order) throw ApiError.notFound('Order not found.', 'ORDER_NOT_FOUND');
    return order;
  }

  /** Quantities of each order line already returned or waiting for approval. */
  async #taken(order) {
    const pending = await ProductReturn.find({ order_id: order._id, status: 'pending' }).lean();
    const taken = new Map((order.items || []).map((i) => [String(i._id), i.returned_quantity || 0]));
    for (const r of pending) for (const l of r.lines) taken.set(String(l.item_id), (taken.get(String(l.item_id)) || 0) + l.quantity);
    return taken;
  }

  /** How the money goes back, and the most that can still go back through the app. */
  async #money(order) {
    const viaApp = order.payment_status === 'paid' && order.payment_method !== 'in_person';
    if (!viaApp) return { via: 'till', left: Infinity };
    const paid = Math.round(Number(order.amount_paid_rwf ?? order.total_rwf) || 0);
    const refunded = await require('../../repositories/refundRepository').totalForOrder(order._id);
    const pending = await ProductReturn.aggregate([{ $match: { order_id: order._id, status: 'pending', refund_via: 'app' } }, { $group: { _id: null, n: { $sum: '$refund_rwf' } } }]);
    return { via: 'app', left: Math.max(0, paid - (order.delivery_fee_rwf || 0) - refunded - (pending[0]?.n || 0)) };
  }

  /**
   * GET /vendor/store/orders/:order_id/returnable — the finished order's
   * product lines and how much of each can still come back, with its price.
   */
  async returnable(kitchen, orderId) {
    const order = await this.#order(kitchen, orderId);
    const taken = await this.#taken(order);
    const money = await this.#money(order);
    const eligible = order.status === 'delivered';
    return {
      order_id: String(order._id),
      order_number: order.order_number,
      eligible,
      why_not: eligible ? null : 'Products can come back once the order was collected or delivered.',
      refund_via: money.via,
      lines: (order.items || [])
        .filter((i) => i.item_type === 'product' && i.service_status !== 'cancelled')
        .map((i) => {
          const left = Math.max(0, i.quantity - (taken.get(String(i._id)) || 0));
          return {
            item_id: String(i._id),
            name: i.name,
            quantity: i.quantity,
            quantity_label: quantityLabel(i.quantity, i.unit || 'piece', i.unit_amount || 1),
            returnable: left,
            price_per_step_rwf: Math.floor((i.subtotal_rwf || 0) / i.quantity),
            unit: i.unit || 'piece',
            unit_amount: i.unit_amount || 1,
          };
        }),
    };
  }

  /**
   * POST /vendor/store/returns { order_id, reason, lines: [{ item_id, quantity, condition, refund_rwf? }] }
   * Records a return waiting for approval. Each line gives back at most what
   * that quantity cost (less, if the shop gives a partial refund).
   */
  async create(kitchen, body = {}) {
    const order = await this.#order(kitchen, body.order_id);
    if (order.status !== 'delivered') throw ApiError.conflict('Products can come back once the order was collected or delivered.', 'ORDER_NOT_FINISHED');
    const reason = String(body.reason || '').trim().slice(0, 300);
    if (!reason) throw ApiError.badRequest('Say why the products came back.', { reason: 'required' });
    if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 100) throw ApiError.badRequest('Pick what came back.', { lines: 'expected a list' });
    const taken = await this.#taken(order);
    const money = await this.#money(order);
    if (money.via === 'app') {
      const sent = await Refund.findOne({ order_id: order._id, kind: 'return', status: { $ne: 'pending' } }).lean();
      if (sent) throw ApiError.conflict('A refund for an earlier return on this order was already sent. Contact KitchenLink to refund more.', 'RETURN_REFUND_SENT');
    }
    const seen = new Set();
    const lines = body.lines.map((raw, n) => {
      const item = (order.items || []).find((i) => String(i._id) === String(raw?.item_id) && i.item_type === 'product' && i.service_status !== 'cancelled');
      if (!item) throw ApiError.badRequest('That product is not on this order.', { [`lines[${n}].item_id`]: 'unknown line' });
      if (seen.has(String(item._id))) throw ApiError.badRequest('Each product once per return.', { [`lines[${n}].item_id`]: 'duplicate' });
      seen.add(String(item._id));
      const quantity = Number(raw.quantity);
      const left = item.quantity - (taken.get(String(item._id)) || 0);
      if (!Number.isInteger(quantity) || quantity < 1) throw ApiError.badRequest('Quantities are whole steps (1, 2, 3…).', { [`lines[${n}].quantity`]: 'expected a whole number' });
      if (quantity > left) throw ApiError.badRequest(`Only ${left} of ${item.name} can still come back.`, { [`lines[${n}].quantity`]: `at most ${left}` });
      if (!CONDITIONS.includes(raw.condition)) throw ApiError.badRequest('Say whether it can be sold again.', { [`lines[${n}].condition`]: 'resellable or damaged' });
      const most = Math.floor(((item.subtotal_rwf || 0) * quantity) / item.quantity);
      let refund = most;
      if (raw.refund_rwf !== undefined && raw.refund_rwf !== null && raw.refund_rwf !== '') {
        refund = Number(raw.refund_rwf);
        if (!Number.isInteger(refund) || refund < 0 || refund > most) throw ApiError.badRequest(`The refund for ${item.name} is at most RWF ${most}.`, { [`lines[${n}].refund_rwf`]: `0-${most}` });
      }
      return { item_id: item._id, product_id: item.product_id, variant_id: item.variant_id || null, name: item.name, quantity, unit: item.unit || 'piece', unit_amount: item.unit_amount || 1, condition: raw.condition, refund_rwf: refund };
    });
    const total = lines.reduce((s, l) => s + l.refund_rwf, 0);
    if (money.via === 'app' && total > money.left) throw ApiError.conflict(`At most RWF ${money.left} of this order can still be refunded.`, 'REFUND_TOO_LARGE');
    const r = await ProductReturn.create({
      vendor_id: kitchen.vendorId,
      number: `RT-${String(await Counter.next(`return:${kitchen.vendorId}`)).padStart(4, '0')}`,
      order_id: order._id,
      order_number: order.order_number,
      customer_id: order.customer_id || null,
      reason,
      lines,
      refund_rwf: total,
      refund_via: money.via,
      created_by: actorOf(kitchen),
    });
    await activity.record(kitchen, { action: 'store.return_recorded', target_type: 'return', target_id: r._id, summary: `Recorded return ${r.number} on ${order.order_number} (RWF ${total})` });
    await require('./alertService').emit(kitchen.vendorId, 'store', { title: `Return ${r.number} to approve`, body: `${order.order_number}: RWF ${total}`, link: '/vendor-dashboard/store?tab=returns', permission: 'returns.approve' });
    return this.#serialize(r.toObject(), kitchen);
  }

  async list(kitchen, query = {}) {
    const filter = { vendor_id: kitchen.vendorId };
    if (['pending', 'approved', 'rejected'].includes(query.status)) filter.status = query.status;
    const rows = await ProductReturn.find(filter).sort({ created_at: -1 }).limit(100).lean();
    return { returns: rows.map((r) => this.#serialize(r, kitchen)) };
  }

  async #pending(kitchen, id) {
    const r = await ProductReturn.findOne({ _id: oid(id, 'return_id'), vendor_id: kitchen.vendorId }).lean();
    if (!r) throw ApiError.notFound('Return not found.', 'RETURN_NOT_FOUND');
    if (r.status !== 'pending') throw ApiError.conflict(`This return was already ${r.status}.`, 'RETURN_DECIDED');
    if (!kitchen.isAdmin && r.created_by?.id && r.created_by.id === actorOf(kitchen).id) throw ApiError.forbidden('Someone else approves the return you recorded.', 'RETURN_SELF_APPROVAL');
    return r;
  }

  /** POST /vendor/store/returns/:id/approve — stock back (resellable) and money back. */
  async approve(kitchen, id) {
    const r = await this.#pending(kitchen, id);
    const order = await Order.findById(r.order_id).lean();
    // Re-check what is left now (another return may have been approved meanwhile).
    for (const l of r.lines) {
      const item = (order.items || []).find((i) => String(i._id) === String(l.item_id));
      if (!item || (item.returned_quantity || 0) + l.quantity > item.quantity) throw ApiError.conflict(`${l.name} was already returned.`, 'RETURN_TOO_LARGE');
    }
    const claimed = await ProductReturn.findOneAndUpdate({ _id: r._id, status: 'pending' }, { $set: { status: 'approved', decided_by: actorOf(kitchen), decided_at: new Date() } }, { returnDocument: 'after' }).lean();
    if (!claimed) throw ApiError.conflict('This return was just decided.', 'RETURN_DECIDED');

    // The order remembers what came back (so it is never returned twice).
    for (const l of r.lines) await Order.updateOne({ _id: order._id, 'items._id': l.item_id }, { $inc: { 'items.$.returned_quantity': l.quantity } });

    // Resellable products go back on the shelf.
    for (const l of r.lines.filter((x) => x.condition === 'resellable' && x.product_id)) {
      const p = await Product.findOneAndUpdate(
        { _id: l.product_id, vendor_id: kitchen.vendorId, track_stock: { $ne: false }, ...(l.variant_id ? { 'variants._id': l.variant_id } : {}) },
        { $inc: l.variant_id ? { 'variants.$.stock': l.quantity } : { stock: l.quantity } },
        { returnDocument: 'after' }
      ).lean();
      if (!p) continue;
      await StockMovement.create({
        vendor_id: kitchen.vendorId,
        product_id: l.product_id,
        variant_id: l.variant_id,
        delta: l.quantity,
        quantity_after: l.variant_id ? (p.variants || []).find((v) => String(v._id) === String(l.variant_id))?.stock ?? null : p.stock,
        reason: 'return',
        return_id: r._id,
        order_id: order._id,
        order_number: order.order_number,
        note: `Return ${r.number}`,
        actor: actorOf(kitchen),
      });
    }

    let money = {};
    if (r.refund_via === 'app' && r.refund_rwf > 0) {
      const commission = Math.round((r.refund_rwf * (order.commission_percent || 0)) / 100);
      const shopShare = r.refund_rwf - commission;
      const vendorRepository = require('../../repositories/vendorRepository');
      const transactionRepository = require('../../repositories/transactionRepository');
      await vendorRepository.incrementSales(order.vendor_id, { totalRwf: -r.refund_rwf, balanceRwf: -shopShare });
      await transactionRepository.create({
        type: 'vendor_earning', direction: 'internal', status: 'settled', amount_rwf: -shopShare, order_id: order._id, vendor_id: order.vendor_id,
        reference: r.number, description: `Return ${r.number} on ${order.order_number}: given back to the customer`,
        metadata: { return_id: String(r._id), refund_rwf: r.refund_rwf, commission_rwf: commission },
      });
      if (commission) {
        await transactionRepository.create({
          type: 'commission', direction: 'internal', status: 'settled', amount_rwf: -commission, order_id: order._id,
          reference: r.number, description: `Commission returned on return ${r.number} (${order.order_number})`,
          metadata: { return_id: String(r._id), commission_percent: order.commission_percent || 0 },
        });
      }
      await require('../refundService').openItemRefund(order, { amountRwf: r.refund_rwf, reason: `Return ${r.number}: ${r.reason}`.slice(0, 200), kind: 'return' });
      money = { vendor_debit_rwf: shopShare, commission_returned_rwf: commission };
      await ProductReturn.updateOne({ _id: r._id }, { $set: money });
    }
    // Paid at the till: the money the shop gives back is a refund on the sale's bill, so the cashier's till counts it.
    if (r.refund_via === 'till' && r.refund_rwf > 0 && order.invoice_id) {
      const { Invoice } = require('../../models');
      await Invoice.updateOne({ _id: order.invoice_id }, { $push: { refunds: { amount_rwf: r.refund_rwf, method: 'cash', reason: `Return ${r.number}`, by: actorOf(kitchen), at: new Date() } } });
      await require('./invoiceService').recalc(order.invoice_id);
    }
    if (order.customer_id) {
      await require('../notificationService').notifyCustomerOrder(order.customer_id, {
        orderId: order._id,
        orderNumber: order.order_number,
        title: 'Your return was accepted',
        body: r.refund_via === 'app' ? `RWF ${r.refund_rwf} is on its way back to you.` : `The shop gives you RWF ${r.refund_rwf} back.`,
        type: 'order_update',
      }).catch(() => null);
    }
    await activity.record(kitchen, { action: 'store.return_approved', target_type: 'return', target_id: r._id, summary: `Approved return ${r.number} (RWF ${r.refund_rwf}${r.refund_via === 'till' ? ', paid at the till' : ''})` });
    return this.#serialize({ ...claimed, ...money }, kitchen);
  }

  async reject(kitchen, id, body = {}) {
    const r = await this.#pending(kitchen, id);
    const reason = String(body.reason || '').trim().slice(0, 300);
    if (!reason) throw ApiError.badRequest('Say why the return is refused.', { reason: 'required' });
    const saved = await ProductReturn.findOneAndUpdate({ _id: r._id, status: 'pending' }, { $set: { status: 'rejected', rejection_reason: reason, decided_by: actorOf(kitchen), decided_at: new Date() } }, { returnDocument: 'after' }).lean();
    if (!saved) throw ApiError.conflict('This return was just decided.', 'RETURN_DECIDED');
    await activity.record(kitchen, { action: 'store.return_rejected', target_type: 'return', target_id: r._id, summary: `Refused return ${r.number}: ${reason}` });
    return this.#serialize(saved, kitchen);
  }
}

module.exports = new ReturnService();
