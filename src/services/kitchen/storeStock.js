const ApiError = require('../../utils/ApiError');
const { Product, Order } = require('../../models');

/**
 * Stock of store products in orders (Product store module). Taken at
 * checkout with a conditional decrement, so it never goes below zero and two
 * buyers can't both get the last one; given back exactly once when the
 * order is cancelled (Order.product_stock_released_at).
 */

const hasVariants = (p) => (p.variants || []).length > 0;

/** Whether a product's promotion dates are on now (either end may be open). */
const promoOn = (p, now = new Date()) => (!p.promo_starts_at || new Date(p.promo_starts_at) <= now) && (!p.promo_ends_at || new Date(p.promo_ends_at) > now);

/**
 * What one step sells for right now: the promotional price while the
 * promotion is on (and lower than the regular price), else the regular one.
 * The cart, checkout, storefront and search all price through this.
 */
function sellingPrice(p, variant = null, now = new Date()) {
  const regular = variant ? variant.price_rwf : p.price_rwf;
  const promo = variant ? variant.promo_price_rwf : p.promo_price_rwf;
  const on = promo != null && promo > 0 && promo < regular && promoOn(p, now);
  return { price_rwf: on ? promo : regular, regular_price_rwf: regular, on_promotion: on };
}
const activeVariants = (p) => (p.variants || []).filter((v) => v.is_active !== false);

/** What can still be bought: null = unlimited (stock not counted). */
function available(p, variant = null) {
  if (!p.track_stock) return null;
  if (variant) return variant.stock || 0;
  if (hasVariants(p)) return activeVariants(p).reduce((s, v) => s + (v.stock || 0), 0);
  return p.stock || 0;
}

async function putBack(lines) {
  for (const l of lines) {
    if (l.variant_id) await Product.updateOne({ _id: l.product_id, 'variants._id': l.variant_id }, { $inc: { 'variants.$.stock': l.quantity, sold_count: -l.quantity } });
    else await Product.updateOne({ _id: l.product_id }, { $inc: { stock: l.quantity, sold_count: -l.quantity } });
  }
}

/**
 * Takes stock for each wanted line ({ product_id, variant_id, quantity }),
 * all or nothing, and returns the order lines (snapshots of name, option,
 * SKU and price at this moment).
 */
async function reserve(vendorId, wanted) {
  const taken = [];
  try {
    const lines = [];
    for (const w of wanted) {
      const p = await Product.findOne({ _id: w.product_id, vendor_id: vendorId, deleted_at: null, status: 'published' }).lean();
      if (!p) throw ApiError.conflict('A product in your cart is no longer sold. Remove it and try again.', 'PRODUCT_UNAVAILABLE');
      const variant = hasVariants(p) ? activeVariants(p).find((v) => String(v._id) === String(w.variant_id || '')) : null;
      if (hasVariants(p) && !variant) throw ApiError.conflict(`Pick an available option of ${p.name}.`, 'PRODUCT_UNAVAILABLE');
      if (p.track_stock) {
        const done = variant
          ? await Product.updateOne({ _id: p._id, variants: { $elemMatch: { _id: variant._id, stock: { $gte: w.quantity } } } }, { $inc: { 'variants.$.stock': -w.quantity, sold_count: w.quantity } })
          : await Product.updateOne({ _id: p._id, stock: { $gte: w.quantity } }, { $inc: { stock: -w.quantity, sold_count: w.quantity } });
        if (!done.modifiedCount) {
          const left = available(p, variant);
          throw ApiError.conflict(left > 0 ? `Only ${left} of ${p.name}${variant ? ` (${variant.name})` : ''} left.` : `${p.name}${variant ? ` (${variant.name})` : ''} is sold out.`, 'OUT_OF_STOCK', { product_id: String(p._id), left });
        }
        taken.push({ product_id: p._id, variant_id: variant?._id || null, quantity: w.quantity });
      } else {
        await Product.updateOne({ _id: p._id }, { $inc: { sold_count: w.quantity } });
      }
      const { price_rwf: price, regular_price_rwf: regular, on_promotion: onPromotion } = sellingPrice(p, variant);
      // Marketplace: what the customer typed in goes on the line (and in its name, so tickets and bills show it).
      const typed = w.customization && Object.keys(w.customization).length ? w.customization : null;
      const typedLabel = typed ? Object.values(typed).map((v) => `"${v}"`).join(', ') : '';
      lines.push({
        item_type: 'product',
        product_id: p._id,
        variant_id: variant?._id || null,
        variant_name: variant?.name || '',
        sku: variant?.sku || p.sku || '',
        name: `${variant ? `${p.name} (${variant.name})` : p.name}${typedLabel ? ` — ${typedLabel}` : ''}`,
        ...(typed ? { customization: typed } : {}),
        price_rwf: price,
        quantity: w.quantity,
        subtotal_rwf: price * w.quantity,
        image_url: p.image_url || '',
        stock_reserved: Boolean(p.track_stock),
        unit: p.unit || 'piece',
        unit_amount: p.unit_amount || 1,
        substitution: w.substitution || null,
        // For reports: what it cost the shop, the VAT in the price, and the regular price if sold on promotion.
        cost_price_rwf: (variant ? variant.cost_price_rwf : p.cost_price_rwf) ?? null,
        tax_rate_percent: p.tax_rate_percent || 0,
        regular_price_rwf: onPromotion ? regular : null,
      });
    }
    return lines;
  } catch (error) {
    await putBack(taken);
    throw error;
  }
}

