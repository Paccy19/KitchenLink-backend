const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;

/**
 * Every change to a stock level, with who made it and why. Never edited.
 * Kitchen ingredients (`item_id`) or store/grocery products (`product_id`,
 * with `variant_id` for an option); quantities of products count sale steps.
 */
const stockMovementSchema = new mongoose.Schema(
  {
    vendor_id: { type: ObjectId, ref: 'Vendor', required: true },
    item_id: { type: ObjectId, ref: 'InventoryItem', required() { return !this.product_id; }, default: null },
    product_id: { type: ObjectId, ref: 'Product', default: null },
    variant_id: { type: ObjectId, default: null },
    department_id: { type: ObjectId, ref: 'Department', default: null },
    delta: { type: Number, required: true },
    // Unknown for some product moves (several orders taking stock at once).
    quantity_after: { type: Number, default: null },
    reason: {
      type: String,
      enum: ['purchase', 'adjustment', 'waste', 'usage', 'order', 'initial', 'return', 'transfer_in', 'transfer_out', 'order_cancelled', 'substitution', 'stocktake'],
      required: true,
    },
    purchase_order_id: { type: ObjectId, ref: 'PurchaseOrder', default: null },
    stocktake_id: { type: ObjectId, ref: 'Stocktake', default: null },
    return_id: { type: ObjectId, ref: 'ProductReturn', default: null },
    note: { type: String, default: '' },
    order_id: { type: ObjectId, ref: 'Order', default: null },
    order_number: { type: String, default: '' },
    supplier_id: { type: ObjectId, ref: 'Supplier', default: null },
    actor: {
      type: { type: String, enum: ['owner', 'staff', 'system'], default: 'system' },
      id: { type: String, default: null },
      name: { type: String, default: '' },
    },
  },
  { timestamps }
);

stockMovementSchema.index({ vendor_id: 1, created_at: -1 });
stockMovementSchema.index({ item_id: 1, created_at: -1 });
stockMovementSchema.index({ product_id: 1, created_at: -1 });

module.exports = mongoose.model('StockMovement', stockMovementSchema);
