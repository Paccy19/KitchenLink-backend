const ApiError = require('../utils/ApiError');
const { escapeRegex } = require('../utils/regex');
const { Order, Product, Vendor } = require('../models');
const storeStock = require('./kitchen/storeStock');
const notificationService = require('./notificationService');
const { quantityLabel, WEIGHT_OR_VOLUME } = require('../utils/productUnits');

const round = (n) => Math.round(n * 1000) / 1000;
const { serviceOf, listedTypeCodes } = require('../config/vendorTypes');

const isObjectId = (id) => /^[a-f0-9]{24}$/i.test(String(id || ''));
const escapeRe = (s) => escapeRegex(s).slice(0, 60);

/**
 * GROCERIES on top of the store module: an item that ran out after the
 * order (replaced when the customer allowed it, never for more money; or
 * taken off and refunded), and product search across every grocery shop.
 */
class GroceryService {
  /** An order and one of its product lines that may still change (not packed, not settled). */
  async #load(filter, itemId) {
    if (!isObjectId(filter._id) || !isObjectId(itemId)) throw ApiError.notFound('Order not found.', 'ORDER_NOT_FOUND');
    const order = await Order.findOne(filter).lean();
    if (!order) throw ApiError.notFound('Order not found.', 'ORDER_NOT_FOUND');
    if (['delivered', 'cancelled'].includes(order.status)) throw ApiError.conflict('This order is finished.', 'ORDER_CLOSED');
    const item = (order.items || []).find((i) => String(i._id) === String(itemId) && i.item_type === 'product');
    if (!item || item.service_status === 'cancelled') throw ApiError.notFound('This item is not on the order.', 'ITEM_NOT_FOUND');
    const ticket = (order.tickets || []).find((t) => t.kind === 'store');
    if (ticket && ['ready', 'cancelled'].includes(ticket.status)) throw ApiError.conflict('This order is already packed.', 'ORDER_PACKED');
    if (order.payment_status === 'paid' && order.settlement_status && order.settlement_status !== 'held') {
      throw ApiError.conflict('This order was already settled: contact KitchenLink to refund an item.', 'ORDER_SETTLED');
    }
    return { order, item };
  }

  /**
   * POST /vendor/store/orders/:order_id/items/:item_id/unavailable
   * { substitute_product_id?, substitute_variant_id? }
   *
   * Without a substitute the item comes off the order (refunded). With one:
   *  - 'similar': replaced now; the customer pays the lower of the two prices;
   *  - 'ask': offered to the customer, whose yes or no decides (its stock is set aside meanwhile);
   *  - 'none': refused, take it off instead.
   */
  async itemUnavailable(kitchen, orderId, itemId, body = {}) {
    const { order, item } = await this.#load({ _id: orderId, vendor_id: kitchen.vendorId }, itemId);
    if (!body.substitute_product_id) return this.#remove(kitchen.vendorId, kitchen.actor, order, item, { why: 'not available' });

    kitchen.assert('picking.propose_substitution');
    if (!['similar', 'ask'].includes(item.substitution)) {
      throw ApiError.conflict('The customer asked not to replace this item: take it off instead.', 'SUBSTITUTION_NOT_ALLOWED');
    }
    if (item.proposed_substitute) throw ApiError.conflict('A replacement is already waiting for the customer. Take the item off to cancel it.', 'SUBSTITUTE_PENDING');
    if (!isObjectId(body.substitute_product_id)) throw ApiError.badRequest('substitute_product_id is invalid.', { substitute_product_id: 'a product id' });
    if (String(body.substitute_product_id) === String(item.product_id) && String(body.substitute_variant_id || '') === String(item.variant_id || '')) {
      throw ApiError.badRequest('Choose a different product.', { substitute_product_id: 'not the same product' });
    }
    // Takes the substitute's stock now (refused when it is sold out too).
    const [replacement] = await storeStock.reserve(kitchen.vendorId, [{ product_id: body.substitute_product_id, variant_id: body.substitute_variant_id || null, quantity: item.quantity }]);
    if (item.substitution === 'similar') return this.#replace(kitchen.vendorId, kitchen.actor, order, item, replacement);

    // 'ask': offer it and wait.
    const proposal = {
      product_id: replacement.product_id,
      variant_id: replacement.variant_id,
      variant_name: replacement.variant_name,
      sku: replacement.sku,
      name: replacement.name,
      image_url: replacement.image_url,
      unit: replacement.unit,
      unit_amount: replacement.unit_amount,
      price_rwf: replacement.price_rwf,
      subtotal_rwf: replacement.subtotal_rwf,
      stock_reserved: replacement.stock_reserved,
      proposed_at: new Date(),
    };
    const saved = await Order.findOneAndUpdate(
      { _id: order._id, updated_at: order.updated_at, items: { $elemMatch: { _id: item._id, proposed_substitute: null } } },
      { $set: { 'items.$.proposed_substitute': proposal }, $push: { status_history: { status: order.status, at: new Date(), note: `${item.name} ran out: ${replacement.name} offered, waiting for the customer` } } },
      { returnDocument: 'after' }
    ).lean();
    if (!saved) {
      await storeStock.release([replacement]);
      throw ApiError.conflict('This order just changed. Refresh and try again.', 'ORDER_CHANGED');
    }
    await storeStock.logMovements(kitchen.vendorId, [replacement], { reason: 'substitution', sign: -1, order: saved, note: `Set aside: offered instead of ${item.name}`, actor: kitchen.actor });
    const cost = Math.min(item.subtotal_rwf, replacement.subtotal_rwf);
    await this.#tellCustomer(saved, `${item.name} ran out. The shop can pack ${replacement.name} instead (${cost} RWF${cost < item.subtotal_rwf ? `, ${item.subtotal_rwf - cost} RWF less` : ', the same price'}). Open your order to say yes or no.`, 'Can we replace an item?');
    return { order_id: String(saved._id), proposed: true, cancelled: false, refund_rwf: 0, total_rwf: saved.total_rwf };
  }

  /**
   * POST /orders/:order_id/items/:item_id/substitution { accept } — the
   * customer answers the shop's offer: yes packs the replacement (never for
   * more), no takes the item off and refunds it.
   */
  async answerSubstitution(customer, orderId, itemId, body = {}) {
    if (typeof body.accept !== 'boolean') throw ApiError.badRequest('Say yes or no.', { accept: 'expected true or false' });
    const { order, item } = await this.#load({ _id: orderId, customer_id: customer._id }, itemId);
    if (!item.proposed_substitute) throw ApiError.conflict('The shop is not waiting for an answer about this item.', 'NO_SUBSTITUTE_PENDING');
    const actor = { type: 'customer', id: String(customer._id), name: customer.name || 'Customer' };
    const result = body.accept
      ? await this.#replace(order.vendor_id, actor, order, item, { ...item.proposed_substitute, item_type: 'product', quantity: item.quantity }, { alreadyLogged: true })
      : await this.#remove(order.vendor_id, actor, order, item, { why: 'the customer said no to the replacement' });
    await require('./kitchen/alertService').emit(order.vendor_id, 'store', {
      title: `${order.order_number}: ${body.accept ? 'yes' : 'no'} to ${item.proposed_substitute.name}`,
      body: body.accept ? `Pack ${item.proposed_substitute.name} instead of ${item.name}.` : `${item.name} was taken off the order.`,
      link: '/vendor-dashboard/store?tab=orders',
      permission: 'picking.view_tasks',
    });
    return result;
  }

  /**
   * POST /vendor/store/orders/:order_id/items/:item_id/weight { actual_amount }
   * — a line sold by weight or volume, weighed while picking (in its unit:
   * 1.13 kg). The customer pays for what was weighed, never more than they
   * agreed to; whole steps not given go back on the shelf. Once per line.
   */
  async confirmWeight(kitchen, orderId, itemId, body = {}) {
    const { order, item } = await this.#load({ _id: orderId, vendor_id: kitchen.vendorId }, itemId);
    if (!WEIGHT_OR_VOLUME.includes(item.unit)) throw ApiError.badRequest(`${item.name} is sold by the ${item.unit}, not weighed.`, { item_id: 'not sold by weight or volume' });
    if (item.actual_amount != null) throw ApiError.conflict('This item was already weighed.', 'ALREADY_WEIGHED');
    if (item.proposed_substitute) throw ApiError.conflict('Wait for the customer to answer about the replacement first.', 'SUBSTITUTE_PENDING');
    const ordered = round(item.quantity * (item.unit_amount || 1));
    const actual = Number(body.actual_amount);
    if (!Number.isFinite(actual) || actual <= 0 || actual > ordered * 2) {
      throw ApiError.badRequest(`Type what you weighed in ${item.unit} (more than 0, at most ${round(ordered * 2)}).`, { actual_amount: `expected a number of ${item.unit}` });
    }
    const amount = round(actual);
    const perUnit = item.price_rwf / (item.unit_amount || 1);
    const subtotal = Math.min(item.subtotal_rwf, Math.round(perUnit * amount));
    const reduction = item.subtotal_rwf - subtotal;
    const stepsBack = item.stock_reserved && amount < ordered ? Math.min(item.quantity - (item.released_quantity || 0), Math.floor((ordered - amount) / (item.unit_amount || 1) + 1e-9)) : 0;
    const patch = {
      actual_amount: amount,
      weighed_at: new Date(),
      subtotal_rwf: subtotal,
      price_rwf: Math.floor(subtotal / item.quantity),
      released_quantity: (item.released_quantity || 0) + stepsBack,
    };
    const note = `${item.name}: weighed ${amount} ${item.unit} of ${ordered} ${item.unit} ordered${reduction ? ` (${reduction} RWF less)` : ''}`;
    const message = reduction
      ? `${item.name} weighed ${amount} ${item.unit} (you ordered ${ordered} ${item.unit}): you pay ${reduction} RWF less${order.payment_status === 'paid' ? ', refunded to you' : ''}.`
      : null;
    const result = await this.#commit(order, item, { patch, reduction, note, message });
    if (stepsBack) {
      const back = { ...item, quantity: stepsBack };
      await storeStock.putBack([back]);
      await storeStock.logMovements(kitchen.vendorId, [back], { reason: 'adjustment', sign: 1, order, note: `Weighed ${amount} of ${ordered} ${item.unit}: the rest is back on the shelf`, actor: kitchen.actor });
    }
    return { ...result, actual_amount: amount, actual_label: `${amount} ${item.unit}` };
  }

  /** Takes a line off (and any replacement waiting for the customer); refunds it. */
  async #remove(vendorId, actor, order, item, { why }) {
    const note = `${item.name} ${why}: taken off (${item.subtotal_rwf} RWF)`;
    const result = await this.#commit(order, item, {
      patch: { service_status: 'cancelled', unavailable: true, stock_reserved: false, proposed_substitute: null },
      reduction: item.subtotal_rwf,
      note,
      message: `${item.name} was taken off your order${item.subtotal_rwf && order.payment_status === 'paid' ? `: ${item.subtotal_rwf} RWF is refunded to you` : ''}.`,
      cancelReason: `${item.name} ${why} and nothing else was ordered`,
    });
    if (result.cancelled) return result; // the whole order was cancelled: its stock went back with it
    const lines = [item, ...(item.proposed_substitute?.stock_reserved ? [{ ...item.proposed_substitute, item_type: 'product', quantity: item.quantity }] : [])];
    await storeStock.release(lines);
    await storeStock.logMovements(vendorId, lines.map((l) => ({ ...l, quantity: l.quantity - (l.released_quantity || 0) })), { reason: 'substitution', sign: 1, order, note: `Taken off the order (${why})`, actor });
    return result;
  }

  /** Replaces a line with stock already taken for the replacement; the customer pays the lower price. */
  async #replace(vendorId, actor, order, item, replacement, { alreadyLogged = false } = {}) {
    const charged = Math.min(item.subtotal_rwf, replacement.subtotal_rwf);
    const reduction = item.subtotal_rwf - charged;
    const note = `${item.name} replaced by ${replacement.name}${reduction ? ` (${reduction} RWF less)` : ''}`;
    let result;
    try {
      result = await this.#commit(order, item, {
        patch: {
          product_id: replacement.product_id,
          variant_id: replacement.variant_id,
          variant_name: replacement.variant_name,
          sku: replacement.sku,
          name: replacement.name,
          image_url: replacement.image_url,
          unit: replacement.unit,
          unit_amount: replacement.unit_amount,
          price_rwf: Math.floor(charged / item.quantity),
          subtotal_rwf: charged,
          stock_reserved: replacement.stock_reserved,
          released_quantity: 0,
          substituted_for: item.name,
          proposed_substitute: null,
        },
        reduction,
        note,
        message: `${item.name} ran out, so the shop packs ${replacement.name} instead${reduction ? `: ${reduction} RWF less${order.payment_status === 'paid' ? ', refunded to you' : ''}` : ' at the same price'}.`,
      });
    } catch (error) {
      if (!alreadyLogged) await storeStock.release([replacement]);
      throw error;
    }
    // Stock: the original goes back on the shelf, the substitute leaves it.
    await storeStock.release([item]);
    await storeStock.logMovements(vendorId, [{ ...item, quantity: item.quantity - (item.released_quantity || 0) }], { reason: 'substitution', sign: 1, order, note: `Replaced by ${replacement.name}`, actor });
    if (!alreadyLogged) await storeStock.logMovements(vendorId, [replacement], { reason: 'substitution', sign: -1, order, note: `Instead of ${item.name}`, actor });
    return result;
  }

  /**
   * Saves a changed line and what it does to the money: the total goes down
   * by `reduction`, a paid order gets it refunded, the bill and tickets follow,
   * and the customer is told. Nothing left on the order: it is cancelled.
   */
  async #commit(order, item, { patch, reduction, note, message, cancelReason = null }) {
    const items = order.items.map((i) => (String(i._id) === String(item._id) ? { ...i, ...patch } : i));
    const vendor = await Vendor.findById(order.vendor_id).lean();
    if (!items.some((i) => i.service_status !== 'cancelled')) {
      // Nothing left: the order is cancelled (refunded in full as usual; its stock goes back).
      await require('./vendorOrderService').applyStatus(vendor, order, 'cancelled', { note: cancelReason || note });
      await this.#tellCustomer(order, `${item.name} is not available, so your order was cancelled${order.payment_status === 'paid' ? ' and refunded' : ''}.`);
      return { order_id: String(order._id), cancelled: true, refund_rwf: order.payment_status === 'paid' ? order.total_rwf : 0 };
    }
    const subtotal = Math.max(0, (order.subtotal_rwf || 0) - reduction);
    const set = { items, subtotal_rwf: subtotal, total_rwf: Math.max(0, (order.total_rwf || 0) - reduction) };
    if (order.payment_status === 'paid' && reduction > 0) {
      const split = require('./settlementService').splitForPercent({ ...order, subtotal_rwf: subtotal }, order.commission_percent || 0);
      Object.assign(set, { amount_paid_rwf: order.amount_paid_rwf ?? order.total_rwf, commission_rwf: split.commissionRwf, vendor_payout_rwf: split.vendorPayout });
    }
    const saved = await Order.findOneAndUpdate(
      { _id: order._id, updated_at: order.updated_at },
      { $set: set, $push: { status_history: { status: order.status, at: new Date(), note } } },
      { returnDocument: 'after' }
    ).lean();
    if (!saved) throw ApiError.conflict('This order just changed. Refresh and try again.', 'ORDER_CHANGED');
    if (order.payment_status === 'paid' && reduction > 0) await require('./refundService').openItemRefund(saved, { amountRwf: reduction, reason: note });
    await require('./kitchen/invoiceService').syncOrderLines(order._id).catch(() => null);
    await require('./kitchen/ticketService').syncParent(vendor, saved).catch(() => null);
    if (message) await this.#tellCustomer(saved, message);
    return { order_id: String(saved._id), cancelled: false, refund_rwf: order.payment_status === 'paid' ? reduction : 0, total_rwf: saved.total_rwf };
  }

  /** Whether any product line still waits for the customer's answer (the order can't be packed until then). */
  pendingQuestions(order) {
    return (order.items || []).filter((i) => i.item_type === 'product' && i.service_status !== 'cancelled' && i.proposed_substitute);
  }

  async #tellCustomer(order, body, title = 'A change to your groceries') {
    if (!order.customer_id) return;
    await notificationService.notifyCustomerOrder(order.customer_id, { orderId: order._id, orderNumber: order.order_number, title, body, type: 'order_update' }).catch(() => null);
  }

  /**
   * GET /grocery/products?q&category&limit — products of every open grocery
   * shop matching a search (or a category name), cheapest per unit first.
   */
  async searchProducts(query = {}) {
    const q = String(query.q || '').trim();
    const category = String(query.category || '').trim();
    const catalog = require('./marketCatalogService');
    const browse = await catalog.browseQuery(query);
    if (q.length < 2 && !category && !browse) return { products: [] };
    // Grocery shops only: Marketplace shops are found in the Marketplace.
    const shops = await Vendor.find({ vendor_type: { $in: listedTypeCodes('groceries') }, is_active: true, deleted_at: null }).select('name vendor_type is_open').lean();
    const shopIds = shops.map((s) => s._id);
    const filter = { vendor_id: { $in: shopIds }, deleted_at: null, status: 'published' };
    if (q.length >= 2) {
      const re = { $regex: escapeRe(q), $options: 'i' };
      filter.$or = [{ name: re }, { brand: re }, { description: re }, ...(await catalog.searchConditions(re))];
    }
    // The global categories (Food, Groceries & Beverages …) and their filters, when asked for.
    if (browse?.and.length) filter.$and = browse.and;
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
          const sale = storeStock.sellingPrice(p);
          return {
            id: String(p._id),
            name: p.name,
            brand: p.brand || '',
            image_url: p.image_url || p.images?.[0] || '',
            price_rwf: sale.price_rwf,
            regular_price_rwf: sale.regular_price_rwf,
            on_promotion: sale.on_promotion,
            unit: p.unit || 'piece',
            unit_amount: p.unit_amount || 1,
            step_label: quantityLabel(1, p.unit || 'piece', p.unit_amount || 1),
            unit_price_rwf: Math.round(sale.price_rwf / (p.unit_amount || 1)),
            has_variants: (p.variants || []).length > 0,
            in_stock: left === null || left > 0,
            ...(p.market_category_id ? { market_category_id: String(p.market_category_id) } : {}),
            shop: { id: String(shop._id), name: shop.name, is_open: shop.is_open !== false, service: serviceOf(shop.vendor_type) },
          };
        })
        .sort((a, b) => Number(b.in_stock) - Number(a.in_stock) || a.unit_price_rwf - b.unit_price_rwf)
        .slice(0, limit),
      ...(browse?.category ? { category: { id: String(browse.category._id), name: browse.category.name, slug: browse.category.slug }, filters: await catalog.facets(browse.filters, products) } : {}),
    };
  }
}

module.exports = new GroceryService();