/**
 * Gives back the stock order lines still hold: their quantity less what was
 * already put back (weighed less than ordered).
 */
const release = (lines) => putBack(held(lines));
const held = (lines) => (lines || [])
  .filter((l) => l.item_type === 'product' && l.stock_reserved)
  .map((l) => ({ ...l, quantity: l.quantity - (l.released_quantity || 0) }))
  .filter((l) => l.quantity > 0);

/** The stock set aside for replacements still waiting for the customer's answer, as lines. */
const proposals = (items) => (items || [])
  .filter((i) => i.proposed_substitute?.stock_reserved)
  .map((i) => ({ ...i.proposed_substitute, item_type: 'product', quantity: i.quantity, released_quantity: 0 }));

/** A cancelled order's products go back on the shelf, exactly once, however often this is called. */
async function releaseForOrder(orderId) {
  const claimed = await Order.findOneAndUpdate(
    { _id: orderId, product_stock_released_at: null, $or: [{ 'items.stock_reserved': true }, { 'items.proposed_substitute.stock_reserved': true }] },
    { $set: { product_stock_released_at: new Date() } }
  ).lean();
  if (!claimed) return false;
  const lines = [...held(claimed.items), ...proposals(claimed.items)];
  await putBack(lines);
  await logMovements(claimed.vendor_id, lines, { reason: 'order_cancelled', sign: 1, order: claimed, note: 'Order cancelled' });
  return true;
}

/**
 * Writes the stock history of product lines (sales, cancellations,
 * substitutions): one movement per line that tracks stock.
 */
async function logMovements(vendorId, lines, { reason, sign, order = null, note = '', actor = null }) {
  const { StockMovement } = require('../../models');
  const rows = (lines || [])
    .filter((l) => l.item_type === 'product' && l.stock_reserved)
    .map((l) => ({
      vendor_id: vendorId,
      product_id: l.product_id,
      variant_id: l.variant_id || null,
      delta: sign * l.quantity,
      reason,
      order_id: order?._id || null,
      order_number: order?.order_number || '',
      note,
      actor: actor || { type: 'system', id: null, name: '' },
    }));
  if (rows.length) await StockMovement.insertMany(rows).catch((error) => console.error('[store] stock history:', error.message));
}

module.exports = { available, reserve, release, releaseForOrder, hasVariants, activeVariants, logMovements, putBack, sellingPrice, promoOn };
