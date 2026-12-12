/**
 * Dish popularity scoring rules, as pure functions (no database), so every
 * rule can be unit-tested on its own. popularityService gathers the data,
 * calls these, and saves the results. Weights and thresholds come from
 * config/popularity.js.
 *
 * The inputs, built by popularityService:
 *  - orderLines: [{ dishId, vendorId, customerId, at }] one per dish in a
 *    delivered, not refunded order placed by a customer account (`at` = when
 *    it was delivered).
 *  - favourites: [{ dishId, vendorId, customerId, at }] one per heart.
 *  - buyers: Set of customer ids with at least one delivered order (any dish,
 *    any time). Only their hearts count.
 *  - linkedAccounts: Map vendorId → Set of customer ids that belong to that
 *    kitchen (same phone or email as the kitchen or one of its staff). Their
 *    orders and hearts on that kitchen's dishes are ignored.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

// Kigali is UTC+2 all year; callers normally pass the configured offset.
const DEFAULT_TIMEZONE_OFFSET_HOURS = 2;

/**
 * The calendar day of a date in local time, as "YYYY-MM-DD".
 * Used to count each customer at most once per dish per day.
 * @param {Date|string} date
 * @param {number} [offsetHours] hours ahead of UTC
 * @returns {string}
 */
function dayKey(date, offsetHours = DEFAULT_TIMEZONE_OFFSET_HOURS) {
  return new Date(new Date(date).getTime() + offsetHours * HOUR_MS).toISOString().slice(0, 10);
}

/**
 * How much a signal from `date` counts: within `recentDays` → recentWeight,
 * within `windowDays` → olderWeight, older → 0 (ignored).
 * @param {Date|string} date
 * @param {Date} now
 * @param {{recentDays:number, windowDays:number, recentWeight:number, olderWeight:number}} settings
 * @returns {number}
 */
function recencyWeight(date, now, settings) {
  const ageInDays = (now.getTime() - new Date(date).getTime()) / DAY_MS;
  // A date slightly in the future (clocks out of step) counts as now.
  if (ageInDays < 0) return settings.recentWeight;
  if (ageInDays <= settings.recentDays) return settings.recentWeight;
  if (ageInDays <= settings.windowDays) return settings.olderWeight;
  return 0;
}

const belongsToKitchen = (linkedAccounts, vendorId, customerId) =>
  Boolean(linkedAccounts?.get(String(vendorId))?.has(String(customerId)));

/**
 * Drops the kitchen's own orders, then keeps one line per customer per dish
 * per day (the latest that day), so ordering many times in one day can't
 * push a dish up.
 * @param {Array<{dishId:string, vendorId:string, customerId:string, at:Date}>} lines
 * @param {{linkedAccounts?:Map<string, Set<string>>, offsetHours?:number}} [options]
 * @returns {Array} the lines that count
 */
function oncePerCustomerPerDay(lines, { linkedAccounts, offsetHours } = {}) {
  const latestPerDay = new Map();
  for (const line of lines) {
    if (!line.customerId || belongsToKitchen(linkedAccounts, line.vendorId, line.customerId)) continue;
    const key = `${line.dishId}|${line.customerId}|${dayKey(line.at, offsetHours)}`;
    const kept = latestPerDay.get(key);
    if (!kept || new Date(line.at) > new Date(kept.at)) latestPerDay.set(key, line);
  }
  return [...latestPerDay.values()];
}

/** An empty signals record for one dish. */
const emptySignals = (dishId, vendorId) => ({
  dishId: String(dishId),
  vendorId: String(vendorId),
  completedOrders: 0,
  orderDays: 0,
  customers: 0,
  repeatBuyers: 0,
  favourites: 0,
  cartAdds: 0,
});

/** Adds the order signals (orders, customers, repeat buyers) to `signalsByDish`. */
function addOrderSignals(signalsByDish, signalsFor, { orderLines, linkedAccounts, now, settings, offsetHours }) {
  const ordersByCustomer = new Map(); // "dishId|customerId" → { dishId, days: Set, latest: Date }

  for (const line of oncePerCustomerPerDay(orderLines, { linkedAccounts, offsetHours })) {
    const weight = recencyWeight(line.at, now, settings);
    if (weight === 0) continue;
    const signals = signalsFor(line.dishId, line.vendorId);
    signals.completedOrders += weight;
    signals.orderDays += 1;

    const key = `${line.dishId}|${line.customerId}`;
    const customer = ordersByCustomer.get(key) || { dishId: String(line.dishId), days: new Set(), latest: null };
    customer.days.add(dayKey(line.at, offsetHours));
    if (!customer.latest || new Date(line.at) > customer.latest) customer.latest = new Date(line.at);
    ordersByCustomer.set(key, customer);
  }

  // A repeat buyer ordered the dish on 2+ different days; they count with the
  // weight of their most recent order.
  for (const customer of ordersByCustomer.values()) {
    const signals = signalsByDish.get(customer.dishId);
    signals.customers += 1;
    if (customer.days.size >= 2) signals.repeatBuyers += recencyWeight(customer.latest, now, settings);
  }
}

/**
 * Adds the favourite signals: one per customer per dish, only from customers
 * who have completed an order (so new accounts made just to heart a dish
 * don't count), never from the kitchen's own accounts.
 */
