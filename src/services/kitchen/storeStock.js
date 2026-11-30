const ApiError = require('../../utils/ApiError');
const { Product, Order } = require('../../models');

/**
 * Stock of store products in orders (Product store module). Taken at
 * checkout with a conditional decrement, so it never goes below zero and two
 * buyers can't both get the last one; given back exactly once when the
 * order is cancelled (Order.product_stock_released_at).
 */

const hasVariants = (p) => (p.variants || []).length > 0;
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
      const price = variant ? variant.price_rwf : p.price_rwf;
      lines.push({
        item_type: 'product',
        product_id: p._id,
        variant_id: variant?._id || null,
        variant_name: variant?.name || '',
        sku: variant?.sku || p.sku || '',
        name: variant ? `${p.name} (${variant.name})` : p.name,
        price_rwf: price,
        quantity: w.quantity,
        subtotal_rwf: price * w.quantity,
        image_url: p.image_url || '',
        stock_reserved: Boolean(p.track_stock),
      });
    }
    return lines;
  } catch (error) {
    await putBack(taken);
    throw error;
  }
}

/** Gives back the stock of order lines that took it (an order that was never created). */
const release = (lines) => putBack((lines || []).filter((l) => l.item_type === 'product' && l.stock_reserved));

/** A cancelled order's products go back on the shelf, exactly once, however often this is called. */
async function releaseForOrder(orderId) {
  const claimed = await Order.findOneAndUpdate(
    { _id: orderId, product_stock_released_at: null, 'items.stock_reserved': true },
    { $set: { product_stock_released_at: new Date() } }
  ).lean();
  if (!claimed) return false;
  await release(claimed.items);
  return true;
}

module.exports = { available, reserve, release, releaseForOrder, hasVariants, activeVariants };
