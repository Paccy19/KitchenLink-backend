const crypto = require('crypto');
const mongoose = require('mongoose');
const ApiError = require('../../utils/ApiError');
const { Order, Invoice, CashierSession, Product } = require('../../models');
const storeStock = require('./storeStock');
const invoiceService = require('./invoiceService');
const activity = require('./activityService');
const { quantityLabel } = require('../../utils/productUnits');
const referralService = require('../referralService');

const METHODS = ['cash', 'mobile_money', 'card', 'other'];
const orderNumber = () => {
  const d = new Date();
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  return `OFK-${ymd}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
};

/**
 * Selling shop products at the till, with the systems that already exist:
 * stock is taken the way checkout takes it (storeStock.reserve, promotional
 * prices included), the sale is an ordinary order (source 'counter', already
 * handed over), and it is paid on a 'counter' bill through the till's normal
 * payments, so the cashier's session, receipts, refunds, reports and returns
 * all see it. No money passes through KitchenLink (paid in person).
 */
class TillService {
  /** The cashier's open till (a sale needs one, so every payment belongs to a session). */
  async #openSession(kitchen) {
    const session = await CashierSession.findOne({ vendor_id: kitchen.vendorId, 'cashier.id': kitchen.actor?.id, status: 'open' }).lean();
    if (!session) throw ApiError.conflict('Open your till first (Bills & till → Cashier till).', 'TILL_CLOSED');
    return session;
  }

  /**
   * GET /vendor/store/till/lookup?code= — a product (or option) by barcode or
   * SKU, priced now, for the scanner. 404 when nothing matches.
   */
  async lookup(kitchen, query = {}) {
    const code = String(query.code || '').trim();
    if (!code) throw ApiError.badRequest('Scan or type a barcode.', { code: 'required' });
    const p = await Product.findOne({
      vendor_id: kitchen.vendorId,
      deleted_at: null,
      status: 'published',
      $or: [{ barcode: code }, { 'variants.barcode': code }, { sku: code }, { 'variants.sku': code }],
    }).lean();
    if (!p) throw ApiError.notFound(`Nothing in the shop has the code ${code}.`, 'PRODUCT_NOT_FOUND');
    const variant = (p.variants || []).find((v) => v.barcode === code || v.sku === code) || null;
    const sale = storeStock.sellingPrice(p, variant);
    const left = variant ? (p.track_stock ? variant.stock : null) : storeStock.available(p);
    return {
      product_id: String(p._id),
      variant_id: variant ? String(variant._id) : null,
      name: variant ? `${p.name} (${variant.name})` : p.name,
      needs_variant: !variant && (p.variants || []).length > 0,
      variants: !variant ? (p.variants || []).filter((v) => v.is_active !== false).map((v) => ({ id: String(v._id), name: v.name, price_rwf: storeStock.sellingPrice(p, v).price_rwf })) : [],
      price_rwf: sale.price_rwf,
      on_promotion: sale.on_promotion,
      step_label: quantityLabel(1, p.unit || 'piece', p.unit_amount || 1),
      in_stock: left === null || left > 0,
      left,
    };
  }

  /**
   * POST /vendor/store/till/sales
   * { lines: [{ product_id, variant_id?, quantity }], payments: [{ method, amount_rwf, reference? }],
   *   cash_tendered_rwf?, customer_name?, idempotency_key }
   * The payments must add up to the total the server prices (several methods
   * may share a sale). Returns the sale with its bill (for the receipt) and the
   * change to give for cash.
   */
  async sell(kitchen, body = {}) {
    const session = await this.#openSession(kitchen);
    const key = String(body.idempotency_key || '').trim();
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(key)) throw ApiError.badRequest('idempotency_key is required (8-80 letters, digits, - or _).', { idempotency_key: 'required' });
    // The same sale sent twice (a double tap, a retry after a lost answer) is the first one.
    const previous = await Order.findOne({ vendor_id: kitchen.vendorId, source: 'counter', counter_key: key }).lean();
    if (previous) return this.#view(kitchen, previous);

    if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 200) throw ApiError.badRequest('Add products to the sale.', { lines: 'expected a list' });
    const wanted = body.lines.map((l, i) => {
      if (!mongoose.isValidObjectId(l?.product_id)) throw ApiError.badRequest('A product is not valid.', { [`lines[${i}].product_id`]: 'expected an id' });
      const quantity = Number(l.quantity);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10000) throw ApiError.badRequest('Quantities are whole steps (1, 2, 3…).', { [`lines[${i}].quantity`]: 'expected a whole number' });
      return { product_id: l.product_id, variant_id: l.variant_id || null, quantity };
    });
    if (!Array.isArray(body.payments) || !body.payments.length || body.payments.length > 5) throw ApiError.badRequest('Say how the customer paid.', { payments: 'expected a list' });
    const payments = body.payments.map((p, i) => {
      if (!METHODS.includes(p?.method)) throw ApiError.badRequest('Pick how the customer paid.', { [`payments[${i}].method`]: METHODS.join(', ') });
      const amount = Number(p.amount_rwf);
      if (!Number.isInteger(amount) || amount < 1) throw ApiError.badRequest('Payments are whole RWF.', { [`payments[${i}].amount_rwf`]: 'expected a whole number' });
      // Who may take each kind of payment, before stock is touched.
      if (!kitchen.can('invoices.process_payment')) kitchen.assert(p.method === 'cash' ? 'invoices.cash' : 'invoices.digital');
      return { method: p.method, amount_rwf: amount, reference: String(p.reference || '').trim().slice(0, 80) };
    });

    // Take the stock (all or nothing), priced now.
    const lines = await storeStock.reserve(kitchen.vendorId, wanted);
    const total = lines.reduce((s, l) => s + l.subtotal_rwf, 0);
    const paid = payments.reduce((s, p) => s + p.amount_rwf, 0);
    if (paid !== total) {
      await storeStock.release(lines);
      throw ApiError.badRequest(`The payments add up to RWF ${paid.toLocaleString('en-US')}, but the sale is RWF ${total.toLocaleString('en-US')}.`, { payments: `expected a total of ${total}` });
    }
    const cashPaid = payments.filter((p) => p.method === 'cash').reduce((s, p) => s + p.amount_rwf, 0);
    const hostReferral = await referralService.resolveForInvoice(kitchen.vendorId, body.referral_code);
    let change = 0;
    if (body.cash_tendered_rwf !== undefined && body.cash_tendered_rwf !== null && body.cash_tendered_rwf !== '') {
      const tendered = Number(body.cash_tendered_rwf);
      if (!Number.isInteger(tendered) || tendered < cashPaid) {
        await storeStock.release(lines);
        throw ApiError.badRequest('The cash handed over is less than the cash part of the sale.', { cash_tendered_rwf: `at least ${cashPaid}` });
      }
      change = tendered - cashPaid;
    }

    const now = new Date();
    const actor = kitchen.actor || { type: 'system', id: null, name: '' };
    const vendor = await require('../../models').Vendor.findById(kitchen.vendorId).select('vendor_type').lean();
    let order;
    try {
      order = (
        await Order.create({
          order_number: orderNumber(),
          vendor_id: kitchen.vendorId,
          customer_id: null,
          ...(hostReferral ? { host_referral: hostReferral } : {}),
          items: lines.map((l) => ({ ...l, service_status: 'handed_over' })),
          tickets: [],
          subtotal_rwf: total,
          delivery_fee_rwf: 0,
          total_rwf: total,
          fulfillment: 'pickup',
          source: 'counter',
          counter_key: key,
          placed_by: { type: actor.type || 'staff', id: actor.id ? String(actor.id) : null, name: actor.name || '' },
          guest: { name: String(body.customer_name || '').trim().slice(0, 80) || 'Walk-in customer' },
          service: require('../../config/vendorTypes').serviceOf(vendor?.vendor_type) === 'grocery' ? 'grocery' : 'food',
          payment_method: 'in_person',
          payment_status: 'pending',
          order_type: 'immediate',
          status: 'delivered',
          status_history: [{ status: 'delivered', at: now, note: `Sold at the till by ${actor.name || 'staff'}` }],
          eta_minutes: 0,
          prep_minutes: 0,
          estimated_delivery_at: now,
          delivered_at: now,
        })
      ).toObject();
    } catch (error) {
      await storeStock.release(lines);
      if (error?.code === 11000) {
        const raced = await Order.findOne({ vendor_id: kitchen.vendorId, source: 'counter', counter_key: key }).lean();
        if (raced) return this.#view(kitchen, raced);
      }
      throw error;
    }
    await storeStock.logMovements(kitchen.vendorId, lines, { reason: 'order', sign: -1, order, note: 'Sold at the till', actor });

    // Its bill, paid with the till's normal payments (so the session counts them).
    const invoiceId = new mongoose.Types.ObjectId();
    await Invoice.create({
      _id: invoiceId,
      vendor_id: kitchen.vendorId,
      invoice_number: await invoiceService.nextNumber(kitchen.vendorId),
      kind: 'counter',
      is_open: true,
      ...(hostReferral ? { host_referral: hostReferral } : {}),
      order_ids: [order._id],
      lines: invoiceService.linesFrom(order),
      delivery_fee_rwf: 0,
      amount_paid_rwf: 0,
      payments: [],
      customer_name: order.guest.name,
      created_by: actor,
    });
    if (hostReferral) await referralService.attachInvoiceRedemption(await Invoice.findById(invoiceId).lean());
    await Order.updateOne({ _id: order._id }, { $set: { invoice_id: invoiceId } });
    await invoiceService.recalc(invoiceId);
    for (const [i, p] of payments.entries()) {
      await invoiceService.recordPayment(kitchen, invoiceId, { ...p, idempotency_key: `${key}-${i}` });
    }
    await activity.record(kitchen, {
      action: 'till.sale',
      target_type: 'order',
      target_id: order._id,
      summary: `Sold ${lines.length} product${lines.length === 1 ? '' : 's'} at the till (RWF ${total.toLocaleString('en-US')})`,
      details: { session_id: String(session._id), payments: payments.map((p) => ({ method: p.method, amount_rwf: p.amount_rwf })) },
    });
    return { ...(await this.#view(kitchen, await Order.findById(order._id).lean())), change_rwf: change };
  }

  async #view(kitchen, order) {
    const invoice = order.invoice_id ? await Invoice.findById(order.invoice_id).lean() : null;
    return {
      order_id: String(order._id),
      order_number: order.order_number,
      total_rwf: order.total_rwf,
      payment_status: order.payment_status,
      invoice_id: invoice ? String(invoice._id) : null,
      invoice_number: invoice?.invoice_number || null,
      invoice_status: invoice?.status || null,
      lines: (order.items || []).map((l) => ({
        name: l.name,
        quantity: l.quantity,
        quantity_label: quantityLabel(l.quantity, l.unit || 'piece', l.unit_amount || 1),
        price_rwf: l.price_rwf,
        regular_price_rwf: l.regular_price_rwf ?? null,
        subtotal_rwf: l.subtotal_rwf,
      })),
      payments: (invoice?.payments || []).map((p) => ({ method: p.method, amount_rwf: p.amount_rwf, reference: p.reference || '' })),
      change_rwf: 0,
    };
  }
}

module.exports = new TillService();