function addFavouriteSignals(signalsFor, { favourites, buyers, linkedAccounts, now, settings }) {
  const counted = new Set();
  for (const favourite of favourites) {
    if (!favourite.customerId || !buyers.has(String(favourite.customerId))) continue;
    if (belongsToKitchen(linkedAccounts, favourite.vendorId, favourite.customerId)) continue;
    const key = `${favourite.dishId}|${favourite.customerId}`;
    if (counted.has(key)) continue;
    const weight = recencyWeight(favourite.at, now, settings);
    if (weight === 0) continue;
    counted.add(key);
    signalsFor(favourite.dishId, favourite.vendorId).favourites += weight;
  }
}

/**
 * Counts each dish's signals inside the window.
 *  - completedOrders: customer-days with a delivered order, weighted by recency
 *  - orderDays: the same, unweighted (used by the Popular minimum and best sellers)
 *  - customers: different customers who ordered it
 *  - repeatBuyers: customers who ordered it on 2+ different days, weighted
 *  - favourites: hearts from customers with a completed order, weighted
 * @param {{orderLines?:Array, favourites?:Array, buyers?:Set<string>, linkedAccounts?:Map<string, Set<string>>, now?:Date, settings:Object}} input
 * @returns {Map<string, Object>} dishId → signals
 */
function collectSignals({ orderLines = [], favourites = [], buyers = new Set(), linkedAccounts = new Map(), now = new Date(), settings }) {
  const offsetHours = settings.timezoneOffsetHours ?? DEFAULT_TIMEZONE_OFFSET_HOURS;
  const signalsByDish = new Map();
  const signalsFor = (dishId, vendorId) => {
    const id = String(dishId);
    if (!signalsByDish.has(id)) signalsByDish.set(id, emptySignals(id, vendorId));
    return signalsByDish.get(id);
  };

  addOrderSignals(signalsByDish, signalsFor, { orderLines, linkedAccounts, now, settings, offsetHours });
  addFavouriteSignals(signalsFor, { favourites, buyers, linkedAccounts, now, settings });
  return signalsByDish;
}

const roundToTwoDecimals = (value) => Math.round(value * 100) / 100;

/**
 * A dish's popularity score from its signals:
 * orders × order weight + repeat buyers × repeat weight + favourites × favourite weight
 * (+ cart adds × cart weight, only when cart additions are tracked).
 * @param {Object} signals one dish's signals (from collectSignals)
 * @param {Object} settings weights and `cartAddsTracked`
 * @returns {number} rounded to 2 decimals
 */
function scoreOf(signals, settings) {
  const weights = settings.weights;
  return roundToTwoDecimals(
    signals.completedOrders * weights.completedOrder +
      signals.repeatBuyers * weights.repeatBuyer +
      signals.favourites * weights.favourite +
      (settings.cartAddsTracked ? signals.cartAdds * weights.cartAdd : 0)
  );
}

/**
 * Whether a dish has enough real demand to be Popular: at least `minOrders`
 * delivered orders from at least `minCustomers` different customers.
 * @param {{orderDays:number, customers:number}} signals
 * @param {{minOrders:number, minCustomers:number}} settings
 * @returns {boolean}
 */
const meetsPopularMinimum = (signals, settings) =>
  signals.orderDays >= settings.minOrders && signals.customers >= settings.minCustomers;

// Ties go to more orders, then to the id, so every run ranks the same way.
const highestScoreFirst = (a, b) => b.score - a.score || b.orderDays - a.orderDays || (a.dishId < b.dishId ? -1 : 1);
const mostOrdersFirst = (a, b) => b.orderDays - a.orderDays || b.score - a.score || (a.dishId < b.dishId ? -1 : 1);

/**
 * Scores every dish and decides its badges:
 *  - isPopular: in the top N by score AND meets the minimum. A dish below the
 *    minimum is never Popular, whatever its rank.
 *  - isBestSeller: the one dish with the most delivered orders site-wide.
 *  - isKitchenBestSeller: the dish with the most delivered orders in its kitchen.
 * @param {Map<string, Object>} signalsByDish from collectSignals
 * @param {Object} settings
 * @param {{eligible?:Set<string>|null}} [options] dish ids allowed to rank (e.g. not deleted)
 * @returns {{results:Array<Object>, bestSellerId:string|null}}
 */
function rankDishes(signalsByDish, settings, { eligible = null } = {}) {
  const results = [...signalsByDish.values()]
    .filter((signals) => !eligible || eligible.has(signals.dishId))
    .map((signals) => ({ ...signals, score: scoreOf(signals, settings), isPopular: false, isBestSeller: false, isKitchenBestSeller: false }));

  const topScored = results.filter((dish) => dish.score > 0).sort(highestScoreFirst).slice(0, settings.topN);
  for (const dish of topScored) {
    if (meetsPopularMinimum(dish, settings)) dish.isPopular = true;
  }

  const byOrders = results.filter((dish) => dish.orderDays > 0).sort(mostOrdersFirst);
  const bestSeller = byOrders[0] || null;
  if (bestSeller) bestSeller.isBestSeller = true;

  // byOrders is sorted, so the first dish seen for each kitchen is its best seller.
  const kitchensSeen = new Set();
  for (const dish of byOrders) {
    if (kitchensSeen.has(dish.vendorId)) continue;
    kitchensSeen.add(dish.vendorId);
    dish.isKitchenBestSeller = true;
  }

  return { results, bestSellerId: bestSeller?.dishId ?? null };
}

module.exports = {
  DAY_MS,
  dayKey,
  recencyWeight,
  oncePerCustomerPerDay,
  collectSignals,
  scoreOf,
  meetsPopularMinimum,
  rankDishes,
};
