const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;

/**
 * MARKETPLACE global categories (Electronics → Phones and Accessories …),
 * managed by administrators; shops' own ProductCategory shelves stay their
 * private collections. Any depth: `path` holds the ancestors, root first.
 *
 * `attributes` is this category's own template: which attributes a product
 * here gets and how. A child inherits its ancestors' entries and can
 * override one (same attribute_id) or switch it off (`disabled`).
 * `role`: 'spec' (describes the product), 'variation' (customers pick one,
 * each combination its own price and stock) or 'customization' (the
 * customer types it in: engraving, gift message).
 */
const templateEntrySchema = new mongoose.Schema(
  {
    attribute_id: { type: ObjectId, ref: 'MarketAttribute', required: true },
    role: { type: String, enum: ['spec', 'variation', 'customization'], default: 'spec' },
    required: { type: Boolean, default: false },
    sort_order: { type: Number, default: 0 },
    default_value: { type: mongoose.Schema.Types.Mixed, default: null },
    // A subset of the attribute's options allowed here (empty = all of them).
    options: { type: [String], default: undefined },
    filterable: { type: Boolean, default: null }, // null: as the attribute says
    visible: { type: Boolean, default: null },
    disabled: { type: Boolean, default: false },
  },
  { _id: false }
);

const marketCategorySchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    slug: { type: String, required: true, unique: true },
    description: { type: String, trim: true, maxlength: 500, default: '' },
    image_url: { type: String, default: '' },
    icon: { type: String, trim: true, maxlength: 40, default: '' },
    parent_id: { type: ObjectId, ref: 'MarketCategory', default: null, index: true },
    path: { type: [ObjectId], default: [] },
    depth: { type: Number, default: 0 },
    sort_order: { type: Number, default: 0 },
    status: { type: String, enum: ['active', 'inactive'], default: 'active' },
    seo: {
      title: { type: String, trim: true, maxlength: 120, default: '' },
      description: { type: String, trim: true, maxlength: 300, default: '' },
    },
    attributes: { type: [templateEntrySchema], default: [] },
    // Bumped when the template changes; products keep the version they were saved with.
    template_version: { type: Number, default: 1 },
    deleted_at: { type: Date, default: null },
  },
  { timestamps }
);

marketCategorySchema.index({ parent_id: 1, sort_order: 1, name: 1 });
marketCategorySchema.index({ path: 1 });

module.exports = mongoose.model('MarketCategory', marketCategorySchema);
