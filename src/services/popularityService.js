const config = require('../config');
const popularity = require('../config/popularity');
const { MenuItem, Order, Refund, WishlistItem, Vendor, Customer, KitchenStaff } = require('../models');
const { acquireLock, releaseLock } = require('../utils/jobLock');
const { collectSignals, rankDishes, DAY_MS } = require('./popularity/scoring');

const LOCK_NAME = 'popularity-recalculation';

// Customer choices that took a dish off the order (its price went back).
const REMOVED_ISSUE_CHOICES = new Set(['remove', 'cancel']);

/** The last 9 digits of a phone number, so 07…, +2507… and 2507… compare equal. */
const phoneKey = (phone) => {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 9 ? digits.slice(-9) : '';
};
const emailKey = (email) => String(email || '').trim().toLowerCase();

const settings = () => ({
  ...popularity,
  timezoneOffsetHours: config.vendor.timezoneOffsetHours,
  // The cart keeps only what is in it now, not when things were added.
  cartAddsTracked: false,
});

/**
 * Recalculates every dish's popularity score and badges from real customer
 * activity (config/popularity.js has the weights). Vendors can't set any of
 * it. One run at a time across all servers (a lock document); a run that
 * finds the lock taken is skipped.
 */
class PopularityService {
  async recalculate({ now = new Date(), source = 'schedule' } = {}) {
    const holder = await acquireLock(LOCK_NAME, popularity.lockMinutes);
    if (!holder) {
      console.log(`[popularity] ${source} run skipped: another recalculation is still running`);
      return { skipped: true };
    }
    const started = Date.now();
    try {
      const summary = await this.#run(now);
      console.log(
        `[popularity] ${source} run: ${summary.dishes_scored} dish(es) scored, ${summary.popular} popular, best seller ${summary.best_seller_id || 'none'} (${Date.now() - started} ms)`
      );
      return { skipped: false, ...summary };
    } finally {
      await releaseLock(LOCK_NAME, holder);
    }
  }

  async #run(now) {
    const s = settings();
    const since = new Date(now.getTime() - s.windowDays * DAY_MS);

    const dishes = await MenuItem.find({ deleted_at: null }, { vendor_id: 1 }).lean();
    const vendorOf = new Map(dishes.map((d) => [String(d._id), String(d.vendor_id)]));

    const orderLines = await this.#orderLines(since, vendorOf);
    const favourites = (await WishlistItem.find({ created_at: { $gte: since } }, { customer_id: 1, menu_item_id: 1, created_at: 1 }).lean())
      .filter((f) => vendorOf.has(String(f.menu_item_id)))
      .map((f) => ({
        dishId: String(f.menu_item_id),
        vendorId: vendorOf.get(String(f.menu_item_id)),
        customerId: String(f.customer_id),
        at: f.created_at,
      }));
    const buyers = new Set(
      (await Order.distinct('customer_id', { status: 'delivered', customer_id: { $ne: null }, payment_status: { $ne: 'refunded' } })).map(String)
    );
    const linkedAccounts = await this.#linkedAccounts([...orderLines, ...favourites]);

    const stats = collectSignals({ orderLines, favourites, buyers, linkedAccounts, now, settings: s });
    const { results, bestSellerId } = rankDishes(stats, s, { eligible: new Set(vendorOf.keys()) });
    await this.#save(results, now);

