/**
 * TAXI route matching: is a passenger's trip on a driver's route?
 *
 * Pure geometry (no database, no network), so it is fast and unit-tested.
 * Points are { lat, lng }; a route is GeoJSON coordinates [[lng, lat], ...]
 * along the road (from the routing service, not a straight line).
 *
 * For a passenger from P to D and a journey route R:
 *   1. P and D are projected onto R: the nearest point of R, how far it is
 *      (meters) and how far along R it lies.
 *   2. The trip fits when both are close enough to R, D comes after P (same
 *      direction), and enough of the passenger's trip is on R (overlap: the
 *      shared stretch over shared + the distances from P and D to R).
 *   3. The detour is the extra road distance for the driver to leave the route
 *      to P and come back, and the same at D (estimated: 2 x offset x road factor).
 *   4. The time fits when the driver reaches P within the passenger's window.
 * Matches are ranked by a score (higher is better) from overlap, proximity,
 * time and detour. Thresholds come from config.taxi.matching.
 */

const EARTH_M = 6371000;
const toRad = (deg) => (deg * Math.PI) / 180;

/** Great-circle distance in meters. */
function distanceM(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Local flat projection (meters) around a latitude: accurate over a country. */
const projector = (lat0) => {
  const kx = 111320 * Math.cos(toRad(lat0));
  const ky = 110540;
  return {
    toXY: ({ lat, lng }) => ({ x: lng * kx, y: lat * ky }),
    toLatLng: ({ x, y }) => ({ lat: y / ky, lng: x / kx }),
  };
};

/** Length of a route in meters. */
function routeLengthM(coords) {
  let total = 0;
  for (let i = 1; i < coords.length; i += 1) {
    total += distanceM({ lng: coords[i - 1][0], lat: coords[i - 1][1] }, { lng: coords[i][0], lat: coords[i][1] });
  }
  return total;
}

/**
 * The nearest point of the route to `point`: { distanceM, alongM, point }.
 * alongM is the distance along the route from its start to that nearest point.
 */
function projectOnRoute(point, coords) {
  if (!Array.isArray(coords) || coords.length === 0) return null;
  const proj = projector(point.lat);
  const p = proj.toXY(point);
  let best = null;
  let walked = 0;
  for (let i = 0; i < Math.max(1, coords.length - 1); i += 1) {
    const a = { lng: coords[i][0], lat: coords[i][1] };
    const b = coords[i + 1] ? { lng: coords[i + 1][0], lat: coords[i + 1][1] } : a;
    const A = proj.toXY(a);
    const B = proj.toXY(b);
    const dx = B.x - A.x;
    const dy = B.y - A.y;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - A.x) * dx + (p.y - A.y) * dy) / len2));
    const near = proj.toLatLng({ x: A.x + t * dx, y: A.y + t * dy });
    const d = distanceM(point, near);
    const segment = distanceM(a, b);
    if (!best || d < best.distanceM) best = { distanceM: d, alongM: walked + t * segment, point: near };
    walked += segment;
  }
  return best;
}

/**
 * Simplifies a route for storage and matching (Douglas-Peucker, `toleranceM`),
 * dropping repeated points (a GeoJSON line may not repeat a vertex).
 */
