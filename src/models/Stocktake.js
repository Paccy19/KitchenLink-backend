const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;
const actor = { type: { type: String, default: null }, id: { type: String, default: null }, name: { type: String, default: '' } };

/**
 * A count of a shop's product stock. Each line keeps what the system said was
 * in the shop when the count started (`expected`: sellable stock plus what
 * open orders hold) and what was counted. Nothing changes stock until someone
 * allowed to approve counts approves it (not the person who submitted it,
 * unless an administrator); then each difference is applied to the stock as it
 * is at that moment, so sales during the count are not lost.
 */
const lineSchema = new mongoose.Schema({
  product_id: { type: ObjectId, ref: 'Product', required: true },
  variant_id: { type: ObjectId, default: null },
  name: { type: String, required: true },
  unit: { type: String, default: 'piece' },
  unit_amount: { type: Number, default: 1 },
  expected: { type: Number, required: true },
  counted: { type: Number, default: null, min: 0 },
  counted_by: actor,
  counted_at: { type: Date, default: null },
  // On approval: what was actually applied (less when not enough stock was left to take away).
  applied: { type: Number, default: null },
  cost_price_rwf: { type: Number, default: null },
});

const stocktakeSchema = new mongoose.Schema(
  {
    vendor_id: { type: ObjectId, ref: 'Vendor', required: true },
    number: { type: String, required: true },
    status: { type: String, enum: ['counting', 'submitted', 'approved', 'cancelled'], default: 'counting' },
    // true while counting or submitted (the index below allows one per shop).
    is_open: { type: Boolean, default: true },
    category_id: { type: ObjectId, ref: 'ProductCategory', default: null },
    note: { type: String, default: '' },
    lines: { type: [lineSchema], default: [] },
    created_by: actor,
    submitted_by: actor,
    submitted_at: { type: Date, default: null },
    approved_by: actor,
    approved_at: { type: Date, default: null },
    // Sent back for a recount: why.
    returned_note: { type: String, default: '' },
    cancelled_at: { type: Date, default: null },
  },
  { timestamps }
);

stocktakeSchema.index({ vendor_id: 1, number: 1 }, { unique: true });
stocktakeSchema.index({ vendor_id: 1, status: 1, created_at: -1 });
// One count in progress per shop at a time (two would correct the same stock twice).
stocktakeSchema.index({ vendor_id: 1, is_open: 1 }, { unique: true, partialFilterExpression: { is_open: true }, name: 'one_open_stocktake' });

module.exports = mongoose.model('Stocktake', stocktakeSchema);