    return {
      dishes_scored: results.filter((r) => r.score > 0).length,
      popular: results.filter((r) => r.isPopular).length,
      best_seller_id: bestSellerId,
      kitchen_best_sellers: results.filter((r) => r.isKitchenBestSeller).length,
      cart_adds_counted: s.cartAddsTracked,
      updated_at: now,
    };
  }

  /**
   * One line per dish in each delivered order a customer account placed in the
   * window. Left out: walk-in and table orders without a customer account,
   * refunded or cancelled orders, and dishes the customer had taken off.
   */
  async #orderLines(since, vendorOf) {
    const orders = await Order.find(
      {
        status: 'delivered',
        customer_id: { $ne: null },
        payment_status: { $ne: 'refunded' },
        $or: [{ delivered_at: { $gte: since } }, { delivered_at: null, completed_at: { $gte: since } }],
      },
      { customer_id: 1, vendor_id: 1, items: 1, delivered_at: 1, completed_at: 1, customer_issues: 1, change_requests: 1 }
    ).lean();
    if (!orders.length) return [];

    const refunded = new Set(
      (await Refund.distinct('order_id', { order_id: { $in: orders.map((o) => o._id) }, kind: 'order_cancelled', status: { $ne: 'failed' } })).map(String)
    );

    const lines = [];
    for (const order of orders) {
      if (refunded.has(String(order._id))) continue;
      const removed = new Set();
      for (const issue of order.customer_issues || []) {
        if (REMOVED_ISSUE_CHOICES.has(issue.choice)) for (const id of issue.item_ids || []) removed.add(String(id));
      }
      for (const change of order.change_requests || []) {
        if (change.status === 'approved' && change.quantity_to === 0) removed.add(String(change.item_id));
      }
      for (const item of order.items || []) {
        if (item.item_type === 'product' || !item.menu_item_id) continue;
        if (removed.has(String(item._id))) continue;
        const dishId = String(item.menu_item_id);
        if (!vendorOf.has(dishId)) continue;
        lines.push({
          dishId,
          vendorId: vendorOf.get(dishId),
          customerId: String(order.customer_id),
          at: order.delivered_at || order.completed_at,
        });
      }
    }
    return lines;
  }

  /**
   * vendorId → Set of customer ids that belong to that kitchen: the same phone
   * number or email as the kitchen account or one of its staff.
   */
  async #linkedAccounts(signals) {
    const vendorIds = [...new Set(signals.map((x) => x.vendorId))];
    const customerIds = [...new Set(signals.map((x) => x.customerId))];
    const linked = new Map();
    if (!vendorIds.length || !customerIds.length) return linked;

    const [vendors, staff, customers] = await Promise.all([
      Vendor.find({ _id: { $in: vendorIds } }, { phone: 1, email: 1 }).lean(),
      KitchenStaff.find({ vendor_id: { $in: vendorIds } }, { vendor_id: 1, phone: 1, email: 1 }).lean(),
      Customer.find({ _id: { $in: customerIds } }, { phone_number: 1, email: 1 }).lean(),
    ]);

    const owners = new Map(); // phone/email key → Set of vendor ids
    const claim = (key, vendorId) => {
      if (!key) return;
      if (!owners.has(key)) owners.set(key, new Set());
      owners.get(key).add(String(vendorId));
    };
    for (const v of vendors) {
      claim(phoneKey(v.phone) && `p:${phoneKey(v.phone)}`, v._id);
      claim(emailKey(v.email) && `e:${emailKey(v.email)}`, v._id);
    }
    for (const member of staff) {
      claim(phoneKey(member.phone) && `p:${phoneKey(member.phone)}`, member.vendor_id);
      claim(emailKey(member.email) && `e:${emailKey(member.email)}`, member.vendor_id);
    }

    for (const c of customers) {
      const keys = [phoneKey(c.phone_number) && `p:${phoneKey(c.phone_number)}`, emailKey(c.email) && `e:${emailKey(c.email)}`];
      for (const key of keys) {
        for (const vendorId of owners.get(key) || []) {
          if (!linked.has(vendorId)) linked.set(vendorId, new Set());
          linked.get(vendorId).add(String(c._id));
        }
      }
    }
    return linked;
  }

  /** Writes the new scores and badges; every other dish is reset, so stale badges disappear. */
  async #save(results, now) {
    const scored = results.filter((r) => r.score > 0 || r.isBestSeller || r.isKitchenBestSeller);
    const ops = scored.map((r) => ({
      updateOne: {
        filter: { _id: r.dishId },
        update: {
          $set: {
            popularity_score: r.score,
            is_popular: r.isPopular,
            is_best_seller: r.isBestSeller,
            is_kitchen_best_seller: r.isKitchenBestSeller,
            popularity_updated_at: now,
          },
        },
      },
    }));
    ops.push({
      updateMany: {
        filter: {
          _id: { $nin: scored.map((r) => r.dishId) },
          $or: [{ popularity_score: { $gt: 0 } }, { is_popular: true }, { is_best_seller: true }, { is_kitchen_best_seller: true }],
        },
        update: {
          $set: { popularity_score: 0, is_popular: false, is_best_seller: false, is_kitchen_best_seller: false, popularity_updated_at: now },
        },
      },
    });
    await MenuItem.bulkWrite(ops, { ordered: false });
  }

  /** Runs now (at start-up) and then every POPULARITY_INTERVAL_MINUTES; 0 turns it off. */
  start(intervalMinutes = popularity.intervalMinutes) {
    if (!intervalMinutes) {
      console.log('[popularity] scheduled recalculation is off (POPULARITY_INTERVAL_MINUTES=0)');
      return null;
    }
    const tick = (source) =>
      this.recalculate({ source }).catch((error) => console.error('[popularity] recalculation failed:', error.message));
    tick('start-up');
    const timer = setInterval(() => tick('schedule'), intervalMinutes * 60 * 1000);
    timer.unref?.();
    return timer;
  }
}

module.exports = new PopularityService();
module.exports.LOCK_NAME = LOCK_NAME;
module.exports.phoneKey = phoneKey;
