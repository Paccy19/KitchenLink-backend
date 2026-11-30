const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;

/**
 * Something a kitchen offers people to join: barista training, a baking
 * class, an internship, a tasting (Programmes & cohorts module). `type` is
 * the kitchen's own word for it (no fixed list). A programme can exist with
 * no cohort; each cohort is one scheduled intake of it.
 */
const programmeSchema = new mongoose.Schema(
  {
    vendor_id: { type: ObjectId, ref: 'Vendor', required: true },
    title: { type: String, required: true, trim: true },
    description: { type: String, default: '', trim: true },
    type: { type: String, default: '', trim: true },
    cover_image_url: { type: String, default: '' },
    duration_text: { type: String, default: '', trim: true },
    price_rwf: { type: Number, min: 0, default: null },
    application_fee_rwf: { type: Number, min: 0, default: 0 },
    instructor: { type: String, default: '', trim: true },
    location: { type: String, default: '', trim: true },
    // Extra questions on the application form, after the default fields.
    questions: [
      {
        id: { type: String, required: true },
        label: { type: String, required: true, trim: true },
        kind: { type: String, enum: ['text', 'long_text', 'choice', 'yes_no'], default: 'text' },
        options: [{ type: String, trim: true }],
        required: { type: Boolean, default: false },
        _id: false,
      },
    ],
    status: { type: String, enum: ['draft', 'published', 'archived'], default: 'draft' },
    created_by: { type: { type: String, default: null }, id: { type: String, default: null }, name: { type: String, default: '' } },
    deleted_at: { type: Date, default: null },
  },
  { timestamps }
);

programmeSchema.index({ vendor_id: 1, status: 1, created_at: -1 });

module.exports = mongoose.model('Programme', programmeSchema);
