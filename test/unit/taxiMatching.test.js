const { test } = require('node:test');
const assert = require('node:assert/strict');
const { matchTrip, projectOnRoute, simplifyRoute, distanceM } = require('../../src/services/taxi/routeMatching');

// Nyabugogo -> Remera, a straight route split into points (west to east).
const A = { lat: -1.9395, lng: 30.0445 };
const B = { lat: -1.9545, lng: 30.1100 };
const coords = Array.from({ length: 41 }, (_, i) => [A.lng + ((B.lng - A.lng) * i) / 40, A.lat + ((B.lat - A.lat) * i) / 40]);
const along = (f, offsetLat = 0) => ({ lat: A.lat + (B.lat - A.lat) * f + offsetLat, lng: A.lng + (B.lng - A.lng) * f });
const departure = new Date('2027-01-10T07:00:00Z');
const journey = {
  route_line: { coordinates: coords },
  route_distance_m: 8000,
  route_duration_s: 1200,
  departure_at: departure,
  max_detour_m: 2000,
  detour_used_m: 0,
  pickup_points: [],
  dropoff_points: [],
};
const rules = { pickupRadiusM: 2000, dropoffRadiusM: 2000, timeWindowMinutes: 60, timeWindowMaxMinutes: 240, minOverlapRatio: 0.6, minSharedM: 500, maxDetourM: 10000, detourSpeedKmh: 25, roadFactor: 1.3 };
const trip = (from, to, extra = {}) => ({ pickup: from, dropoff: to, at: departure, ...extra });

test('a passenger on the route, same direction, fits with no detour', () => {
  const m = matchTrip(journey, trip(along(0.2), along(0.8)), rules);
  assert.ok(m);
  assert.equal(m.detour_m, 0);
  assert.ok(m.overlap > 0.95);
  assert.ok(m.score > 80);
});

test('the opposite direction never fits', () => {
  assert.equal(matchTrip(journey, trip(along(0.8), along(0.2)), rules), null);
});

test('a pickup 400 m off the route fits with a detour; beyond the driver limit it does not', () => {
  const off = 400 / 110540; // ~400 m north
  const m = matchTrip(journey, trip(along(0.3, off), along(0.9)), rules);
  assert.ok(m);
  assert.ok(m.detour_m > 900 && m.detour_m < 1200, String(m.detour_m));
  assert.equal(matchTrip({ ...journey, max_detour_m: 500 }, trip(along(0.3, off), along(0.9)), rules), null);
  assert.equal(matchTrip({ ...journey, detour_used_m: 1800 }, trip(along(0.3, off), along(0.9)), rules), null, 'detour already used by other passengers counts');
});

test('a pickup too far from the route does not fit', () => {
  assert.equal(matchTrip(journey, trip(along(0.3, 3000 / 110540), along(0.9)), rules), null);
});

test('a short shared stretch of a long trip does not fit (overlap)', () => {
  // Starts on the route but ends far beyond its end.
  const far = { lat: B.lat - 0.05, lng: B.lng + 0.05 };
  assert.equal(matchTrip(journey, trip(along(0.9), far), rules), null);
});

test('time: the driver must reach the pickup within the window', () => {
  const late = new Date(departure.getTime() + 3 * 3600000);
  assert.equal(matchTrip(journey, trip(along(0.2), along(0.8), { at: late }), rules), null);
  assert.ok(matchTrip(journey, trip(along(0.2), along(0.8), { at: late, timeFlexMin: 200 }), rules));
});

test("a driver's preferred pickup point near the passenger means no detour", () => {
  const stop = { ...along(0.3, 300 / 110540), label: 'Petrol station' };
  const m = matchTrip({ ...journey, pickup_points: [stop] }, trip(along(0.3, 500 / 110540), along(0.9)), rules);
  assert.ok(m);
  assert.equal(m.suggested_pickup.label, 'Petrol station');
  assert.equal(m.walk_to_pickup_m > 150, true);
});

test('projection and simplification', () => {
  const p = projectOnRoute(along(0.5), coords);
  assert.ok(p.distanceM < 5);
  assert.ok(Math.abs(p.alongM - distanceM(A, B) / 2) < 50);
  assert.equal(simplifyRoute(coords).length, 2, 'a straight line keeps its two ends');
  assert.equal(simplifyRoute([[30, -1.9], [30, -1.9], [30.1, -1.9]]).length, 2, 'repeated points dropped');
});
