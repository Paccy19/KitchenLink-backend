const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;

/**
 * A shop asks for a marketplace category that does not exist. An
 * administrator approves it (creates the category), maps it to an existing
 * one, asks for more detail, or rejects it. Shops never create global
 * categories themselves.
 */
const marketCategoryRequestSchema = new mongoose.Schema(
  {
    vendor_id: { type: ObjectId, ref: 'Vendor', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    parent_id: { type: ObjectId, ref: 'MarketCategory', default: null },
    reason: { type: String, trim: true, maxlength: 500, default: '' },
    status: { type: String, enum: ['pending', 'approved', 'mapped', 'rejected', 'clarify'], default: 'pending', index: true },
    admin_note: { type: String, trim: true, maxlength: 500, default: '' },
    category_id: { type: ObjectId, ref: 'MarketCategory', default: null },
    reviewed_by: { type: ObjectId, ref: 'Admin', default: null },
    reviewed_at: { type: Date, default: null },
  },
  { timestamps }
);

module.exports = mongoose.model('MarketCategoryRequest', marketCategoryRequestSchema);
