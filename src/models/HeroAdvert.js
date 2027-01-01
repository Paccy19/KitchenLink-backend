const mongoose = require('mongoose');
const timestamps = require('./timestamps');

/**
 * An advert in a service's hero (Food, Groceries, Taxi, Marketplace): a
 * picture with a short title and description under it, optionally opening a
 * page. The hero turns through a service's active adverts every few seconds;
 * a service with none shows KitchenLink's default slides
 * (services/heroAdvertService.js). Managed by super admins.
 *
 * Anyone with a customer account may also advertise (`source: 'customer'`):
 * they send the picture and words for a number of weeks, a super admin
 * approves or rejects it (`review_status`), then they pay the server's price
 * (`price_rwf`, weeks × the weekly price) by mobile money. Paying starts it:
 * `is_active` turns on and `starts_at` / `ends_at` cover the weeks paid. The
 * money is KitchenLink's (Transaction `advert_payment`).
 */
const heroAdvertSchema = new mongoose.Schema(
  {
    service: { type: String, enum: ['food', 'grocery', 'taxi', 'marketplace'], required: true, index: true },
    title: { type: String, required: true, trim: true, maxlength: 60 },
    text: { type: String, default: '', trim: true, maxlength: 160 },
    image_url: { type: String, required: true, trim: true },
    link: { type: String, default: '', trim: true },
    sort_order: { type: Number, default: 0 },
    is_active: { type: Boolean, default: true },
    starts_at: { type: Date, default: null },
    ends_at: { type: Date, default: null },
    created_by: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
    // Paid adverts from customers (null fields on KitchenLink's own adverts).
    source: { type: String, enum: ['admin', 'customer'], default: 'admin', index: true },
    customer_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', default: null, index: true },
    review_status: { type: String, enum: ['pending', 'approved', 'rejected', null], default: null, index: true },
    reviewed_at: { type: Date, default: null },
    reviewed_by: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
    reject_reason: { type: String, default: '', trim: true, maxlength: 300 },
    weeks: { type: Number, default: 0 },
    price_rwf: { type: Number, default: 0 },
    payment_status: { type: String, enum: ['unpaid', 'pending', 'paid', 'failed', null], default: null },
    payment_phone: { type: String, default: '' },
    paid_rwf: { type: Number, default: 0 },
    paid_at: { type: Date, default: null },
    deleted_at: { type: Date, default: null },
  },
  { timestamps }
);

module.exports = mongoose.model('HeroAdvert', heroAdvertSchema);
