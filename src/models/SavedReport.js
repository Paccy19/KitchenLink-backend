const mongoose = require('mongoose');
const timestamps = require('./timestamps');

/**
 * A report someone saved from the preview (Advanced reports module): the
 * exact report as it was generated, so it never changes when new orders or
 * payments are recorded later. The scheduled period reports (KitchenReport)
 * are separate.
 */
const savedReportSchema = new mongoose.Schema(
  {
    vendor_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true },
    category: { type: String, required: true },
    title: { type: String, required: true, trim: true },
    period: {
      key: { type: String, required: true },
      label: { type: String, default: '' },
      start: { type: Date, default: null },
      end: { type: Date, default: null },
    },
    filters: { type: mongoose.Schema.Types.Mixed, default: {} },
    snapshot: { type: mongoose.Schema.Types.Mixed, required: true },
    generated_by: { type: { type: String, default: null }, id: { type: String, default: null }, name: { type: String, default: '' } },
    generated_at: { type: Date, default: Date.now },
    deleted_at: { type: Date, default: null },
  },
  { timestamps }
);

savedReportSchema.index({ vendor_id: 1, generated_at: -1 });

module.exports = mongoose.model('SavedReport', savedReportSchema);
