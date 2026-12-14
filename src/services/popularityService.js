/**
 * Dish popularity job: recalculates every dish's popularity_score and its
 * is_popular / is_best_seller / is_kitchen_best_seller badges from real
 * customer activity. Vendors can't set any of these (vendorMenuService strips
 * them). Runs at start-up and every POPULARITY_INTERVAL_MINUTES, or on demand
 * (npm run popularity:recalculate, POST /admin/popularity/recalculate).
 *
 * This file gathers the data from MongoDB and saves the results; the scoring
 * rules themselves are pure functions in ./popularity/scoring.js, and every
 * weight and threshold is in config/popularity.js.
 */
const config = require('../config');
const popularity = require('../config/popularity');
const { MenuItem, Order, Refund, WishlistItem, Vendor, Customer, KitchenStaff } = require('../models');
const { acquireLock, releaseLock } = require('../utils/jobLock');
const { collectSignals, rankDishes, DAY_MS } = require('./popularity/scoring');

const LOCK_NAME = 'popularity-recalculation';
const MINUTE_MS = 60 * 1000;

// Customer choices that took a dish off the order (its price went back).
const REMOVED_ISSUE_CHOICES = new Set(['remove', 'cancel']);

/** The last 9 digits of a phone number, so 07…, +2507… and 2507… compare equal. */
const phoneKey = (phone) => {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 9 ? digits.slice(-9) : '';
};
const emailKey = (email) => String(email || '').trim().toLowerCase();

/** The phone and email keys of an account (prefixed so a phone never matches an email). */
const identityKeys = (phone, email) =>
  [phoneKey(phone) && `p:${phoneKey(phone)}`, emailKey(email) && `e:${emailKey(email)}`].filter(Boolean);

/** The settings the scoring functions need. */
const scoringSettings = () => ({
  ...popularity,
  timezoneOffsetHours: config.vendor.timezoneOffsetHours,
  // The cart keeps only what is in it now, not when things were added.
  cartAddsTracked: false,
});

/** Ids of order items the customer had taken off (removed in a customer issue, or reduced to 0). */
function removedItemIds(order) {
  const removed = new Set();
  for (const issue of order.customer_issues || []) {
    if (!REMOVED_ISSUE_CHOICES.has(issue.choice)) continue;
    for (const id of issue.item_ids || []) removed.add(String(id));
  }
  for (const change of order.change_requests || []) {
    if (change.status === 'approved' && change.quantity_to === 0) removed.add(String(change.item_id));
  }
  return removed;
}

class PopularityService {
  /**
   * Recalculates every dish's score and badges, unless another run (on any
   * server) holds the lock: then this run is skipped and logged.
   * @param {{now?:Date, source?:string}} [options] `source` only labels the log line
   * @returns {Promise<{skipped:true}|{skipped:false, dishes_scored:number, popular:number, best_seller_id:string|null, kitchen_best_sellers:number, cart_adds_counted:boolean, updated_at:Date}>}
   */
  async recalculate({ now = new Date(), source = 'schedule' } = {}) {
    const holder = await acquireLock(LOCK_NAME, popularity.lockMinutes);
    if (!holder) {
      console.log(`[popularity] ${source} run skipped: another recalculation is still running`);
      return { skipped: true };
    }
    const started = Date.now();
    try {
      const summary = await this.#scoreAndSave(now);
      console.log(
        `[popularity] ${source} run: ${summary.dishes_scored} dish(es) scored, ${summary.popular} popular, best seller ${summary.best_seller_id || 'none'} (${Date.now() - started} ms)`
      );
      return { skipped: false, ...summary };
    } finally {
      await releaseLock(LOCK_NAME, holder);
    }
  }

  async #scoreAndSave(now) {
    const settings = scoringSettings();
    const since = new Date(now.getTime() - settings.windowDays * DAY_MS);

    // Every dish that isn't deleted, with its kitchen: only these can rank.
    const dishes = await MenuItem.find({ deleted_at: null }, { vendor_id: 1 }).lean();
    const vendorOfDish = new Map(dishes.map((dish) => [String(dish._id), String(dish.vendor_id)]));

    const orderLines = await this.#orderLines(since, vendorOfDish);
    const favourites = await this.#favourites(since, vendorOfDish);
    const buyers = await this.#customersWithDeliveredOrders();
    const linkedAccounts = await this.#kitchenOwnAccounts([...orderLines, ...favourites]);

    const signalsByDish = collectSignals({ orderLines, favourites, buyers, linkedAccounts, now, settings });
    const { results, bestSellerId } = rankDishes(signalsByDish, settings, { eligible: new Set(vendorOfDish.keys()) });
    await this.#save(results, now);

