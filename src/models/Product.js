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
  // What one step costs the shop (staff with products.view_cost_price only), the barcode on its pack,
  // and a promotional price used while the product's promotion dates are on.
  cost_price_rwf: { type: Number, min: 0, default: null },
  barcode: { type: String, default: '', trim: true },
  promo_price_rwf: { type: Number, min: 0, default: null },
  // MARKETPLACE: this option's own picture (shown when a customer picks it). Only when set.
  image_url: { type: String, trim: true },
});

/**
 * A delivery of a product with its batch number and expiry date (received
 * through "Add stock" or a purchase order). `quantity` is what arrived, in
 * sale steps; `written_off` what was thrown away from it.
 */
const batchSchema = new mongoose.Schema({
  variant_id: { type: ObjectId, default: null },
  batch_number: { type: String, default: '', trim: true },
  expiry_date: { type: Date, default: null },
  quantity: { type: Number, min: 0, required: true },
  written_off: { type: Number, min: 0, default: 0 },
  received_at: { type: Date, default: Date.now },
  purchase_order_id: { type: ObjectId, ref: 'PurchaseOrder', default: null },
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
    // What one step costs the shop (for profit and stock value; never shown to customers).
    cost_price_rwf: { type: Number, min: 0, default: null },
    barcode: { type: String, default: '', trim: true },
    // VAT included in the price, as a percentage (18 in Rwanda for most goods; 0 exempt). Reports split it out.
    tax_rate_percent: { type: Number, min: 0, max: 100, default: 0 },
    // A promotion: this lower price from promo_starts_at to promo_ends_at (either may be open).
    // Options carry their own promo_price_rwf on the same dates.
    promo_price_rwf: { type: Number, min: 0, default: null },
    promo_starts_at: { type: Date, default: null },
    promo_ends_at: { type: Date, default: null },
    batches: { type: [batchSchema], default: [] },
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
    // MARKETPLACE catalogue (only on products put in a global category; none of
    // these exist on older products). `specs`: { attribute slug: value } checked
    // against the category's template (marketCatalogService); variants'
    // `attributes` then use the template's buying-option slugs; `customizations`:
    // the slugs of what a customer types in (engraving, gift message).
    market_category_id: { type: ObjectId, ref: 'MarketCategory', index: { sparse: true } },
    specs: { type: mongoose.Schema.Types.Mixed },
    customizations: { type: [String], default: undefined },
    template_version: { type: Number },
  },
  { timestamps }
);

productSchema.index({ vendor_id: 1, status: 1, is_featured: -1, created_at: -1 });
productSchema.index({ vendor_id: 1, category_id: 1 });
productSchema.index({ vendor_id: 1, barcode: 1 });
productSchema.index({ vendor_id: 1, 'batches.expiry_date': 1 });

module.exports = mongoose.model('Product', productSchema);
