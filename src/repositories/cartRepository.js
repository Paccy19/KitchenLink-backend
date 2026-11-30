const mongoose = require('mongoose');
const { CartItem } = require('../models');

class CartRepository {
  async list(customerId) {
    return CartItem.find({ customer_id: customerId })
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

  async upsertProduct(customerId, productId, variantKey, vendorId, quantity) {
    return CartItem.findOneAndUpdate(
      { customer_id: customerId, product_id: productId, variant_key: variantKey },
      {
        $set: { vendor_id: vendorId, item_type: 'product' },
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

  async findOtherVendorItems(customerId, vendorId) {
    return CartItem.find({
      customer_id: customerId,
      vendor_id: { $ne: vendorId },
    })
      .populate('vendor_id', 'name')
      .lean();
  }

  async upsertQuantity(customerId, menuItemId, vendorId, quantity) {
    const doc = await CartItem.findOneAndUpdate(
      { customer_id: customerId, menu_item_id: menuItemId },
      {
        $set: { vendor_id: vendorId },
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

  async clear(customerId) {
    const result = await CartItem.deleteMany({ customer_id: customerId });
    return result.deletedCount;
  }

  /**
   * Replaces the dishes (a guest basket kept on the device, after signing
   * in). Store products already in the cart stay when they are from the same
   * kitchen; from another kitchen they go, since a cart holds one kitchen.
   */
  async replace(customerId, entries) {
    const vendorIds = [...new Set(entries.map((entry) => String(entry.vendor_id)))];
    await CartItem.deleteMany({
      customer_id: customerId,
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
