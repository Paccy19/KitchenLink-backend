const ApiError = require('../utils/ApiError');
const { Order, Product, Vendor } = require('../models');
const storeStock = require('./kitchen/storeStock');
const notificationService = require('./notificationService');
const { quantityLabel } = require('../utils/productUnits');
const { serviceOf, typeCodesFor } = require('../config/vendorTypes');

const isObjectId = (id) => /^[a-f0-9]{24}$/i.test(String(id || ''));
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').slice(0, 60);

/**
 * GROCERIES on top of the store module: an item that ran out after the
 * order (replaced when the customer allowed it, never for more money; or
 * taken off and refunded), and product search across every grocery shop.
 */
class GroceryService {
  /**
   * POST /vendor/store/orders/:order_id/items/:item_id/unavailable
   * { substitute_product_id?, substitute_variant_id? }
   *
   * Without a substitute the item comes off the order. With one (only when
   * the customer chose "replace with something similar") it is replaced: the
   * customer pays the lower of the two prices. Paid orders get the difference
   * refunded (refunds queue); unpaid orders simply cost less.
   */
  async itemUnavailable(kitchen, orderId, itemId, body = {}) {
    if (!isObjectId(orderId) || !isObjectId(itemId)) throw ApiError.notFound('Order not found.', 'ORDER_NOT_FOUND');
    const order = await Order.findOne({ _id: orderId, vendor_id: kitchen.vendorId }).lean();
    if (!order) throw ApiError.notFound('Order not found.', 'ORDER_NOT_FOUND');
    if (['delivered', 'cancelled'].includes(order.status)) throw ApiError.conflict('This order is finished.', 'ORDER_CLOSED');
    const item = (order.items || []).find((i) => String(i._id) === String(itemId) && i.item_type === 'product');
    if (!item || item.service_status === 'cancelled') throw ApiError.notFound('This item is not on the order.', 'ITEM_NOT_FOUND');
    const ticket = (order.tickets || []).find((t) => t.kind === 'store');
    if (ticket && ['ready', 'cancelled'].includes(ticket.status)) throw ApiError.conflict('This order is already packed.', 'ORDER_PACKED');
    if (order.payment_status === 'paid' && order.settlement_status && order.settlement_status !== 'held') {
      throw ApiError.conflict('This order was already settled: contact KitchenLink to refund an item.', 'ORDER_SETTLED');
    }

    let replacement = null;
    if (body.substitute_product_id) {
      if (item.substitution !== 'similar') {
        throw ApiError.conflict("The customer asked not to replace this item: take it off instead.", 'SUBSTITUTION_NOT_ALLOWED');
      }
      if (!isObjectId(body.substitute_product_id)) throw ApiError.badRequest('substitute_product_id is invalid.', { substitute_product_id: 'a product id' });
      if (String(body.substitute_product_id) === String(item.product_id) && !body.substitute_variant_id) {
        throw ApiError.badRequest('Choose a different product.', { substitute_product_id: 'not the same product' });
      }
      // Takes the substitute's stock now (refused when it is sold out too).
      [replacement] = await storeStock.reserve(kitchen.vendorId, [{ product_id: body.substitute_product_id, variant_id: body.substitute_variant_id || null, quantity: item.quantity }]);
    }

    const charged = replacement ? Math.min(item.subtotal_rwf, replacement.subtotal_rwf) : 0;
    const reduction = item.subtotal_rwf - charged;
    const items = order.items.map((i) => {
      if (String(i._id) !== String(item._id)) return i;
      if (!replacement) return { ...i, service_status: 'cancelled', unavailable: true };
      return {
        ...i,
        product_id: replacement.product_id,
        variant_id: replacement.variant_id,
        variant_name: replacement.variant_name,
        sku: replacement.sku,
        name: replacement.name,
        image_url: replacement.image_url,
        unit: replacement.unit,
        unit_amount: replacement.unit_amount,
        price_rwf: Math.floor(charged / i.quantity),
        subtotal_rwf: charged,
        stock_reserved: replacement.stock_reserved,
        substituted_for: i.name,
      };
    });

    if (!items.some((i) => i.service_status !== 'cancelled')) {
      // Nothing left: the order is cancelled (refunded in full as usual).
      if (replacement) await storeStock.release([replacement]);
      const vendor = await Vendor.findById(kitchen.vendorId).lean();
      await require('./vendorOrderService').applyStatus(vendor, order, 'cancelled', { note: `${item.name} is not available and nothing else was ordered`, actor: kitchen.actor });
      await this.#tellCustomer(order, `${item.name} is not available, so your order was cancelled and refunded.`);
      return { order_id: String(order._id), cancelled: true, refund_rwf: order.payment_status === 'paid' ? order.total_rwf : 0 };
    }

    const subtotal = Math.max(0, (order.subtotal_rwf || 0) - reduction);
    const set = {
      items,
      subtotal_rwf: subtotal,
      total_rwf: Math.max(0, (order.total_rwf || 0) - reduction),
    };
    if (order.payment_status === 'paid' && reduction > 0) {
      const settlementService = require('./settlementService');
      const split = settlementService.splitForPercent({ ...order, subtotal_rwf: subtotal }, order.commission_percent || 0);
      Object.assign(set, { amount_paid_rwf: order.amount_paid_rwf ?? order.total_rwf, commission_rwf: split.commissionRwf, vendor_payout_rwf: split.vendorPayout });
    }
    const note = replacement
      ? `${item.name} replaced by ${replacement.name}${reduction ? ` (${reduction} RWF less)` : ''}`
      : `${item.name} not available: taken off (${reduction} RWF)`;
    const saved = await Order.findOneAndUpdate(
      { _id: order._id, updated_at: order.updated_at },
      { $set: set, $push: { status_history: { status: order.status, at: new Date(), note } } },
      { returnDocument: 'after' }
    ).lean();
    if (!saved) {
      if (replacement) await storeStock.release([replacement]);
      throw ApiError.conflict('This order just changed. Refresh and try again.', 'ORDER_CHANGED');
    }

    // Stock: the original goes back on the shelf, the substitute leaves it.
    await storeStock.release([item]);
    await storeStock.logMovements(kitchen.vendorId, [item], { reason: 'substitution', sign: 1, order: saved, note: replacement ? `Replaced by ${replacement.name}` : 'Not available: taken off the order', actor: kitchen.actor });
    if (replacement) await storeStock.logMovements(kitchen.vendorId, [replacement], { reason: 'substitution', sign: -1, order: saved, note: `Instead of ${item.name}`, actor: kitchen.actor });

    if (order.payment_status === 'paid' && reduction > 0) {
      await require('./refundService').openItemRefund(saved, { amountRwf: reduction, reason: note });
    }
    await require('./kitchen/invoiceService').syncOrderLines(order._id).catch(() => null);
    const vendor = await Vendor.findById(kitchen.vendorId).lean();
    await require('./kitchen/ticketService').syncParent(vendor, saved).catch(() => null);
    await this.#tellCustomer(saved, replacement
      ? `${item.name} ran out, so the shop packed ${replacement.name} instead${reduction ? `: ${reduction} RWF less${order.payment_status === 'paid' ? ', refunded to you' : ''}` : ' at the same price'}.`
      : `${item.name} ran out and was taken off your order${reduction && order.payment_status === 'paid' ? `: ${reduction} RWF is refunded to you` : ''}.`);
    return { order_id: String(saved._id), cancelled: false, refund_rwf: order.payment_status === 'paid' ? reduction : 0, total_rwf: saved.total_rwf };
  }

  async #tellCustomer(order, body) {
    if (!order.customer_id) return;
    await notificationService.notifyCustomerOrder(order.customer_id, { orderId: order._id, orderNumber: order.order_number, title: 'A change to your groceries', body, type: 'order_update' }).catch(() => null);
  }

  /**
   * GET /grocery/products?q&category&limit — products of every open grocery
   * shop matching a search (or a category name), cheapest per unit first.
   */
  async searchProducts(query = {}) {
    const q = String(query.q || '').trim();
    const category = String(query.category || '').trim();
    if (q.length < 2 && !category) return { products: [] };
    const shops = await Vendor.find({ vendor_type: { $in: typeCodesFor('grocery') }, is_active: true, deleted_at: null }).select('name vendor_type is_open').lean();
    const shopIds = shops.map((s) => s._id);
    const filter = { vendor_id: { $in: shopIds }, deleted_at: null, status: 'published' };
    if (q.length >= 2) {
      const re = { $regex: escapeRe(q), $options: 'i' };
      filter.$or = [{ name: re }, { brand: re }, { description: re }];
    }
    if (category) {
      const { ProductCategory } = require('../models');
      const cats = await ProductCategory.find({ vendor_id: { $in: shopIds }, deleted_at: null, name: { $regex: `^${escapeRe(category)}$`, $options: 'i' } }).select('_id').lean();
      filter.category_id = { $in: cats.map((c) => c._id) };
    }
    const limit = Math.min(60, Math.max(1, Number(query.limit) || 30));
    const products = await Product.find(filter).limit(200).lean();
    const byShop = new Map(shops.map((s) => [String(s._id), s]));
    return {
      products: products
        .map((p) => {
          const shop = byShop.get(String(p.vendor_id));
          const left = storeStock.available(p);
          return {
            id: String(p._id),
            name: p.name,
            brand: p.brand || '',
            image_url: p.image_url || p.images?.[0] || '',
            price_rwf: p.price_rwf,
            unit: p.unit || 'piece',
            unit_amount: p.unit_amount || 1,
            step_label: quantityLabel(1, p.unit || 'piece', p.unit_amount || 1),
            unit_price_rwf: Math.round(p.price_rwf / (p.unit_amount || 1)),
            has_variants: (p.variants || []).length > 0,
            in_stock: left === null || left > 0,
            shop: { id: String(shop._id), name: shop.name, is_open: shop.is_open !== false, service: serviceOf(shop.vendor_type) },
          };
        })
        .sort((a, b) => Number(b.in_stock) - Number(a.in_stock) || a.unit_price_rwf - b.unit_price_rwf)
        .slice(0, limit),
    };
  }
}

module.exports = new GroceryService();
