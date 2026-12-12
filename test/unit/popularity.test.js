const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  recencyWeight,
  oncePerCustomerPerDay,
  collectSignals,
  scoreOf,
  meetsPopularMinimum,
  rankDishes,
} = require('../../src/services/popularity/scoring');

const NOW = new Date('2026-12-12T10:00:00Z');
const daysAgo = (days, hour = 10) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000 + (hour - 10) * 60 * 60 * 1000);

const SETTINGS = {
  windowDays: 30,
  recentDays: 7,
  recentWeight: 1,
  olderWeight: 0.5,
  weights: { completedOrder: 5, repeatBuyer: 8, favourite: 2, cartAdd: 1 },
  topN: 8,
  minOrders: 5,
  minCustomers: 3,
  timezoneOffsetHours: 2,
  cartAddsTracked: false,
};

const order = (dishId, customerId, at, vendorId = 'v1') => ({ dishId, vendorId, customerId, at });

test('recency: last 7 days count 1.0, days 8-30 count 0.5, older are ignored', () => {
  assert.equal(recencyWeight(daysAgo(0), NOW, SETTINGS), 1);
  assert.equal(recencyWeight(daysAgo(7), NOW, SETTINGS), 1);
  assert.equal(recencyWeight(daysAgo(8), NOW, SETTINGS), 0.5);
  assert.equal(recencyWeight(daysAgo(30), NOW, SETTINGS), 0.5);
  assert.equal(recencyWeight(daysAgo(31), NOW, SETTINGS), 0);
});

test('score = orders x 5 + repeat buyers x 8 + favourites x 2; cart adds only when tracked', () => {
  const stat = { completedOrders: 3, repeatBuyers: 1, favourites: 2, cartAdds: 10 };
  assert.equal(scoreOf(stat, SETTINGS), 3 * 5 + 1 * 8 + 2 * 2);
  assert.equal(scoreOf(stat, { ...SETTINGS, cartAddsTracked: true }), 3 * 5 + 8 + 4 + 10);
});

test('weighted signals: a recent order counts fully, an older one half, an expired one not at all', () => {
  const stats = collectSignals({
    orderLines: [order('d1', 'c1', daysAgo(1)), order('d1', 'c2', daysAgo(12)), order('d1', 'c3', daysAgo(40))],
    now: NOW,
    settings: SETTINGS,
  });
  const d1 = stats.get('d1');
  assert.equal(d1.completedOrders, 1.5);
  assert.equal(d1.orderDays, 2);
  assert.equal(d1.customers, 2);
  assert.equal(scoreOf(d1, SETTINGS), 7.5);
});

test('once per day: several orders of one dish by one customer on the same day count once', () => {
  const lines = [
    order('d1', 'c1', daysAgo(1, 8)),
    order('d1', 'c1', daysAgo(1, 12)),
    order('d1', 'c1', daysAgo(1, 18)),
    order('d1', 'c1', daysAgo(2)),
  ];
  assert.equal(oncePerCustomerPerDay(lines, { offsetHours: 2 }).length, 2);
  const d1 = collectSignals({ orderLines: lines, now: NOW, settings: SETTINGS }).get('d1');
  assert.equal(d1.orderDays, 2);
  assert.equal(d1.customers, 1);
});

test('repeat buyers: a customer who ordered on 2+ different days, weighted by their latest order', () => {
  const stats = collectSignals({
    orderLines: [
      // c1: two days, latest recent → 1.0
      order('d1', 'c1', daysAgo(1)),
      order('d1', 'c1', daysAgo(20)),
      // c2: two days, both older → 0.5
      order('d1', 'c2', daysAgo(10)),
      order('d1', 'c2', daysAgo(15)),
      // c3: twice the same day → not a repeat buyer
      order('d1', 'c3', daysAgo(3, 9)),
      order('d1', 'c3', daysAgo(3, 15)),
    ],
    now: NOW,
    settings: SETTINGS,
  });
  assert.equal(stats.get('d1').repeatBuyers, 1.5);
});

test('vendor self-orders and self-hearts are ignored (the kitchen owner, staff, same phone or email)', () => {
  const linkedAccounts = new Map([['v1', new Set(['owner'])]]);
  const stats = collectSignals({
    orderLines: [
      order('d1', 'owner', daysAgo(1)),
      order('d1', 'owner', daysAgo(2)),
      order('d1', 'c1', daysAgo(1)),
      // The same person may still count for another kitchen's dish.
      order('d2', 'owner', daysAgo(1), 'v2'),
    ],
    favourites: [
      { dishId: 'd1', vendorId: 'v1', customerId: 'owner', at: daysAgo(1) },
      { dishId: 'd1', vendorId: 'v1', customerId: 'c1', at: daysAgo(1) },
    ],
    buyers: new Set(['owner', 'c1']),
    linkedAccounts,
    now: NOW,
    settings: SETTINGS,
  });
  assert.equal(stats.get('d1').orderDays, 1);
  assert.equal(stats.get('d1').customers, 1);
  assert.equal(stats.get('d1').repeatBuyers, 0);
  assert.equal(stats.get('d1').favourites, 1);
  assert.equal(stats.get('d2').orderDays, 1);
});

