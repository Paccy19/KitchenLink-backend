/**
 * Dish popularity: every weight, window and threshold of the system-calculated
 * score (services/popularityService.js, services/popularity/scoring.js).
 * Each value can be changed with its environment variable, no code change.
 *
 *   score = completedOrders × ORDER_WEIGHT
 *         + repeatBuyers    × REPEAT_BUYER_WEIGHT
 *         + validFavourites × FAVOURITE_WEIGHT
 *         + cartAdds        × CART_ADD_WEIGHT
 *
 * Each signal is counted once per customer per dish per day, and weighted by
 * how recent it is: within RECENT_DAYS → RECENT_WEIGHT, up to WINDOW_DAYS →
 * OLDER_WEIGHT, older → ignored.
 */
const number = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

module.exports = {
  // How often the scores are recalculated (and once at start-up).
  intervalMinutes: number('POPULARITY_INTERVAL_MINUTES', 60),
  // A run holds a lock for at most this long, so a crashed run can't block the next ones.
  lockMinutes: number('POPULARITY_LOCK_MINUTES', 10),

  // Windows (days) and recency weights.
  windowDays: number('POPULARITY_WINDOW_DAYS', 30),
  recentDays: number('POPULARITY_RECENT_DAYS', 7),
  recentWeight: number('POPULARITY_RECENT_WEIGHT', 1),
  olderWeight: number('POPULARITY_OLDER_WEIGHT', 0.5),

  // Signal weights.
  weights: {
    completedOrder: number('POPULARITY_ORDER_WEIGHT', 5),
    repeatBuyer: number('POPULARITY_REPEAT_BUYER_WEIGHT', 8),
    favourite: number('POPULARITY_FAVOURITE_WEIGHT', 2),
    // Cart additions are not recorded (the cart only holds what is in it now),
    // so this signal is not counted. Kept here for when they are.
    cartAdd: number('POPULARITY_CART_ADD_WEIGHT', 1),
  },

  // "Popular" badge: in the top N by score AND at least MIN_ORDERS delivered
  // orders from at least MIN_CUSTOMERS different customers in the window.
  topN: number('POPULARITY_TOP_N', 8),
  minOrders: number('POPULARITY_MIN_ORDERS', 5),
  minCustomers: number('POPULARITY_MIN_CUSTOMERS', 3),

  // The "New" slot in Popular dishes: a dish added in the last NEW_DAYS days.
  newDays: number('POPULARITY_NEW_DAYS', 14),
  // Where the New dish goes in the list (4 = the 4th card, end of the first row).
  newSlotPosition: number('POPULARITY_NEW_SLOT_POSITION', 4),
};
