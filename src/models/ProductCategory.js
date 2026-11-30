const mongoose = require('mongoose');
const timestamps = require('./timestamps');

/** A kitchen's own store category (Coffee machines, Beans, Merchandise …). */
const productCategorySchema = new mongoose.Schema(
  {
    vendor_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, default: '', trim: true },
    sort_order: { type: Number, default: 0 },
    deleted_at: { type: Date, default: null },
  },
  { timestamps }
);

productCategorySchema.index({ vendor_id: 1, sort_order: 1 });

module.exports = mongoose.model('ProductCategory', productCategorySchema);