test('hearts count only from customers with a completed order, once each, inside the window', () => {
  const stats = collectSignals({
    favourites: [
      { dishId: 'd1', vendorId: 'v1', customerId: 'buyer', at: daysAgo(2) },
      { dishId: 'd1', vendorId: 'v1', customerId: 'buyer', at: daysAgo(3) },
      { dishId: 'd1', vendorId: 'v1', customerId: 'never-ordered', at: daysAgo(1) },
      { dishId: 'd1', vendorId: 'v1', customerId: 'old-buyer', at: daysAgo(10) },
      { dishId: 'd1', vendorId: 'v1', customerId: 'expired', at: daysAgo(45) },
    ],
    buyers: new Set(['buyer', 'old-buyer', 'expired']),
    now: NOW,
    settings: SETTINGS,
  });
  assert.equal(stats.get('d1').favourites, 1.5);
});

/** `orders` delivered orders of `dishId`, from `customers` different customers, all recent. */
function ordersFor(dishId, orders, customers, vendorId = 'v1') {
  return Array.from({ length: orders }, (_, i) => order(dishId, `${dishId}-c${i % customers}`, daysAgo(Math.floor(i / customers)), vendorId));
}

test('Popular minimum: at least 5 delivered orders from at least 3 different customers', () => {
  assert.equal(meetsPopularMinimum({ orderDays: 5, customers: 3 }, SETTINGS), true);
  assert.equal(meetsPopularMinimum({ orderDays: 4, customers: 4 }, SETTINGS), false);
  assert.equal(meetsPopularMinimum({ orderDays: 9, customers: 2 }, SETTINGS), false);
});

test('a dish below the minimum is never Popular, even when it ranks first; top N limits the rest', () => {
  const stats = collectSignals({
    orderLines: [
      // Top score but only 2 customers (lots of repeat orders): never Popular.
      ...ordersFor('loyal', 12, 2),
      // a and c meet the minimum and have repeat buyers (higher scores).
      ...ordersFor('a', 6, 3),
      ...ordersFor('c', 5, 3),
      // Meets the minimum (5 orders, 5 customers) but ranks 4th: outside the top 3.
      ...ordersFor('b', 5, 5),
    ],
    now: NOW,
    settings: SETTINGS,
  });
  const { results } = rankDishes(stats, { ...SETTINGS, topN: 3 });
  const byId = Object.fromEntries(results.map((r) => [r.dishId, r]));
  const order = [...results].sort((x, y) => y.score - x.score).map((r) => r.dishId);
  assert.deepEqual(order, ['loyal', 'a', 'c', 'b']);
  assert.equal(byId.loyal.isPopular, false, 'first, but below the minimum');
  assert.equal(byId.a.isPopular, true);
  assert.equal(byId.c.isPopular, true);
  assert.equal(byId.b.isPopular, false, 'meets the minimum, but outside the top 3');
});

test('if too few dishes qualify, none are Popular, but they keep their scores', () => {
  const stats = collectSignals({ orderLines: [...ordersFor('x', 2, 2), ...ordersFor('y', 1, 1)], now: NOW, settings: SETTINGS });
  const { results } = rankDishes(stats, SETTINGS);
  assert.equal(results.filter((r) => r.isPopular).length, 0);
  assert.ok(results.every((r) => r.score > 0));
});

test('best sellers: one site-wide (most delivered orders) and one per kitchen', () => {
  const stats = collectSignals({
    orderLines: [...ordersFor('k1-top', 6, 6, 'v1'), ...ordersFor('k1-low', 2, 2, 'v1'), ...ordersFor('k2-top', 4, 4, 'v2')],
    now: NOW,
    settings: SETTINGS,
  });
  const { results, bestSellerId } = rankDishes(stats, SETTINGS);
  const byId = Object.fromEntries(results.map((r) => [r.dishId, r]));
  assert.equal(bestSellerId, 'k1-top');
  assert.deepEqual(results.filter((r) => r.isBestSeller).map((r) => r.dishId), ['k1-top']);
  assert.equal(byId['k1-top'].isKitchenBestSeller, true);
  assert.equal(byId['k2-top'].isKitchenBestSeller, true);
  assert.equal(byId['k1-low'].isKitchenBestSeller, false);
});

test('deleted dishes (not eligible) never rank or get badges', () => {
  const stats = collectSignals({ orderLines: [...ordersFor('gone', 9, 9), ...ordersFor('here', 5, 5)], now: NOW, settings: SETTINGS });
  const { results, bestSellerId } = rankDishes(stats, SETTINGS, { eligible: new Set(['here']) });
  assert.deepEqual(results.map((r) => r.dishId), ['here']);
  assert.equal(bestSellerId, 'here');
});
