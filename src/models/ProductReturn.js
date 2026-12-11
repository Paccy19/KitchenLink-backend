const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;
const actor = { type: { type: String, default: null }, id: { type: String, default: null }, name: { type: String, default: '' } };

/**
 * Products a customer brought back from a finished shop order. Recorded by
 * staff, then approved by someone allowed to (not the person who recorded it,
 * unless an administrator). Approval puts resellable items back in stock and
 * gives the money back: through KitchenLink for orders paid in the app (out of
 * the shop's balance, with the commission on it returned by the platform), or
 * by the shop at the till for orders paid in person.
 */
const lineSchema = new mongoose.Schema({
  item_id: { type: ObjectId, required: true }, // the order line
  product_id: { type: ObjectId, ref: 'Product', default: null },
  variant_id: { type: ObjectId, default: null },
  name: { type: String, required: true },
  quantity: { type: Number, required: true, min: 1 },
  unit: { type: String, default: 'piece' },
  unit_amount: { type: Number, default: 1 },
  // resellable: back on the shelf; damaged: not (thrown away).
  condition: { type: String, enum: ['resellable', 'damaged'], required: true },
  refund_rwf: { type: Number, required: true, min: 0 },
});

const productReturnSchema = new mongoose.Schema(
  {
    vendor_id: { type: ObjectId, ref: 'Vendor', required: true },
    number: { type: String, required: true },
    order_id: { type: ObjectId, ref: 'Order', required: true, index: true },
    order_number: { type: String, default: '' },
    customer_id: { type: ObjectId, ref: 'Customer', default: null },
    status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
    reason: { type: String, required: true },
    lines: { type: [lineSchema], default: [] },
    refund_rwf: { type: Number, required: true, min: 0 },
    // How the money goes back: 'app' (KitchenLink refund) or 'till' (the shop pays cash or mobile money itself).
    refund_via: { type: String, enum: ['app', 'till'], required: true },
    // On approval, for orders paid in the app: what came out of the shop's balance and the commission returned.
    vendor_debit_rwf: { type: Number, default: 0 },
    commission_returned_rwf: { type: Number, default: 0 },
    created_by: actor,
    decided_by: actor,
    decided_at: { type: Date, default: null },
    rejection_reason: { type: String, default: '' },
  },
  { timestamps }
);

productReturnSchema.index({ vendor_id: 1, number: 1 }, { unique: true });
productReturnSchema.index({ vendor_id: 1, status: 1, created_at: -1 });

module.exports = mongoose.model('ProductReturn', productReturnSchema);
