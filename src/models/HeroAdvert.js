const mongoose = require('mongoose');
const timestamps = require('./timestamps');

/**
 * An advert in a service's hero (Food, Groceries, Taxi, Marketplace): a
 * picture with a short title and description under it, optionally opening a
 * page. The hero turns through a service's active adverts every few seconds;
 * a service with none shows KitchenLink's default slides
 * (services/heroAdvertService.js). Managed by super admins.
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
    deleted_at: { type: Date, default: null },
  },
  { timestamps }
);

module.exports = mongoose.model('HeroAdvert', heroAdvertSchema);