    return {
      dishes_scored: results.filter((dish) => dish.score > 0).length,
      popular: results.filter((dish) => dish.isPopular).length,
      best_seller_id: bestSellerId,
      kitchen_best_sellers: results.filter((dish) => dish.isKitchenBestSeller).length,
      cart_adds_counted: settings.cartAddsTracked,
      updated_at: now,
    };
  }

  /**
   * One line per dish in each delivered order a customer account placed since
   * `since`. Left out: walk-in and table orders without a customer account
   * (the kitchen creates those itself, so they could inflate its dishes),
   * refunded or cancelled orders, and dishes the customer had taken off.
   */
  async #orderLines(since, vendorOfDish) {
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

    const refundedOrderIds = new Set(
      (await Refund.distinct('order_id', { order_id: { $in: orders.map((o) => o._id) }, kind: 'order_cancelled', status: { $ne: 'failed' } })).map(String)
    );

    const lines = [];
    for (const order of orders) {
      if (refundedOrderIds.has(String(order._id))) continue;
      const removed = removedItemIds(order);
      for (const item of order.items || []) {
        if (item.item_type === 'product' || !item.menu_item_id || removed.has(String(item._id))) continue;
        const dishId = String(item.menu_item_id);
        if (!vendorOfDish.has(dishId)) continue;
        lines.push({
          dishId,
          vendorId: vendorOfDish.get(dishId),
          customerId: String(order.customer_id),
          at: order.delivered_at || order.completed_at,
        });
      }
    }
    return lines;
  }

  /** Hearts given since `since` on dishes that aren't deleted. */
  async #favourites(since, vendorOfDish) {
    const hearts = await WishlistItem.find({ created_at: { $gte: since } }, { customer_id: 1, menu_item_id: 1, created_at: 1 }).lean();
    return hearts
      .filter((heart) => vendorOfDish.has(String(heart.menu_item_id)))
      .map((heart) => ({
        dishId: String(heart.menu_item_id),
        vendorId: vendorOfDish.get(String(heart.menu_item_id)),
        customerId: String(heart.customer_id),
        at: heart.created_at,
      }));
  }

  /** Customers with at least one delivered, not refunded order (any time): only their hearts count. */
  async #customersWithDeliveredOrders() {
    const ids = await Order.distinct('customer_id', { status: 'delivered', customer_id: { $ne: null }, payment_status: { $ne: 'refunded' } });
    return new Set(ids.map(String));
  }

  /**
   * vendorId → Set of customer ids that belong to that kitchen: the same phone
   * number or email as the kitchen account or one of its staff (former staff
   * included). Their activity on that kitchen's dishes is ignored.
   */
  async #kitchenOwnAccounts(signals) {
    const vendorIds = [...new Set(signals.map((signal) => signal.vendorId))];
    const customerIds = [...new Set(signals.map((signal) => signal.customerId))];
    const ownAccounts = new Map();
    if (!vendorIds.length || !customerIds.length) return ownAccounts;

    const [vendors, staff, customers] = await Promise.all([
      Vendor.find({ _id: { $in: vendorIds } }, { phone: 1, email: 1 }).lean(),
      KitchenStaff.find({ vendor_id: { $in: vendorIds } }, { vendor_id: 1, phone: 1, email: 1 }).lean(),
      Customer.find({ _id: { $in: customerIds } }, { phone_number: 1, email: 1 }).lean(),
    ]);

    const vendorsByKey = new Map(); // identity key → Set of vendor ids
    const claim = (keys, vendorId) => {
      for (const key of keys) {
        if (!vendorsByKey.has(key)) vendorsByKey.set(key, new Set());
        vendorsByKey.get(key).add(String(vendorId));
      }
    };
    for (const vendor of vendors) claim(identityKeys(vendor.phone, vendor.email), vendor._id);
    for (const member of staff) claim(identityKeys(member.phone, member.email), member.vendor_id);

    for (const customer of customers) {
      for (const key of identityKeys(customer.phone_number, customer.email)) {
        for (const vendorId of vendorsByKey.get(key) || []) {
          if (!ownAccounts.has(vendorId)) ownAccounts.set(vendorId, new Set());
          ownAccounts.get(vendorId).add(String(customer._id));
        }
      }
    }
    return ownAccounts;
  }

  /** Writes the new scores and badges and resets every other dish, so stale badges disappear. */
  async #save(results, now) {
    const dishesToSet = results.filter((dish) => dish.score > 0 || dish.isBestSeller || dish.isKitchenBestSeller);
    const operations = dishesToSet.map((dish) => ({
      updateOne: {
        filter: { _id: dish.dishId },
        update: {
          $set: {
            popularity_score: dish.score,
            is_popular: dish.isPopular,
            is_best_seller: dish.isBestSeller,
            is_kitchen_best_seller: dish.isKitchenBestSeller,
            popularity_updated_at: now,
          },
        },
      },
    }));
    operations.push({
      updateMany: {
        filter: {
          _id: { $nin: dishesToSet.map((dish) => dish.dishId) },
          $or: [{ popularity_score: { $gt: 0 } }, { is_popular: true }, { is_best_seller: true }, { is_kitchen_best_seller: true }],
        },
        update: {
          $set: { popularity_score: 0, is_popular: false, is_best_seller: false, is_kitchen_best_seller: false, popularity_updated_at: now },
        },
      },
    });
    await MenuItem.bulkWrite(operations, { ordered: false });
  }

  /**
   * Runs a recalculation now (start-up) and then every `intervalMinutes`.
   * @param {number} [intervalMinutes] 0 turns the schedule off
   * @returns {NodeJS.Timeout|null} the timer, or null when off
   */
  start(intervalMinutes = popularity.intervalMinutes) {
    if (!intervalMinutes) {
      console.log('[popularity] scheduled recalculation is off (POPULARITY_INTERVAL_MINUTES=0)');
      return null;
    }
    const run = (source) =>
      this.recalculate({ source }).catch((error) => console.error('[popularity] recalculation failed:', error.message));
    // eslint-disable-next-line @typescript-eslint/no-floating-promises -- run() ends in .catch(), which logs every failure.
    run('start-up');
    const timer = setInterval(() => run('schedule'), intervalMinutes * MINUTE_MS);
    timer.unref?.();
    return timer;
  }
}

module.exports = new PopularityService();
module.exports.LOCK_NAME = LOCK_NAME;
module.exports.phoneKey = phoneKey;
