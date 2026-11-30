const mongoose = require('mongoose');
const timestamps = require('./timestamps');

/**
 * One line of a customer's cart. One cart for everything a kitchen sells:
 * a dish from the menu (`item_type: 'menu'`) or a product from its store
 * (`item_type: 'product'`, with the chosen variant). Both check out together
 * into one order (orderService.checkout).
 */
const cartItemSchema = new mongoose.Schema(
  {
    customer_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Customer',
      required: true,
    },
    item_type: { type: String, enum: ['menu', 'product'], default: 'menu' },
    menu_item_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'MenuItem',
      default: null,
      required() {
        return this.item_type !== 'product';
      },
    },
    product_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', default: null },
    // The product's variant id, or 'none' for a product without variants.
    variant_key: { type: String, default: null },
    vendor_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Vendor',
      required: true,
    },
    quantity: { type: Number, required: true, min: 1, default: 1 },
  },
  { timestamps }
);

// One line per dish, and one per product option, per customer. (The dish
// index is partial so product lines, which have no dish, never collide.)
cartItemSchema.index(
  { customer_id: 1, menu_item_id: 1 },
  { unique: true, partialFilterExpression: { menu_item_id: { $type: 'objectId' } }, name: 'one_line_per_dish' }
);
cartItemSchema.index(
  { customer_id: 1, product_id: 1, variant_key: 1 },
  { unique: true, partialFilterExpression: { product_id: { $type: 'objectId' } }, name: 'one_line_per_product_option' }
);
cartItemSchema.index({ customer_id: 1, vendor_id: 1 });

module.exports = mongoose.model('CartItem', cartItemSchema);
