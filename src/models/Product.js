const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;

/**
 * A physical product a kitchen sells in its store (Product store module):
 * not a menu item, never prepared, fulfilled by packing and handing over.
 *
 * A product with no variants keeps its own price, SKU and stock. With
 * variants (size, colour, model …) each variant has its own price, SKU and
 * stock, and the product's own stock is not used. Stock only moves through
 * conditional updates (never below zero): storeService.
 * Archived products stay for the orders that bought them.
 */
const variantSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true }, // "Large / Black"
  attributes: { type: Map, of: String, default: {} }, // { size: 'Large', colour: 'Black' }
  sku: { type: String, default: '', trim: true },
  price_rwf: { type: Number, min: 0, required: true },
  stock: { type: Number, min: 0, default: 0 },
  is_active: { type: Boolean, default: true },
});

const productSchema = new mongoose.Schema(
  {
    vendor_id: { type: ObjectId, ref: 'Vendor', required: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, default: '', trim: true },
    category_id: { type: ObjectId, ref: 'ProductCategory', default: null },
    brand: { type: String, default: '', trim: true },
    sku: { type: String, default: '', trim: true },
    price_rwf: { type: Number, min: 0, required: true },
    // GROCERIES: how it is sold. One quantity (in the cart, the order and the
    // stock) is `unit_amount` of `unit`: e.g. unit 'kg', unit_amount 0.5 sells
    // in half kilograms; price_rwf is the price of one such quantity.
    unit: { type: String, enum: ['piece', 'kg', 'g', 'litre', 'ml', 'pack', 'tray', 'bunch', 'dozen'], default: 'piece' },
    unit_amount: { type: Number, min: 0.001, default: 1 },
    image_url: { type: String, default: '' },
    images: [{ type: String }],
    // false: sold without counting stock (made to order, unlimited).
    track_stock: { type: Boolean, default: true },
    stock: { type: Number, min: 0, default: 0 },
    low_stock_threshold: { type: Number, min: 0, default: 0 },
    variants: { type: [variantSchema], default: [] },
    is_featured: { type: Boolean, default: false },
    status: { type: String, enum: ['draft', 'published', 'archived'], default: 'draft' },
    sold_count: { type: Number, min: 0, default: 0 },
    rating_avg: { type: Number, min: 0, max: 5, default: 0 },
    rating_count: { type: Number, min: 0, default: 0 },
    deleted_at: { type: Date, default: null },
  },
  { timestamps }
);

productSchema.index({ vendor_id: 1, status: 1, is_featured: -1, created_at: -1 });
productSchema.index({ vendor_id: 1, category_id: 1 });

module.exports = mongoose.model('Product', productSchema);