function simplifyRoute(coords, toleranceM = 15, maxPoints = 800) {
  const clean = [];
  for (const c of coords || []) {
    const last = clean[clean.length - 1];
    if (!last || last[0] !== c[0] || last[1] !== c[1]) clean.push([Number(c[0]), Number(c[1])]);
  }
  if (clean.length <= 2) return clean.length === 1 ? [clean[0], [clean[0][0] + 0.00001, clean[0][1]]] : clean;
  const proj = projector(clean[0][1]);
  const xy = clean.map(([lng, lat]) => proj.toXY({ lat, lng }));
  const keep = new Uint8Array(clean.length);
  keep[0] = 1;
  keep[clean.length - 1] = 1;
  const stack = [[0, clean.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop();
    let maxD = 0;
    let index = -1;
    const A = xy[first];
    const B = xy[last];
    const dx = B.x - A.x;
    const dy = B.y - A.y;
    const len = Math.hypot(dx, dy) || 1;
    for (let i = first + 1; i < last; i += 1) {
      const d = Math.abs(dy * xy[i].x - dx * xy[i].y + B.x * A.y - B.y * A.x) / len;
      if (d > maxD) {
        maxD = d;
        index = i;
      }
    }
    if (index !== -1 && maxD > toleranceM) {
      keep[index] = 1;
      stack.push([first, index], [index, last]);
    }
  }
  let out = clean.filter((_, i) => keep[i]);
  // Very long routes: thin evenly to stay under maxPoints.
  if (out.length > maxPoints) {
    const step = Math.ceil(out.length / maxPoints);
    out = out.filter((_, i) => i % step === 0 || i === out.length - 1);
  }
  return out;
}

/**
 * Does a passenger's trip fit a journey? Returns null, or the match:
 * { pickup, dropoff (projections), shared_m, overlap, detour_m, detour_s,
 *   eta_pickup (Date), time_diff_min, suggested_pickup, suggested_dropoff, score }.
 *
 * journey: { route_line.coordinates, route_distance_m, route_duration_s,
 *   departure_at, max_detour_m, detour_used_m, pickup_points, dropoff_points }
 * trip: { pickup, dropoff, at (Date), pickupFlexM, dropoffFlexM, timeFlexMin }
 * rules: config.taxi.matching (+ roadFactor)
 */
function matchTrip(journey, trip, rules) {
  const coords = journey.route_line?.coordinates || [];
  const pickup = projectOnRoute(trip.pickup, coords);
  const dropoff = projectOnRoute(trip.dropoff, coords);
  if (!pickup || !dropoff) return null;

  const pickupRadius = Math.min(rules.pickupRadiusM, trip.pickupFlexM ?? rules.pickupRadiusM);
  const dropoffRadius = Math.min(rules.dropoffRadiusM, trip.dropoffFlexM ?? rules.dropoffRadiusM);
  // A preferred pickup / drop-off point of the driver close to the passenger.
  const nearestStop = (stops, at, radius) => (stops || [])
    .map((s) => ({ ...s, walk_m: distanceM(at, s) }))
    .filter((s) => s.walk_m <= radius)
    .sort((a, b) => a.walk_m - b.walk_m)[0] || null;
  const pickupStop = nearestStop(journey.pickup_points, trip.pickup, pickupRadius);
  const dropoffStop = nearestStop(journey.dropoff_points, trip.dropoff, dropoffRadius);

  if (pickup.distanceM > pickupRadius && !pickupStop) return null;
  if (dropoff.distanceM > dropoffRadius && !dropoffStop) return null;

  // Same direction, and enough of it shared.
  const shared = dropoff.alongM - pickup.alongM;
  if (shared < rules.minSharedM) return null;
  // The passenger's trip: to the route, along it, and off it again.
  const overlap = Math.min(1, shared / Math.max(shared + pickup.distanceM + dropoff.distanceM, 1));
  if (overlap < rules.minOverlapRatio) return null;

  // Leaving the route and coming back, at both ends (a preferred stop the
  // driver chose is on their way: no detour there).
  const offPickup = pickupStop ? 0 : pickup.distanceM;
  const offDropoff = dropoffStop ? 0 : dropoff.distanceM;
  const detourM = Math.round(2 * (offPickup + offDropoff) * rules.roadFactor);
  const left = Math.max(0, (journey.max_detour_m ?? 0) - (journey.detour_used_m ?? 0));
  if (detourM > left) return null;
  const detourS = Math.round(detourM / ((rules.detourSpeedKmh * 1000) / 3600));

  // When the driver reaches the pickup, against the passenger's time.
  const routeM = Math.max(1, journey.route_distance_m || routeLengthM(coords));
  const etaMs = new Date(journey.departure_at).getTime() + (pickup.alongM / routeM) * (journey.route_duration_s || 0) * 1000;
  const timeFlex = Math.min(rules.timeWindowMaxMinutes, trip.timeFlexMin ?? rules.timeWindowMinutes);
  const diffMin = trip.at ? (etaMs - new Date(trip.at).getTime()) / 60000 : 0;
  if (Math.abs(diffMin) > timeFlex) return null;

  const score = Math.round(
    100
      - 35 * (1 - overlap)
      - 20 * Math.min(1, pickup.distanceM / Math.max(pickupRadius, 1))
      - 15 * Math.min(1, dropoff.distanceM / Math.max(dropoffRadius, 1))
      - 15 * Math.min(1, Math.abs(diffMin) / Math.max(timeFlex, 1))
      - 15 * Math.min(1, detourM / Math.max(rules.maxDetourM, 1))
  );

  const asPoint = (p, label) => ({ lat: Number(p.lat.toFixed(6)), lng: Number(p.lng.toFixed(6)), label });
  return {
    pickup,
    dropoff,
    shared_m: Math.round(shared),
    overlap: Number(overlap.toFixed(2)),
    detour_m: detourM,
    detour_s: detourS,
    eta_pickup: new Date(etaMs),
    time_diff_min: Math.round(diffMin),
    // Where to meet: the driver's own stop when one is near, else the passenger's point.
    suggested_pickup: pickupStop ? asPoint(pickupStop, pickupStop.label || 'Driver pickup point') : asPoint(trip.pickup, trip.pickup.label || 'Your pickup point'),
    suggested_dropoff: dropoffStop ? asPoint(dropoffStop, dropoffStop.label || 'Driver drop-off point') : asPoint(trip.dropoff, trip.dropoff.label || 'Your drop-off point'),
    walk_to_pickup_m: pickupStop ? Math.round(pickupStop.walk_m) : 0,
    walk_from_dropoff_m: dropoffStop ? Math.round(dropoffStop.walk_m) : 0,
    score: Math.max(0, score),
  };
}

module.exports = { distanceM, projectOnRoute, routeLengthM, simplifyRoute, matchTrip };
