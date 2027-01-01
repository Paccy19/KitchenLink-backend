const mongoose = require('mongoose');
const timestamps = require('./timestamps');

/**
 * Immutable audit trail of admin actions. Written by the audit middleware /
 * service whenever an admin performs a state-changing operation.
 */
const adminActionLogSchema = new mongoose.Schema(
  {
    admin_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
    admin_name: { type: String, default: '' },
    admin_email: { type: String, default: '' },
    action: { type: String, required: true },
    target_type: {
      type: String,
      enum: [
        'host',
        'host_event',
        'host_withdrawal',
        'vendor',
        'customer',
        'driver',
        'order',
        'payment',
        'commission',
        'payout',
        'withdrawal',
        'delivery',
        'special_delivery',
        'category',
        'complaint',
        'admin',
        'system',
        // The owner's platform money.
        'platform_withdrawal',
        'payout_destination',
        'transaction',
        'reconciliation',
        'refund',
        'admin_member',
        // My Neighbour reports.
        'neighbour_report',
        // Nearby services catalogue (categories, templates, switches) and custom services.
        'service_catalog',
        'neighbour_service',
        'rental_vehicle',
        'neighbour_booking',
        // Marketplace catalogue.
        'market_attribute',
        'category_request',
        // The adverts in each service's hero.
        'hero_advert',
      ],
      default: 'system',
    },
    target_id: { type: String, default: '' },
    target_label: { type: String, default: '' },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
    ip: { type: String, default: '' },
  },
  { timestamps }
);

adminActionLogSchema.index({ created_at: -1 });
adminActionLogSchema.index({ admin_id: 1, created_at: -1 });
adminActionLogSchema.index({ target_type: 1, target_id: 1 });

module.exports = mongoose.model('AdminActionLog', adminActionLogSchema);
