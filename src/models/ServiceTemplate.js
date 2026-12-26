const mongoose = require('mongoose');
const timestamps = require('./timestamps');

/**
 * NEARBY SERVICES: a default service in a category (Haircut, Full detailing...)
 * with a full configuration: pricing, choices, extras, counted things and the
 * questions asked before booking (validated by services/neighbour/serviceConfig).
 * A provider adds a copy to their menu and customises it; editing a template
 * bumps `version` and never changes the copies already made.
 */
const serviceTemplateSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, trim: true, maxlength: 60 },
    category_key: { type: String, required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 60 },
    description: { type: String, trim: true, maxlength: 300, default: '' },
    duration_minutes: { type: Number, required: true, min: 5 },
    pricing: { type: mongoose.Schema.Types.Mixed, required: true },
    option_groups: { type: [mongoose.Schema.Types.Mixed], default: [] },
    add_ons: { type: [mongoose.Schema.Types.Mixed], default: [] },
    quantities: { type: [mongoose.Schema.Types.Mixed], default: [] },
    requirements: { type: [mongoose.Schema.Types.Mixed], default: [] },
    version: { type: Number, default: 1 },
    sort: { type: Number, default: 100 },
    active: { type: Boolean, default: true },
    updated_by: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
  },
  { timestamps }
);

module.exports = mongoose.model('ServiceTemplate', serviceTemplateSchema);
