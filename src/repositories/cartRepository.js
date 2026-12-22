const mongoose = require('mongoose');
const { CartItem } = require('../models');

/** Lines of one service: food also matches lines saved before services existed. */
const inService = (service) => (service === 'grocery' ? { service: 'grocery' } : { service: { $ne: 'grocery' } });

class CartRepository {
  /** The customer's lines: one service's basket, or every line when `service` is null. */
  async list(customerId, service = null) {
    return CartItem.find({ customer_id: customerId, ...(service ? inService(service) : {}) })
      .sort({ created_at: 1 })
      .populate({
        path: 'menu_item_id',
        select: 'name price_rwf image_url is_available vendor_id description preparation_time_minutes',
      })
      .populate('product_id')
      .populate('vendor_id', 'name vendor_type banner_image_url delivery_available')
      .lean();
  }

  /**
   * A line by the id the client sends: a dish's menu_item_id (as always), or
   * the cart line's own id (store products, which have no dish id).
   */
  async findLine(customerId, key) {
    if (!mongoose.isValidObjectId(String(key || ''))) return null;
    return CartItem.findOne({ customer_id: customerId, $or: [{ menu_item_id: key }, { _id: key }] }).lean();
  }

  async upsertProduct(customerId, productId, variantKey, vendorId, quantity, service = 'food', substitution = undefined, customization = null) {
    return CartItem.findOneAndUpdate(
      { customer_id: customerId, product_id: productId, variant_key: variantKey },
      {
        $set: { vendor_id: vendorId, item_type: 'product', service, ...(substitution ? { substitution } : {}), ...(customization && Object.keys(customization).length ? { customization } : {}) },
        $inc: { quantity },
        $setOnInsert: { customer_id: customerId, product_id: productId, variant_key: variantKey },
      },
      { returnDocument: 'after', upsert: true }
    ).lean();
  }

  async setLineQuantity(customerId, lineId, quantity) {
    return CartItem.findOneAndUpdate({ _id: lineId, customer_id: customerId }, { $set: { quantity } }, { returnDocument: 'after' }).lean();
  }

  async removeLine(customerId, lineId) {
    const result = await CartItem.deleteOne({ _id: lineId, customer_id: customerId });
    return result.deletedCount > 0;
  }

  async findByCustomerAndItem(customerId, menuItemId) {
    return CartItem.findOne({
      customer_id: customerId,
      menu_item_id: menuItemId,
    }).lean();
  }

  /** Lines from another seller of the same service (a basket holds one seller). */
  async findOtherVendorItems(customerId, vendorId, service = 'food') {
    return CartItem.find({
      customer_id: customerId,
      vendor_id: { $ne: vendorId },
      ...inService(service),
    })
      .populate('vendor_id', 'name')
      .lean();
  }

  async upsertQuantity(customerId, menuItemId, vendorId, quantity, service = 'food') {
    const doc = await CartItem.findOneAndUpdate(
      { customer_id: customerId, menu_item_id: menuItemId },
      {
        $set: { vendor_id: vendorId, service },
        $inc: { quantity: quantity },
        $setOnInsert: { customer_id: customerId, menu_item_id: menuItemId },
      },
      { returnDocument: 'after', upsert: true }
    );
    return doc;
  }

  async setQuantity(customerId, menuItemId, quantity) {
    return CartItem.findOneAndUpdate(
      { customer_id: customerId, menu_item_id: menuItemId },
      { $set: { quantity } },
      { returnDocument: 'after' }
    ).lean();
  }

  async removeItem(customerId, menuItemId) {
    const result = await CartItem.deleteOne({
      customer_id: customerId,
      menu_item_id: menuItemId,
    });
    return result.deletedCount > 0;
  }

  /** Empties one service's basket (every line when `service` is null). */
  async clear(customerId, service = null) {
    const result = await CartItem.deleteMany({ customer_id: customerId, ...(service ? inService(service) : {}) });
    return result.deletedCount;
  }

  /** Item count and seller of each service's basket, for the cart badge. */
  async summary(customerId) {
    const lines = await CartItem.find({ customer_id: customerId })
      .select('service vendor_id quantity')
      .populate('vendor_id', 'name')
      .lean();
    return ['food', 'grocery'].map((service) => {
      const mine = lines.filter((line) => (line.service === 'grocery' ? 'grocery' : 'food') === service);
      return {
        service,
        item_count: mine.reduce((sum, line) => sum + line.quantity, 0),
        vendor_id: mine[0]?.vendor_id?._id ? String(mine[0].vendor_id._id) : null,
        vendor_name: mine[0]?.vendor_id?.name ?? null,
      };
    });
  }

  /**
   * Replaces the dishes (a guest basket kept on the device, after signing
   * in). Store products already in the cart stay when they are from the same
   * kitchen; from another kitchen they go, since a cart holds one kitchen.
   */
  async replace(customerId, entries) {
    const vendorIds = [...new Set(entries.map((entry) => String(entry.vendor_id)))];
    // Only the food basket: a grocery basket is left as it is.
    await CartItem.deleteMany({
      customer_id: customerId,
      ...inService('food'),
      $or: [{ item_type: { $ne: 'product' } }, ...(vendorIds.length ? [{ vendor_id: { $nin: vendorIds } }] : [])],
    });
    if (entries.length === 0) return [];
    return CartItem.insertMany(entries.map((entry) => ({
      customer_id: customerId,
      item_type: 'menu',
      menu_item_id: entry.menu_item_id,
      vendor_id: entry.vendor_id,
      quantity: entry.quantity,
    })));
  }
}

module.exports = new CartRepository();
