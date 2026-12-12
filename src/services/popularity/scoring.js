/**
 * Dish popularity scoring: pure functions (no database), so every rule can be
 * unit-tested. popularityService gathers the data and saves the results.
 *
 * Inputs (already limited to the scoring window by the caller, but every
 * function re-checks dates against `now`):
 *  - orderLines: [{ dishId, vendorId, customerId, at }] one per dish in a
 *    delivered, not refunded order placed by a customer account (`at` = when
 *    it was delivered).
 *  - favourites: [{ dishId, vendorId, customerId, at }] one per heart.
 *  - buyers: Set of customer ids with at least one delivered order (any dish,
 *    any time): only their hearts count.
 *  - linkedAccounts: Map vendorId → Set of customer ids that belong to that
 *    kitchen (same phone or email as the kitchen or one of its staff): their
 *    orders and hearts on that kitchen's dishes are ignored.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** The calendar day of a date in Kigali time ("2026-12-12"), for once-per-day counting. */
function dayKey(date, offsetHours = 2) {
  return new Date(new Date(date).getTime() + offsetHours * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** How much a signal from `date` counts: recent → recentWeight, within the window → olderWeight, else 0. */
function recencyWeight(date, now, settings) {
  const age = (now.getTime() - new Date(date).getTime()) / DAY_MS;
  if (age < 0) return settings.recentWeight; // clock skew: treat as now
  if (age <= settings.recentDays) return settings.recentWeight;
  if (age <= settings.windowDays) return settings.olderWeight;
  return 0;
}

const isLinked = (linkedAccounts, vendorId, customerId) =>
  Boolean(linkedAccounts?.get(String(vendorId))?.has(String(customerId)));

/**
 * Removes self-orders (and self-hearts), then keeps one entry per customer
 * per dish per day: the latest of that day.
 */
function oncePerCustomerPerDay(lines, { linkedAccounts, offsetHours } = {}) {
  const kept = new Map();
  for (const line of lines) {
    if (!line.customerId || isLinked(linkedAccounts, line.vendorId, line.customerId)) continue;
    const key = `${line.dishId}|${line.customerId}|${dayKey(line.at, offsetHours)}`;
    const previous = kept.get(key);
    if (!previous || new Date(line.at) > new Date(previous.at)) kept.set(key, line);
  }
  return [...kept.values()];
}

/**
 * Per dish: weighted and raw counts of each signal.
 * Returns Map dishId → { dishId, vendorId, completedOrders, orderDays,
 * customers, repeatBuyers, favourites, cartAdds }.
 *   completedOrders: weighted customer-days with a delivered order
 *   orderDays: the same, unweighted (used by the badge minimums)
 *   customers: different customers who ordered it
 *   repeatBuyers: weighted customers who ordered it on 2+ different days
 *     (weighted by their most recent order)
 */
function collectSignals({ orderLines = [], favourites = [], buyers = new Set(), linkedAccounts = new Map(), now = new Date(), settings }) {
  const offsetHours = settings.timezoneOffsetHours ?? 2;
  const stats = new Map();
  const statFor = (dishId, vendorId) => {
    const id = String(dishId);
    if (!stats.has(id)) {
      stats.set(id, {
        dishId: id,
        vendorId: String(vendorId),
        completedOrders: 0,
        orderDays: 0,
        customers: 0,
        repeatBuyers: 0,
        favourites: 0,
        cartAdds: 0,
      });
    }
    return stats.get(id);
  };

  // Orders: one per customer per dish per day, inside the window.
  const days = oncePerCustomerPerDay(orderLines, { linkedAccounts, offsetHours });
  const perCustomer = new Map(); // dishId|customerId → { days: Set, latest: Date }
  for (const line of days) {
    const weight = recencyWeight(line.at, now, settings);
    if (weight === 0) continue;
    const stat = statFor(line.dishId, line.vendorId);
    stat.completedOrders += weight;
    stat.orderDays += 1;
    const key = `${line.dishId}|${line.customerId}`;
    const entry = perCustomer.get(key) || { dishId: String(line.dishId), days: new Set(), latest: null };
    entry.days.add(dayKey(line.at, offsetHours));
    if (!entry.latest || new Date(line.at) > entry.latest) entry.latest = new Date(line.at);
    perCustomer.set(key, entry);
  }
  for (const entry of perCustomer.values()) {
    const stat = stats.get(entry.dishId);
    stat.customers += 1;
    if (entry.days.size >= 2) stat.repeatBuyers += recencyWeight(entry.latest, now, settings);
  }

  // Hearts: only from customers who have completed an order; one per customer per dish.
  const hearted = new Set();
  for (const fav of favourites) {
    if (!fav.customerId || !buyers.has(String(fav.customerId))) continue;
    if (isLinked(linkedAccounts, fav.vendorId, fav.customerId)) continue;
    const key = `${fav.dishId}|${fav.customerId}`;
    if (hearted.has(key)) continue;
    const weight = recencyWeight(fav.at, now, settings);
    if (weight === 0) continue;
    hearted.add(key);
    statFor(fav.dishId, fav.vendorId).favourites += weight;
  }

  return stats;
}

const round2 = (value) => Math.round(value * 100) / 100;

/** The score of one dish's signals. Cart additions count only when cartAddsTracked. */
function scoreOf(stat, settings) {
  const w = settings.weights;
  return round2(
    stat.completedOrders * w.completedOrder +
      stat.repeatBuyers * w.repeatBuyer +
      stat.favourites * w.favourite +
      (settings.cartAddsTracked ? stat.cartAdds * w.cartAdd : 0)
  );
}

/** Meets the Popular minimum: enough delivered orders from enough different customers. */
const meetsPopularMinimum = (stat, settings) =>
  stat.orderDays >= settings.minOrders && stat.customers >= settings.minCustomers;

// Highest first; ties by more orders, then by id so results are stable.
const byScore = (a, b) => b.score - a.score || b.orderDays - a.orderDays || (a.dishId < b.dishId ? -1 : 1);
const byOrders = (a, b) => b.orderDays - a.orderDays || b.score - a.score || (a.dishId < b.dishId ? -1 : 1);

/**
 * Scores and badges for every dish with signals.
 * Returns { results: [{ dishId, vendorId, score, isPopular, isBestSeller,
 * isKitchenBestSeller, ...signals }], bestSellerId }.
 *  - isBestSeller: the one dish with the most delivered orders site-wide
 *  - isKitchenBestSeller: the dish with the most delivered orders in its kitchen
 *  - isPopular: in the top N by score AND meets the minimum (a dish below the
 *    minimum is never Popular, whatever its rank)
 * `eligible` (optional Set of dish ids) limits who can rank (e.g. not deleted).
 */
function rankDishes(stats, settings, { eligible = null } = {}) {
  const results = [...stats.values()]
    .filter((stat) => !eligible || eligible.has(stat.dishId))
    .map((stat) => ({ ...stat, score: scoreOf(stat, settings), isPopular: false, isBestSeller: false, isKitchenBestSeller: false }));

  const ranked = [...results].filter((r) => r.score > 0).sort(byScore);
  for (const r of ranked.slice(0, settings.topN)) {
    if (meetsPopularMinimum(r, settings)) r.isPopular = true;
  }

  const withOrders = results.filter((r) => r.orderDays > 0).sort(byOrders);
  const best = withOrders[0] || null;
  if (best) best.isBestSeller = true;

  const kitchenBest = new Map();
  for (const r of withOrders) if (!kitchenBest.has(r.vendorId)) kitchenBest.set(r.vendorId, r);
  for (const r of kitchenBest.values()) r.isKitchenBestSeller = true;

  return { results, bestSellerId: best?.dishId ?? null };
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
