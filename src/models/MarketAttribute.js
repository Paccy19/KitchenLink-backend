const mongoose = require('mongoose');
const timestamps = require('./timestamps');

/**
 * MARKETPLACE reusable product attributes (Brand, Colour, Size, RAM …).
 * Categories use them through their templates (MarketCategory.attributes).
 * `type` decides the input and how values are checked:
 *   text, long_text, number, decimal, select, multi_select, boolean, date,
 *   color (a select whose options carry a hex colour), measurement (a number
 *   with one of `units`), dimensions (width × height × depth in a unit),
 *   range (from–to numbers).
 */
const optionSchema = new mongoose.Schema(
  {
    value: { type: String, required: true, trim: true, maxlength: 60 },
    hex: { type: String, trim: true, default: '' },
  },
  { _id: false }
);

const TYPES = ['text', 'long_text', 'number', 'decimal', 'select', 'multi_select', 'boolean', 'date', 'color', 'measurement', 'dimensions', 'range'];

const marketAttributeSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 60 },
    slug: { type: String, required: true, unique: true },
    description: { type: String, trim: true, maxlength: 300, default: '' },
    type: { type: String, enum: TYPES, required: true },
    options: { type: [optionSchema], default: [] },
    units: { type: [String], default: [] },
    min: { type: Number, default: null },
    max: { type: Number, default: null },
    max_length: { type: Number, default: null },
    filterable: { type: Boolean, default: false },
    searchable: { type: Boolean, default: false },
    visible: { type: Boolean, default: true },
    comparable: { type: Boolean, default: false },
    // May be a purchasable option (each value its own price and stock).
    variation_eligible: { type: Boolean, default: false },
    // Typed in by the customer (engraving, gift message), never stock.
    customization: { type: Boolean, default: false },
    status: { type: String, enum: ['active', 'inactive'], default: 'active' },
  },
  { timestamps }
);

module.exports = mongoose.model('MarketAttribute', marketAttributeSchema);
module.exports.TYPES = TYPES;
