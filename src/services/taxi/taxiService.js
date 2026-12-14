const { runInBackground, logFailure } = require('../../utils/background');
const config = require('../../config');
const { DAY_MS } = require('../../utils/time');
const { escapeRegex } = require('../../utils/regex');
const ApiError = require('../../utils/ApiError');
const { parseCoords } = require('../../utils/deliveryValidators');
const { privateRef, buildPublicUrl } = require('../../utils/uploads');
const { TaxiDriver, TaxiJourney, TaxiBooking, Customer, Counter } = require('../../models');
const routeNavigationService = require('../routeNavigationService');
const notificationService = require('../notificationService');
const { simplifyRoute, distanceM, projectOnRoute, routeLengthM } = require('./routeMatching');
const deliveryPricing = require('../deliveryPricingService');
const routeDistanceService = require('../routeDistanceService');
const taxiRules = require('./taxiRules');
const taxiMoney = require('./taxiMoneyService');
const crypto = require('crypto');
const { normalizePhone } = require('../../utils/validators');
const { sendSms } = require('../../utils/sms');

/**
 * TAXI, kept simple: a driver posts a ride they are already making (from,
 * to, when, seats); every upcoming ride is listed on the taxi home screen; a
 * passenger picks one and books instantly. One customer account, both modes.
 *
 * The fare is the server's: the road distance the passenger rides on the
 * driver's route (the whole way, or from their pickup to their drop-off on
 * it), priced with the delivery fee settings (deliveryPricingService), per
 * seat. It is paid in the app like any order (mobile money), held until the
 * ride ends, then shared driver / platform fee (taxiMoneyService).
 */

const T = () => config.taxi;

const isObjectId = (id) => /^[a-f0-9]{24}$/i.test(String(id || ''));
const text = (raw, { field, max = 200, required = false, min = 0 } = {}) => {
  const value = typeof raw === 'string' ? raw.trim() : raw === undefined || raw === null ? '' : null;
  if (value === null) throw ApiError.badRequest(`${field} must be text.`, { [field]: 'expected text' });
  if (required && !value) throw ApiError.badRequest(`${field} is required.`, { [field]: 'required' });
  if (value && value.length < min) throw ApiError.badRequest(`${field} is too short.`, { [field]: `at least ${min} characters` });
  return value.slice(0, max);
};
const wholeNumber = (raw, { field, min, max, fallback }) => {
  if ((raw === undefined || raw === null || raw === '') && fallback !== undefined) return fallback;
  const n = typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) {
    throw ApiError.badRequest(`${field} must be a whole number from ${min} to ${max}.`, { [field]: `expected ${min}-${max}` });
  }
  return n;
};
const parseDate = (raw, field) => {
  const date = raw instanceof Date ? new Date(raw.getTime()) : typeof raw === 'string' || typeof raw === 'number' ? new Date(raw) : null;
  if (!date || Number.isNaN(date.getTime())) throw ApiError.badRequest(`${field} must be a date and time.`, { [field]: 'expected an ISO date' });
  return date;
};
/** A place from `{ latitude|lat, longitude|lng, address }` (in Rwanda). */
const parsePlace = (raw, field) => {
  if (!raw || typeof raw !== 'object') throw ApiError.badRequest(`${field} is required.`, { [field]: 'expected { latitude, longitude, address }' });
  const { lat, lng } = parseCoords(raw, { field, inRwanda: true });
  return { lat, lng, address: text(raw.address ?? raw.label, { field: `${field}.address`, max: 200 }) };
};
const parseStops = (raw, field) => {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 5) throw ApiError.badRequest(`${field} must be a list of at most 5 places.`, { [field]: 'expected up to 5 places' });
  return raw.map((s, i) => {
    const { lat, lng } = parseCoords(s, { field: `${field}[${i}]`, inRwanda: true });
    return { lat, lng, label: text(s.label ?? s.address, { field: `${field}[${i}].label`, max: 120 }) };
  });
};
const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || 'Passenger';
const reference = async (kind, prefix) => `${prefix}-${String(await Counter.next(kind)).padStart(6, '0')}`;

const assertOpen = () => {
  if (!config.services.taxiEnabled) throw new ApiError(403, 'TAXI_NOT_OPEN', 'KitchenLink Taxi is not open yet.');
};

/* ------------------------------ hires ------------------------------ */

// TAXI hires use cars; MOVE IN/OUT the three moving vehicles.
const KIND_LABELS = { car: 'Car', rifani: 'Rifani', pickup: 'Pickup', truck: 'Truck' };
const HIRE_KINDS = { taxi: ['car'], move: ['rifani', 'pickup', 'truck'] };
const HIRE_SERVICES = Object.keys(HIRE_KINDS);
const isHire = (journey) => HIRE_SERVICES.includes(journey?.service);
const H = () => config.taxi.hire;
/** Switched on and seen recently (their Drive page sends the position). */
const isAvailable = (driver) => Boolean(driver?.availability?.on && driver.availability.at
  && Date.now() - new Date(driver.availability.at).getTime() <= H().availableForMinutes * 60000);
/** The price of a hire: road km from pickup to drop-off times the vehicle's price per km. */
const hirePrice = (kind, meters) => Math.round((Math.max(meters, 1000) / 1000) * H().ratePerKmRwf[kind]);

/* ------------------------------ serializers ------------------------------ */

function serializeDriver(driver, { full = false } = {}) {
  if (!driver) return null;
  return {
    id: String(driver._id),
    status: driver.status,
    verified: driver.status === 'approved',
    name: full ? driver.full_name : firstName(driver.full_name),
    profile_photo_url: driver.profile_photo_url || null,
    rating: driver.rating_count ? Number(driver.rating_avg.toFixed(1)) : null,
    rating_count: driver.rating_count || 0,
    completed_trips: driver.completed_trips || 0,
    vehicle: {
      make: driver.vehicle?.make || '',
      model: driver.vehicle?.model || '',
      colour: driver.vehicle?.colour || '',
      seats: driver.vehicle?.seats || 0,
      kind: driver.vehicle?.kind || 'car',
      kind_label: KIND_LABELS[driver.vehicle?.kind || 'car'],
      ...(full ? { plate_number: driver.vehicle?.plate_number || '', year: driver.vehicle?.year ?? null } : {}),
    },
    ...(full
      ? {
          full_name: driver.full_name,
          phone: driver.phone,
          national_id_number: driver.national_id_number,
          licence_number: driver.licence_number,
          licence_expiry: driver.licence_expiry,
          rejection_reason: driver.rejection_reason || '',
          available: isAvailable(driver),
          documents: (driver.verification_documents || []).map((d, index) => ({ index, kind: d.kind, label: d.label, uploaded_at: d.uploaded_at })),
          reviewed_at: driver.reviewed_at,
          created_at: driver.created_at,
        }
      : {}),
  };
}

const placeView = (p) => (p ? { latitude: p.lat, longitude: p.lng, address: p.address ?? p.label ?? '' } : null);
const stopView = (p) => (p ? { latitude: p.lat, longitude: p.lng, label: p.label || '' } : null);

function serializeJourney(journey, { driver = null, viewer = 'public', bookings = null } = {}) {
  return {
    id: String(journey._id),
    reference: journey.reference,
    status: journey.status,
    mode: journey.mode,
    service: journey.service || 'ride',
    vehicle_kind: journey.vehicle_kind || 'car',
    origin: placeView(journey.origin),
    destination: placeView(journey.destination),
    // [[lng, lat], ...] along the road, for the map.
    route: journey.route_line?.coordinates || [],
    route_distance_m: journey.route_distance_m,
    route_duration_s: journey.route_duration_s,
    route_source: journey.route_source,
    departure_at: journey.departure_at,
    arrival_at: new Date(new Date(journey.departure_at).getTime() + (journey.route_duration_s || 0) * 1000),
    seats_total: journey.seats_total,
    seats_available: journey.seats_available,
    // One seat, the whole way (a shorter trip on the route costs less).
    price_per_seat_rwf: wholeRouteFare(journey),
    notes: journey.notes || '',
    vehicle: journey.vehicle || null,
    driver: driver ? serializeDriver(driver) : undefined,
    mine: viewer === 'driver',
    ...(viewer === 'driver'
      ? {
          cancel_reason: journey.cancel_reason || '',
          editable: ['draft', 'published'].includes(journey.status),
          allowed_actions: journeyActions(journey),
          bookings: bookings ? bookings.map((b) => serializeBooking(b, { role: 'driver' })) : undefined,
        }
      : {}),
    created_at: journey.created_at,
  };
}

const journeyActions = (journey) => {
  // A hire is the customer's trip: the driver can only refuse it before starting.
  if (isHire(journey)) return journey.status === 'published' ? ['cancel'] : [];
  if (journey.status === 'draft') return ['edit', 'publish', 'cancel'];
  if (journey.status === 'published') return ['edit', 'cancel'];
  return [];
};

/** Either side may dispute a finished booking for a while (TAXI_DISPUTE_WINDOW_HOURS). */
const canDispute = (booking) => {
  if (booking.dispute?.opened_at) return false;
  const ended = booking.completed_at || booking.updated_at || booking.created_at;
  return Date.now() - new Date(ended).getTime() <= config.taxi.payments.disputeWindowHours * 3600000;
};

// Phone numbers stay out of messages (contact goes through KitchenLink).
const hidePhones = (body) => body.replace(/(\+?\d[\d\s().-]{7,}\d)/g, '[number hidden]');

function serializeBooking(booking, { role, journey = null, driver = null, passenger = null } = {}) {
  const live = taxiRules.LIVE.includes(booking.status);
  return {
    id: String(booking._id),
    reference: booking.reference,
    journey_id: String(booking.journey_id?._id || booking.journey_id),
    service: booking.service || journey?.service || 'ride',
    status: booking.status,
    status_label: taxiRules.LABELS[booking.status] || booking.status,
    seats: booking.seats,
    pickup: stopView(booking.pickup),
    dropoff: stopView(booking.dropoff),
    price_per_seat_rwf: booking.contribution_per_seat_rwf,
    total_rwf: booking.contribution_rwf,
    distance_m: booking.distance_m || null,
    payment_status: booking.payment_status,
    payment_method: booking.payment_method || null,
    paid_rwf: booking.paid_rwf || 0,
    fee_rwf: booking.fee_rwf || 0,
    refunded_rwf: booking.refunded_rwf || 0,
    ...(role === 'driver' ? { driver_earning_rwf: booking.driver_earning_rwf || 0, platform_fee_rwf: booking.platform_fee_rwf || 0 } : {}),
    // The passenger shows this code to the driver at pickup.
    pickup_code: role === 'passenger' && ['confirmed', 'driver_arriving'].includes(booking.status) ? booking.pickup_code || null : undefined,
    eta_pickup: booking.eta_pickup || null,
    picked_up_at: booking.picked_up_at || null,
    completed_at: booking.completed_at || null,
    // What cancelling now would cost the passenger (0 = free).
    cancellation_fee_rwf: role === 'passenger' && journey ? taxiMoney.cancellationFee(booking, journey.departure_at, Date.now(), { hire: isHire(journey) }) : undefined,
    // During the trip the passenger can call their driver.
    driver_phone: role === 'passenger' && live && driver?.phone ? driver.phone : undefined,
    my_rating: role === 'passenger' ? booking.rating_by_passenger?.stars || null : booking.rating_by_driver?.stars || null,
    dispute: booking.dispute?.opened_at ? { opened_by: booking.dispute.opened_by, reason: booking.dispute.reason, opened_at: booking.dispute.opened_at, resolution: booking.dispute.resolution, refund_rwf: booking.dispute.refund_rwf, resolved_at: booking.dispute.resolved_at } : null,
    can_message: live || (booking.status === 'completed' && Date.now() - new Date(booking.completed_at || 0).getTime() < 24 * 3600000),
    can_share: role === 'passenger' && live,
    shared: role === 'passenger' ? Boolean(booking.share_token) : undefined,
    // The driver's position while the trip is on (passenger only).
    driver_location: role === 'passenger' && live && journey?.status === 'in_progress' && journey.driver_location?.at
      ? { latitude: journey.driver_location.lat, longitude: journey.driver_location.lng, at: journey.driver_location.at }
      : undefined,
    cancel_reason: booking.cancel_reason || '',
    cancelled_by: booking.cancelled_by,
    allowed_actions: taxiRules.allowedActions(booking, role, { journeyStatus: journey?.status, canDispute: canDispute(booking) }),
    // The driver sees the passenger's first name only.
    passenger: passenger ? { name: firstName(passenger.name), rating: passenger.rating ?? null } : undefined,
    journey: journey ? serializeJourney(journey, { driver }) : undefined,
    history: (booking.history || []).map((h) => ({ status: h.status, at: h.at, by: h.by, note: h.note })),
    created_at: booking.created_at,
  };
}

/* -------------------------------- helpers -------------------------------- */

const notify = (customerIds, { title, body, link, type = 'taxi_update', data = {} }) =>
  notificationService.notifyCustomers(customerIds.filter(Boolean), { type, title, body, link, data }).catch(logFailure('taxiService: notifyCustomers', 0));

async function myDriver(customer) {
  return TaxiDriver.findOne({ customer_id: customer._id }).lean();
}

async function approvedDriver(customer) {
  const driver = await myDriver(customer);
  if (!driver) throw new ApiError(403, 'DRIVER_NOT_REGISTERED', 'Become a driver first: add your licence and your car.');
  if (driver.status !== 'approved') {
    throw new ApiError(403, 'DRIVER_NOT_VERIFIED', driver.status === 'pending'
      ? 'KitchenLink is still checking your documents. You can publish journeys once you are verified.'
      : 'Your driver account is not verified, so you cannot publish journeys.');
  }
  return driver;
}

/** The road route between two places, simplified for storage and matching. */
async function roadRoute(origin, destination) {
  // No routing service (ROUTING_PROVIDER=none, e.g. tests): a straight line in
  // steps, its length times the road factor.
  if (config.maps.routingProvider === 'none') {
    const steps = 20;
    const coordinates = Array.from({ length: steps + 1 }, (_, i) => [
      Number((origin.lng + ((destination.lng - origin.lng) * i) / steps).toFixed(6)),
      Number((origin.lat + ((destination.lat - origin.lat) * i) / steps).toFixed(6)),
    ]);
    const meters = distanceM(origin, destination) * config.delivery.roadFactor;
    return { coordinates: simplifyRoute(coordinates, 1), distance_m: Math.round(meters), duration_s: Math.round(meters / (30000 / 3600)), source: 'straight' };
  }
  const route = await routeNavigationService.route(origin, destination);
  return {
    coordinates: simplifyRoute(route.geometry),
    distance_m: Math.round(route.distance_m),
    duration_s: Math.round(route.duration_s),
    source: route.source,
  };
}

/** Takes seats on a journey only if they are still free: never overbooks. */
async function holdSeats(journeyId, seats) {
  const result = await TaxiJourney.updateOne(
    { _id: journeyId, status: 'published', seats_available: { $gte: seats } },
    { $inc: { seats_available: -seats } }
  );
  return result.modifiedCount === 1;
}

async function releaseSeats(booking) {
  if (!booking.seats_held) return;
  const claimed = await TaxiBooking.findOneAndUpdate({ _id: booking._id, seats_held: true }, { $set: { seats_held: false } });
  if (!claimed) return;
  await TaxiJourney.updateOne({ _id: booking.journey_id }, { $inc: { seats_available: booking.seats, detour_used_m: -(booking.detour_m || 0) } });
}

/** Moves a booking from its current status, if `who` may (atomic on the status). */
async function moveBooking(booking, to, who, { note = '', set = {} } = {}) {
  if (!taxiRules.canMove(booking.status, to, who)) {
    throw ApiError.conflict(`This booking is ${taxiRules.LABELS[booking.status]?.toLowerCase() || booking.status}: it can't be changed that way now.`, 'INVALID_TRANSITION');
  }
  const updated = await TaxiBooking.findOneAndUpdate(
    { _id: booking._id, status: booking.status },
    { $set: { status: to, ...set }, $push: { history: { status: to, at: new Date(), by: who, note } } },
    { returnDocument: 'after' }
  ).lean();
  if (!updated) throw ApiError.conflict('This booking just changed. Refresh and try again.', 'BOOKING_CHANGED');
  return updated;
}

// A booking left unpaid this long ends and gives its seats back.
const UNPAID_MINUTES = 15;

/**
 * The fare for `meters` of a journey's road route, one seat: the delivery fee
 * formula and the admin's delivery prices. Null when it can't be priced (the
 * per-meter prices need a real road distance and this route has none).
 */
function fareFor(journey, meters) {
  const road = routeDistanceService.isRoadDistance({ source: journey.route_source });
  try {
    return deliveryPricing.feeForRoute({ distance_m: meters, distance_km: meters / 1000, source: road ? journey.route_source : 'straight' }).fee;
  } catch {
    return null;
  }
}
const wholeRouteFare = (journey) => fareFor(journey, journey.route_distance_m || 0);

/**
 * Where the passenger gets on and off: the start and the end of the ride
 * unless they choose points on (or near) its route. Returns the points, the
 * road meters between them on the route and when the driver should be at the
 * pickup.
 */
function tripOnRoute(journey, body = {}) {
  const coords = journey.route_line?.coordinates || [];
  const total = routeLengthM(coords) || 1;
  const radius = T().matching.pickupRadiusM;
  const place = (raw, field, fallback, end) => {
    if (!raw) return { point: { lat: fallback.lat, lng: fallback.lng, label: fallback.address || '' }, along: end ? total : 0 };
    const { lat, lng } = parseCoords({ lat: raw.latitude ?? raw.lat, lng: raw.longitude ?? raw.lng }, { field, inRwanda: true });
    const on = projectOnRoute({ lat, lng }, coords);
    if (!on || on.distanceM > radius) {
      throw ApiError.badRequest(`Your ${field === 'pickup' ? 'pickup' : 'drop-off'} is too far from this ride's route. Choose a place along it.`, { [field]: `within ${radius} m of the route` });
    }
    return { point: { lat, lng, label: text(raw.label ?? raw.address, { field: `${field}.label`, max: 120 }) }, along: on.alongM };
  };
  const from = place(body.pickup, 'pickup', journey.origin, false);
  const to = place(body.dropoff, 'dropoff', journey.destination, true);
  if (to.along - from.along < T().matching.minSharedM) {
    throw ApiError.badRequest('Your drop-off must come after your pickup, in the direction this ride is going.', { dropoff: 'after the pickup on the route' });
  }
  const share = (to.along - from.along) / total;
  return {
    pickup: from.point,
    dropoff: to.point,
    meters: Math.round(share * (journey.route_distance_m || 0)),
    eta_pickup: new Date(new Date(journey.departure_at).getTime() + Math.round((from.along / total) * (journey.route_duration_s || 0)) * 1000),
  };
}

/** Bookings never paid within UNPAID_MINUTES end, and their seats come back. */
async function expireUnpaid(filter = {}) {
  const stale = await TaxiBooking.find({ ...filter, status: 'pending_payment', payment_status: { $ne: 'pending' }, created_at: { $lt: new Date(Date.now() - UNPAID_MINUTES * 60000) } }).lean();
  for (const b of stale) {
    const moved = await moveBooking(b, 'cancelled', 'system', { note: 'Not paid in time', set: { cancel_reason: 'Not paid in time.', cancelled_by: 'system' } }).catch(() => null);
    if (moved) {
      await releaseSeats(b);
      await closeHire(b.journey_id, 'Not paid in time');
    }
  }
}

/**
 * A hire whose customer cancelled (or did not pay) before the trip: the
 * journey ends and the driver is available again.
 */
async function closeHire(journeyId, note) {
  const journey = await TaxiJourney.findOneAndUpdate(
    { _id: journeyId, service: { $in: HIRE_SERVICES }, status: { $in: ['published', 'in_progress'] } },
    { $set: { status: 'cancelled', cancelled_at: new Date(), cancel_reason: note }, $push: { history: { status: 'cancelled', at: new Date(), note } } },
    { returnDocument: 'after' }
  ).lean();
  if (journey) await TaxiDriver.updateOne({ _id: journey.driver_id }, { $set: { 'availability.on': true, 'availability.at': new Date() } });
}

/* -------------------------------- service -------------------------------- */

class TaxiService {
  status() {
    return { open: config.services.taxiEnabled, seats_max: T().seatsMax, payment_methods: ['mobile_money'], unpaid_minutes: UNPAID_MINUTES };
  }

  /* ---------------------------- driver mode ---------------------------- */

  async getDriver(customer) {
    const driver = await myDriver(customer);
    return { driver: serializeDriver(driver, { full: true }), can_publish: driver?.status === 'approved' };
  }

  /**
   * POST /taxi/driver — become a driver (or send corrected details while
   * pending / after a rejection). Kept short: a photo of the driving licence
   * (`licence`, required the first time) and the car: `vehicle` { make (the
   * car, e.g. "Toyota Corolla"), colour, plate_number, seats }. The name and
   * phone come from the account; `profile_photo` is optional.
   */
  async applyDriver(customer, body = {}, files = {}) {
    assertOpen();
    const account = await Customer.findById(customer._id).lean();
    if (!account?.phone_number) {
      throw new ApiError(400, 'PHONE_REQUIRED', 'Add your phone number to your account first: drivers are reached by phone.', { phone: 'required' });
    }
    const existing = await myDriver(customer);
    if (existing && ['approved', 'suspended'].includes(existing.status)) {
      throw ApiError.conflict(existing.status === 'approved' ? 'You are already a verified driver.' : 'Your driver account is suspended. Contact KitchenLink support.', 'DRIVER_EXISTS');
    }
    const vehicle = typeof body.vehicle === 'string' ? (() => { try { return JSON.parse(body.vehicle); } catch { return null; } })() : body.vehicle;
    if (!vehicle || typeof vehicle !== 'object') throw ApiError.badRequest('Tell us about your car.', { vehicle: 'expected { make, colour, plate_number, seats }' });
    const kind = vehicle.kind === undefined || vehicle.kind === null || vehicle.kind === '' ? 'car' : String(vehicle.kind);
    if (!KIND_LABELS[kind]) throw ApiError.badRequest('Choose the type of vehicle.', { 'vehicle.kind': `expected one of: ${Object.keys(KIND_LABELS).join(', ')}` });
    const plate = text(vehicle.plate_number, { field: 'vehicle.plate_number', max: 12, required: true }).toUpperCase().replace(/\s+/g, ' ');
    if (!/^[A-Z0-9 ]{5,12}$/.test(plate)) throw ApiError.badRequest('That is not a valid plate number (e.g. RAB 123 C).', { 'vehicle.plate_number': 'expected letters and digits' });
    const fields = {
      full_name: text(body.full_name || account.name, { field: 'full_name', max: 80, required: true, min: 2 }),
      phone: account.phone_number,
      vehicle: {
        make: text(vehicle.make, { field: 'vehicle.make', max: 60, required: true }),
        model: text(vehicle.model, { field: 'vehicle.model', max: 40 }),
        colour: text(vehicle.colour, { field: 'vehicle.colour', max: 30, required: true }),
        plate_number: plate,
        // Moving vehicles (rifani, pickup, truck) carry goods: seats are optional.
        seats: wholeNumber(vehicle.seats, { field: 'vehicle.seats', min: 1, max: T().seatsMax, ...(kind === 'car' ? {} : { fallback: 1 }) }),
        kind,
      },
    };
    // Documents: new uploads replace the same kind.
    const labels = { licence: 'Driving licence', national_id: 'National ID', vehicle_registration: 'Vehicle registration', insurance: 'Insurance' };
    const docs = [...(existing?.verification_documents || [])];
    for (const kind of Object.keys(labels)) {
      const file = (files[kind] || [])[0];
      if (!file) continue;
      const index = docs.findIndex((d) => d.kind === kind);
      const doc = { kind, label: labels[kind], url: privateRef(file.filename), uploaded_at: new Date() };
      if (index >= 0) docs[index] = doc;
      else docs.push(doc);
    }
    if (!docs.some((d) => d.kind === 'licence')) {
      throw ApiError.badRequest('Add a photo of your driving licence.', { licence: 'required' });
    }
    const photo = (files.profile_photo || [])[0];
    const update = {
      ...fields,
      verification_documents: docs,
      status: 'pending',
      rejection_reason: '',
      ...(photo ? { profile_photo_url: buildPublicUrl(photo.filename) } : {}),
    };
    const driver = await TaxiDriver.findOneAndUpdate(
      { customer_id: customer._id },
      { $set: update, $setOnInsert: { customer_id: customer._id } },
      { upsert: true, returnDocument: 'after' }
    ).lean();
    runInBackground('taxiService: notifyAdmin', notificationService.notifyAdmin({
      type: 'driver_application',
      title: existing ? 'Taxi driver updated their application' : 'New taxi driver application',
      body: `${driver.full_name} (${[driver.vehicle.make, driver.vehicle.model].filter(Boolean).join(' ')}, ${driver.vehicle.plate_number}) wants to drive passengers.`,
      link: '/admin-dashboard/people/taxi-drivers',
    }));
    return { driver: serializeDriver(driver, { full: true }), can_publish: false };
  }

  /* ------------------------------- journeys ------------------------------ */

  /** POST /taxi/routes/preview — the road route, before publishing. */
  async previewRoute(customer, body = {}) {
    assertOpen();
    const origin = parsePlace(body.origin, 'origin');
    const destination = parsePlace(body.destination, 'destination');
    const route = await roadRoute(origin, destination);
    return { route: route.coordinates, distance_m: route.distance_m, duration_s: route.duration_s, source: route.source };
  }

  async #journeyFields(body, driver, { partial = false, current = null } = {}) {
    const has = (k) => body[k] !== undefined;
    const out = {};
    if (!partial || has('origin')) out.origin = parsePlace(body.origin, 'origin');
    if (!partial || has('destination')) out.destination = parsePlace(body.destination, 'destination');
    if (!partial || has('departure_at') || has('leave_now')) {
      const now = Date.now();
      const leaveNow = body.leave_now === true || body.leave_now === 'true';
      const at = leaveNow ? new Date(now + 5 * 60000) : parseDate(body.departure_at, 'departure_at');
      if (at.getTime() < now - 5 * 60000) throw ApiError.badRequest('The departure time has passed.', { departure_at: 'must be in the future' });
      if (at.getTime() > now + T().maxDaysAhead * DAY_MS) {
        throw ApiError.badRequest(`Publish journeys at most ${T().maxDaysAhead} days ahead.`, { departure_at: `within ${T().maxDaysAhead} days` });
      }
      out.departure_at = at;
      out.mode = leaveNow || at.getTime() - now <= T().immediateWithinMinutes * 60000 ? 'immediate' : 'scheduled';
    }
    if (!partial || has('seats')) {
      out.seats_total = wholeNumber(body.seats, { field: 'seats', min: 1, max: driver.vehicle.seats });
    }
    if (!partial || has('notes')) out.notes = text(body.notes, { field: 'notes', max: 500 });
    // A new start or end: the road route again.
    if (out.origin || out.destination) {
      const origin = out.origin || current.origin;
      const destination = out.destination || current.destination;
      if (distanceM(origin, destination) < 300) throw ApiError.badRequest('The start and the destination are too close together.', { destination: 'at least 300 m from the start' });
      const route = await roadRoute(origin, destination);
      Object.assign(out, {
        route_line: { type: 'LineString', coordinates: route.coordinates },
        route_distance_m: route.distance_m,
        route_duration_s: route.duration_s,
        route_source: route.source,
      });
    }
    return out;
  }

  /** POST /taxi/journeys — `publish: false` keeps it as a draft. */
  async createJourney(customer, body = {}) {
    assertOpen();
    const driver = await approvedDriver(customer);
    const fields = await this.#journeyFields(body, driver);
    const publish = body.publish !== false && body.publish !== 'false';
    const now = new Date();
    const journey = await TaxiJourney.create({
      ...fields,
      reference: await reference('taxi_journey', 'TJ'),
      driver_id: driver._id,
      driver_customer_id: customer._id,
      seats_available: fields.seats_total,
      vehicle: { make: driver.vehicle.make, model: driver.vehicle.model, colour: driver.vehicle.colour, plate_number: driver.vehicle.plate_number },
      status: publish ? 'published' : 'draft',
      published_at: publish ? now : null,
      history: [{ status: publish ? 'published' : 'draft', at: now }],
    });
    return serializeJourney(journey.toObject(), { driver, viewer: 'driver', bookings: [] });
  }

  async #ownJourney(customer, journeyId) {
    if (!isObjectId(journeyId)) throw ApiError.notFound('Journey not found.', 'JOURNEY_NOT_FOUND');
    const journey = await TaxiJourney.findOne({ _id: journeyId, driver_customer_id: customer._id }).lean();
    if (!journey) throw ApiError.notFound('Journey not found.', 'JOURNEY_NOT_FOUND');
    return journey;
  }

  async #driverJourneyView(journey) {
    const [driver, bookings] = await Promise.all([
      TaxiDriver.findById(journey.driver_id).lean(),
      TaxiBooking.find({ journey_id: journey._id }).sort({ created_at: 1 }).populate('passenger_customer_id', 'name').lean(),
    ]);
    const withPassenger = bookings.map((b) => ({ ...b, passenger_customer_id: b.passenger_customer_id?._id || b.passenger_customer_id, __passenger: b.passenger_customer_id }));
    // Passengers' ratings from drivers (shown to the driver deciding).
    const ratings = await TaxiBooking.aggregate([
      { $match: { passenger_customer_id: { $in: withPassenger.map((b) => b.passenger_customer_id) }, 'rating_by_driver.stars': { $gte: 1 } } },
      { $group: { _id: '$passenger_customer_id', avg: { $avg: '$rating_by_driver.stars' } } },
    ]);
    const ratingOf = (id) => {
      const r = ratings.find((x) => String(x._id) === String(id));
      return r ? Number(r.avg.toFixed(1)) : null;
    };
    const view = serializeJourney(journey, { driver, viewer: 'driver', bookings: [] });
    view.bookings = withPassenger.map((b) => serializeBooking(b, { role: 'driver', journey, passenger: b.__passenger ? { ...b.__passenger, rating: ratingOf(b.passenger_customer_id) } : null }));
    return view;
  }

  /** GET /taxi/driver/journeys — the driver's journeys, upcoming first. */
  async myJourneys(customer, query = {}) {
    const filter = { driver_customer_id: customer._id };
    if (query.scope === 'past') filter.$or = [{ status: { $in: ['completed', 'cancelled'] } }, { departure_at: { $lt: new Date(Date.now() - 6 * 3600000) } }];
    else filter.status = { $in: ['draft', 'published', 'in_progress'] };
    const journeys = await TaxiJourney.find(filter).sort({ departure_at: query.scope === 'past' ? -1 : 1 }).limit(100).lean();
    const counts = await TaxiBooking.aggregate([
      { $match: { journey_id: { $in: journeys.map((j) => j._id) }, status: { $in: taxiRules.ACTIVE } } },
      { $group: { _id: { journey: '$journey_id', status: '$status' }, n: { $sum: 1 } } },
    ]);
    const countOf = (id, status) => counts.find((c) => String(c._id.journey) === String(id) && c._id.status === status)?.n || 0;
    return {
      journeys: journeys.map((j) => ({
        ...serializeJourney(j, { viewer: 'driver' }),
        passengers_booked: countOf(j._id, 'confirmed') + countOf(j._id, 'driver_arriving'),
        passengers_paying: countOf(j._id, 'pending_payment'),
      })),
    };
  }

  /** GET /taxi/journeys/:id — the driver sees bookings; others the public view. */
  async getJourney(customer, journeyId) {
    if (!isObjectId(journeyId)) throw ApiError.notFound('Journey not found.', 'JOURNEY_NOT_FOUND');
    const journey = await TaxiJourney.findById(journeyId).lean();
    if (!journey || (journey.status === 'draft' && String(journey.driver_customer_id) !== String(customer?._id))) {
      throw ApiError.notFound('Journey not found.', 'JOURNEY_NOT_FOUND');
    }
    if (customer && String(journey.driver_customer_id) === String(customer._id)) return this.#driverJourneyView(journey);
    const driver = await TaxiDriver.findById(journey.driver_id).lean();
    const mine = customer
      ? await TaxiBooking.findOne({ journey_id: journey._id, passenger_customer_id: customer._id, status: { $in: taxiRules.ACTIVE } }).lean()
      : null;
    return { ...serializeJourney(journey, { driver }), my_booking: mine ? serializeBooking(mine, { role: 'passenger' }) : null };
  }

  /**
   * PATCH /taxi/journeys/:id — before any seat is accepted. A new route or
   * time ends the seat requests waiting (their trip may no longer fit).
   */
  async updateJourney(customer, journeyId, body = {}) {
    assertOpen();
    const journey = await this.#ownJourney(customer, journeyId);
    if (!['draft', 'published'].includes(journey.status) || isHire(journey)) throw ApiError.conflict('This journey can no longer be changed.', 'JOURNEY_LOCKED');
    const holding = await TaxiBooking.countDocuments({ journey_id: journey._id, status: { $in: taxiRules.HOLDING } });
    if (holding) throw ApiError.conflict('Passengers already booked this ride: cancel it instead of changing it.', 'JOURNEY_HAS_PASSENGERS');
    const driver = await approvedDriver(customer);
    const fields = await this.#journeyFields(body, driver, { partial: true, current: journey });
    if (fields.seats_total !== undefined) fields.seats_available = fields.seats_total;
    const updated = await TaxiJourney.findOneAndUpdate({ _id: journey._id, status: journey.status }, { $set: fields }, { returnDocument: 'after' }).lean();
    if (!updated) throw ApiError.conflict('This journey just changed. Refresh and try again.', 'JOURNEY_CHANGED');
    return this.#driverJourneyView(updated);
  }

  async publishJourney(customer, journeyId) {
    assertOpen();
    await approvedDriver(customer);
    const journey = await this.#ownJourney(customer, journeyId);
    if (journey.status !== 'draft') throw ApiError.conflict('Only a draft can be published.', 'INVALID_TRANSITION');
    if (new Date(journey.departure_at).getTime() < Date.now() - 5 * 60000) throw ApiError.conflict('The departure time has passed: change it first.', 'DEPARTURE_PASSED');
    const updated = await TaxiJourney.findOneAndUpdate(
      { _id: journey._id, status: 'draft' },
      { $set: { status: 'published', published_at: new Date() }, $push: { history: { status: 'published', at: new Date() } } },
      { returnDocument: 'after' }
    ).lean();
    if (!updated) throw ApiError.conflict('This journey just changed. Refresh and try again.', 'JOURNEY_CHANGED');
    return this.#driverJourneyView(updated);
  }

  /** POST /taxi/journeys/:id/cancel — every passenger is told; seats come back. */
  async cancelJourney(customer, journeyId, body = {}) {
    assertOpen();
    const journey = await this.#ownJourney(customer, journeyId);
    if (!['draft', 'published'].includes(journey.status)) throw ApiError.conflict('This journey can no longer be cancelled.', 'INVALID_TRANSITION');
    const reason = text(body.reason, { field: 'reason', max: 300 });
    const updated = await TaxiJourney.findOneAndUpdate(
      { _id: journey._id, status: journey.status },
      { $set: { status: 'cancelled', cancelled_at: new Date(), cancel_reason: reason }, $push: { history: { status: 'cancelled', at: new Date(), note: reason } } },
      { returnDocument: 'after' }
    ).lean();
    if (!updated) throw ApiError.conflict('This journey just changed. Refresh and try again.', 'JOURNEY_CHANGED');
    const bookings = await TaxiBooking.find({ journey_id: journey._id, status: { $in: taxiRules.ACTIVE } }).lean();
    for (const b of bookings) {
      const to = b.status === 'requested' ? 'expired' : 'cancelled';
      const who = 'system';
      const moved = await moveBooking(b, to, who, { note: 'The driver cancelled the journey', set: { cancel_reason: reason || 'The driver cancelled the journey.', cancelled_by: 'driver' } }).catch(() => null);
      if (moved) {
        await releaseSeats(b);
        await taxiMoney.refundAll(moved, { by: 'driver', reason: 'The driver cancelled the journey' });
      }
    }
    runInBackground('taxiService: notify', notify(bookings.map((b) => b.passenger_customer_id), {
      title: 'Your ride was cancelled',
      body: `The driver cancelled journey ${journey.reference}${reason ? `: ${reason}` : ''}. Search again for another ride.`,
      link: '/taxi/bookings',
    }));
    return this.#driverJourneyView(updated);
  }

  /* --------------------------------- rides -------------------------------- */

  /**
   * GET /taxi/rides?q= — every upcoming ride with a free seat, soonest first,
   * for the taxi home screen. `q` keeps rides whose start or destination
   * mentions it ("Musanze").
   */
  async rides(customer, query = {}) {
    assertOpen();
    await expireUnpaid();
    const filter = {
      status: 'published',
      // Hires are one customer's trip, never listed for others.
      service: { $nin: HIRE_SERVICES },
      seats_available: { $gte: 1 },
      departure_at: { $gte: new Date(Date.now() - 15 * 60000) },
    };
    if (customer) filter.driver_customer_id = { $ne: customer._id };
    const q = typeof query.q === 'string' ? query.q.trim().slice(0, 60) : '';
    if (q) {
      const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ 'destination.address': re }, { 'origin.address': re }];
    }
    const journeys = await TaxiJourney.find(filter).sort({ departure_at: 1 }).limit(100).lean();
    const drivers = new Map((await TaxiDriver.find({ _id: { $in: journeys.map((j) => j.driver_id) }, status: 'approved' }).lean()).map((d) => [String(d._id), d]));
    return {
      rides: journeys.filter((j) => drivers.has(String(j.driver_id))).map((j) => serializeJourney(j, { driver: drivers.get(String(j.driver_id)) })),
    };
  }

  /** The ride, checked open for booking by this passenger. */
  async #bookableJourney(customer, journeyId) {
    if (!isObjectId(journeyId)) throw ApiError.notFound('Ride not found.', 'JOURNEY_NOT_FOUND');
    const journey = await TaxiJourney.findById(journeyId).lean();
    if (!journey || journey.status !== 'published') throw ApiError.conflict('This ride is not taking passengers.', 'JOURNEY_NOT_AVAILABLE');
    if (customer && String(journey.driver_customer_id) === String(customer._id)) throw ApiError.conflict("You can't book a seat on your own ride.", 'OWN_JOURNEY');
    return journey;
  }

  /** The price of seats on a ride, for the whole way or from a pickup to a drop-off on its route. */
  #price(journey, body) {
    const seats = wholeNumber(body.seats, { field: 'seats', min: 1, max: T().seatsMax, fallback: 1 });
    const trip = tripOnRoute(journey, body);
    const perSeat = fareFor(journey, trip.meters);
    if (perSeat === null) throw new ApiError(503, 'ROUTE_UNAVAILABLE', "We couldn't measure this ride's road distance, so it can't be priced right now. Please try again later.");
    return { seats, trip, perSeat, total: perSeat * seats };
  }

  /** POST /taxi/journeys/:id/quote { seats, pickup?, dropoff? } — what booking would cost (nothing is held). */
  async quote(customer, journeyId, body = {}) {
    assertOpen();
    const journey = await this.#bookableJourney(customer, journeyId);
    const { seats, trip, perSeat, total } = this.#price(journey, body);
    return {
      journey_id: String(journey._id),
      seats,
      seats_available: journey.seats_available,
      pickup: stopView(trip.pickup),
      dropoff: stopView(trip.dropoff),
      distance_m: trip.meters,
      driver_at_pickup: trip.eta_pickup,
      price_per_seat_rwf: perSeat,
      total_rwf: total,
    };
  }

  /**
   * POST /taxi/journeys/:id/bookings { seats, pickup?, dropoff?, phone } — the
   * passenger books: the seats are held, the server prices the trip and the
   * mobile money prompt goes out (like paying for an order). Paid, the seat is
   * booked; not paid within UNPAID_MINUTES, the seats come back.
   */
  async book(customer, journeyId, body = {}) {
    assertOpen();
    const journey = await this.#bookableJourney(customer, journeyId);
    const { seats, trip, perSeat, total } = this.#price(journey, body);
    const phone = normalizePhone(body.phone || '');
    if (!phone) throw ApiError.badRequest('Enter the mobile money number to pay with.', { phone: 'a Rwandan mobile number' });
    await expireUnpaid({ journey_id: journey._id, passenger_customer_id: customer._id });
    const active = await TaxiBooking.findOne({ journey_id: journey._id, passenger_customer_id: customer._id, status: { $in: taxiRules.ACTIVE } }).lean();
    if (active) throw new ApiError(409, 'BOOKING_EXISTS', 'You already have a seat on this ride.', { booking_id: String(active._id) });
    if (!(await holdSeats(journey._id, seats))) {
      const now = await TaxiJourney.findById(journey._id).select('seats_available status').lean();
      throw ApiError.conflict(now?.status !== 'published' ? 'This ride is not taking passengers any more.' : now.seats_available ? `Only ${now.seats_available} seat${now.seats_available === 1 ? '' : 's'} left on this ride.` : 'This ride is full.', 'NOT_ENOUGH_SEATS');
    }
    let booking;
    try {
      booking = (await TaxiBooking.create({
        reference: await reference('taxi_booking', 'TB'),
        journey_id: journey._id,
        driver_id: journey.driver_id,
        driver_customer_id: journey.driver_customer_id,
        passenger_customer_id: customer._id,
        seats,
        seats_held: true,
        pickup: trip.pickup,
        dropoff: trip.dropoff,
        distance_m: trip.meters,
        contribution_per_seat_rwf: perSeat,
        contribution_rwf: total,
        eta_pickup: trip.eta_pickup,
        pickup_code: String(crypto.randomInt(1000, 10000)),
        payment_method: 'mobile_money',
        payment_phone: phone,
        status: 'pending_payment',
        history: [{ status: 'pending_payment', at: new Date(), by: 'passenger' }],
      })).toObject();
    } catch (error) {
      await TaxiJourney.updateOne({ _id: journey._id }, { $inc: { seats_available: seats } });
      throw error;
    }
    let paymentError = null;
    try {
      await taxiMoney.pay(booking, { phone });
    } catch (error) {
      paymentError = error;
    }
    const view = await this.getBooking(customer, booking._id);
    return paymentError ? { ...view, payment_error: paymentError.message } : view;
  }

  /* ------------------------- TAXI and MOVE IN/OUT hires ------------------------- */

  /**
   * PUT /taxi/driver/availability { available, latitude, longitude } — an
   * approved driver takes hires now (their position comes with it, and again
   * every minute while their Drive page is open).
   */
  async setAvailability(customer, body = {}) {
    assertOpen();
    const driver = await approvedDriver(customer);
    const on = body.available === true || body.available === 'true';
    const set = { 'availability.on': on, 'availability.at': new Date() };
    if (body.latitude !== undefined || body.lat !== undefined) {
      const { lat, lng } = parseCoords({ lat: body.latitude ?? body.lat, lng: body.longitude ?? body.lng }, { field: 'location', inRwanda: true });
      Object.assign(set, { 'availability.lat': lat, 'availability.lng': lng });
    } else if (on && driver.availability?.lat == null) {
      throw ApiError.badRequest('Share your location so customers near you can find you.', { location: 'required' });
    }
    const updated = await TaxiDriver.findOneAndUpdate({ _id: driver._id }, { $set: set }, { returnDocument: 'after' }).lean();
    return { driver: serializeDriver(updated, { full: true }), can_publish: true };
  }

  /** The service, vehicle type and the two places of a hire request. */
  async #hireTrip(body = {}) {
    const service = String(body.service || '');
    if (!HIRE_SERVICES.includes(service)) throw ApiError.badRequest('Choose Taxi or Move in/out.', { service: `expected one of: ${HIRE_SERVICES.join(', ')}` });
    const kind = service === 'taxi' ? 'car' : String(body.kind || body.vehicle_kind || '');
    if (!HIRE_KINDS[service].includes(kind)) {
      throw ApiError.badRequest('Choose the vehicle: rifani, pickup or truck.', { kind: `expected one of: ${HIRE_KINDS[service].join(', ')}` });
    }
    const pickup = parsePlace(body.pickup, 'pickup');
    const dropoff = parsePlace(body.dropoff, 'dropoff');
    if (distanceM(pickup, dropoff) < 300) throw ApiError.badRequest('The pickup and the drop-off are too close together.', { dropoff: 'at least 300 m from the pickup' });
    const route = await roadRoute(pickup, dropoff);
    return { service, kind, pickup, dropoff, route, total: hirePrice(kind, route.distance_m) };
  }

  /** Approved drivers of `kind` who are available now and not on a trip, nearest first. */
  async #availableDrivers(customer, kind, pickup) {
    const since = new Date(Date.now() - H().availableForMinutes * 60000);
    const drivers = await TaxiDriver.find({
      status: 'approved',
      'vehicle.kind': kind === 'car' ? { $in: ['car', null] } : kind,
      'availability.on': true,
      'availability.at': { $gte: since },
      'availability.lat': { $ne: null },
      ...(customer ? { customer_id: { $ne: customer._id } } : {}),
    }).limit(200).lean();
    const busy = new Set((await TaxiJourney.distinct('driver_id', {
      driver_id: { $in: drivers.map((d) => d._id) },
      $or: [{ status: 'in_progress' }, { service: { $in: HIRE_SERVICES }, status: 'published' }],
    })).map(String));
    const speed = T().matching.detourSpeedKmh * 1000 / 3600;
    return drivers
      .filter((d) => !busy.has(String(d._id)))
      .map((d) => {
        const meters = Math.round(distanceM({ lat: d.availability.lat, lng: d.availability.lng }, pickup) * config.delivery.roadFactor);
        return { driver: d, meters, minutes: Math.max(1, Math.round(meters / speed / 60)) };
      })
      .filter((v) => v.meters <= H().searchRadiusKm * 1000)
      .sort((a, b) => a.meters - b.meters)
      .slice(0, 20);
  }

  /**
   * POST /taxi/hire/vehicles { service, kind?, pickup, dropoff } — "Find": the
   * price of the trip (road km x the vehicle's price per km) and the vehicles
   * of that type available near the pickup, nearest first.
   */
  async hireVehicles(customer, body = {}) {
    assertOpen();
    if (customer) await expireUnpaid({ passenger_customer_id: customer._id });
    const trip = await this.#hireTrip(body);
    const vehicles = await this.#availableDrivers(customer, trip.kind, trip.pickup);
    return {
      service: trip.service,
      kind: trip.kind,
      kind_label: KIND_LABELS[trip.kind],
      rate_per_km_rwf: H().ratePerKmRwf[trip.kind],
      pickup: placeView(trip.pickup),
      dropoff: placeView(trip.dropoff),
      route: trip.route.coordinates,
      distance_m: trip.route.distance_m,
      duration_s: trip.route.duration_s,
      total_rwf: trip.total,
      vehicles: vehicles.map((v) => ({ driver: serializeDriver(v.driver), distance_to_pickup_m: v.meters, minutes_away: v.minutes, total_rwf: trip.total })),
    };
  }

  /**
   * POST /taxi/hire { service, kind?, driver_id, pickup, dropoff, phone } —
   * the customer takes that vehicle: the driver is claimed (no one else can
   * hire them), the trip is priced and the mobile money prompt goes out. It is
   * then a booking like any ride: My rides, tracking, pickup code, SOS, chat.
   */
  async hire(customer, body = {}) {
    assertOpen();
    const trip = await this.#hireTrip(body);
    const phone = normalizePhone(body.phone || '');
    if (!phone) throw ApiError.badRequest('Enter the mobile money number to pay with.', { phone: 'a Rwandan mobile number' });
    if (!isObjectId(body.driver_id)) throw ApiError.badRequest('Choose a vehicle.', { driver_id: 'required' });
    const choice = (await this.#availableDrivers(customer, trip.kind, trip.pickup)).find((v) => String(v.driver._id) === String(body.driver_id));
    if (!choice) throw ApiError.conflict('This vehicle is no longer available. Choose another one.', 'VEHICLE_NOT_AVAILABLE');
    // Claimed atomically: two customers can't hire the same driver.
    const driver = await TaxiDriver.findOneAndUpdate(
      { _id: choice.driver._id, 'availability.on': true },
      { $set: { 'availability.on': false } },
      { returnDocument: 'after' }
    ).lean();
    if (!driver) throw ApiError.conflict('This vehicle was just taken. Choose another one.', 'VEHICLE_NOT_AVAILABLE');
    const now = new Date();
    let journey;
    let booking;
    try {
      journey = (await TaxiJourney.create({
        reference: await reference('taxi_journey', 'TJ'),
        service: trip.service,
        vehicle_kind: trip.kind,
        driver_id: driver._id,
        driver_customer_id: driver.customer_id,
        origin: trip.pickup,
        destination: trip.dropoff,
        route_line: { type: 'LineString', coordinates: trip.route.coordinates },
        route_distance_m: trip.route.distance_m,
        route_duration_s: trip.route.duration_s,
        route_source: trip.route.source,
        departure_at: new Date(now.getTime() + choice.minutes * 60000),
        mode: 'immediate',
        seats_total: 1,
        seats_available: 0,
        vehicle: { make: driver.vehicle.make, model: driver.vehicle.model, colour: driver.vehicle.colour, plate_number: driver.vehicle.plate_number },
        status: 'published',
        published_at: now,
        history: [{ status: 'published', at: now, note: trip.service === 'move' ? 'Moving job' : 'Taxi hire' }],
      })).toObject();
      booking = (await TaxiBooking.create({
        reference: await reference('taxi_booking', 'TB'),
        journey_id: journey._id,
        service: trip.service,
        driver_id: driver._id,
        driver_customer_id: driver.customer_id,
        passenger_customer_id: customer._id,
        seats: 1,
        seats_held: true,
        pickup: { lat: trip.pickup.lat, lng: trip.pickup.lng, label: trip.pickup.address },
        dropoff: { lat: trip.dropoff.lat, lng: trip.dropoff.lng, label: trip.dropoff.address },
        distance_m: trip.route.distance_m,
        contribution_per_seat_rwf: trip.total,
        contribution_rwf: trip.total,
        eta_pickup: journey.departure_at,
        pickup_code: String(crypto.randomInt(1000, 10000)),
        payment_method: 'mobile_money',
        payment_phone: phone,
        status: 'pending_payment',
        history: [{ status: 'pending_payment', at: now, by: 'passenger' }],
      })).toObject();
    } catch (error) {
      if (journey) await TaxiJourney.deleteOne({ _id: journey._id });
      await TaxiDriver.updateOne({ _id: driver._id }, { $set: { 'availability.on': true } });
      throw error;
    }
    runInBackground('taxiService: notify', notify([driver.customer_id], {
      title: trip.service === 'move' ? 'New moving job' : 'New taxi hire',
      body: `${booking.reference}: ${trip.pickup.address || 'a pickup'} → ${trip.dropoff.address || 'a drop-off'}. The customer is paying now.`,
      link: `/taxi/drive/journeys/${journey._id}`,
    }));
    let paymentError = null;
    try {
      await taxiMoney.pay(booking, { phone });
    } catch (error) {
      paymentError = error;
    }
    const view = await this.getBooking(customer, booking._id);
    return paymentError ? { ...view, payment_error: paymentError.message } : view;
  }

  /* ------------------------------- bookings ------------------------------- */

  async #bookingFor(customer, bookingId) {
    if (!isObjectId(bookingId)) throw ApiError.notFound('Booking not found.', 'BOOKING_NOT_FOUND');
    const booking = await TaxiBooking.findById(bookingId).lean();
    if (!booking) throw ApiError.notFound('Booking not found.', 'BOOKING_NOT_FOUND');
    const id = String(customer._id);
    const role = String(booking.passenger_customer_id) === id ? 'passenger' : String(booking.driver_customer_id) === id ? 'driver' : null;
    if (!role) throw ApiError.notFound('Booking not found.', 'BOOKING_NOT_FOUND');
    return { booking, role };
  }

  /** GET /taxi/bookings/:id — for the passenger or the driver. */
  async getBooking(customer, bookingId) {
    const { booking, role } = await this.#bookingFor(customer, bookingId);
    const [journey, passenger] = await Promise.all([
      TaxiJourney.findById(booking.journey_id).lean(),
      Customer.findById(booking.passenger_customer_id).select('name').lean(),
    ]);
    const driver = journey ? await TaxiDriver.findById(journey.driver_id).lean() : null;
    return { ...serializeBooking(booking, { role, journey, driver, passenger }), role };
  }

  /** GET /taxi/bookings — the passenger's bookings (scope=active|past). */
  async myBookings(customer, query = {}) {
    await expireUnpaid({ passenger_customer_id: customer._id });
    // Every ride is kept: current ones (on the way included), past ones, or all.
    const past = ['declined', 'cancelled', 'expired', 'completed', 'no_show', 'disputed'];
    const filter = { passenger_customer_id: customer._id };
    if (query.scope === 'past') filter.status = { $in: past };
    else if (query.scope !== 'all') filter.status = { $nin: past };
    // ?service=ride|taxi|move (older bookings have none: rides).
    if (query.service === 'ride') filter.service = { $nin: HIRE_SERVICES };
    else if (HIRE_SERVICES.includes(query.service)) filter.service = query.service;
    const bookings = await TaxiBooking.find(filter).sort({ created_at: -1 }).limit(200).lean();
    const journeys = new Map((await TaxiJourney.find({ _id: { $in: bookings.map((b) => b.journey_id) } }).lean()).map((j) => [String(j._id), j]));
    const drivers = new Map((await TaxiDriver.find({ _id: { $in: [...journeys.values()].map((j) => j.driver_id) } }).lean()).map((d) => [String(d._id), d]));
    return {
      bookings: bookings.map((b) => {
        const journey = journeys.get(String(b.journey_id));
        return serializeBooking(b, { role: 'passenger', journey, driver: journey ? drivers.get(String(journey.driver_id)) : null });
      }),
    };
  }

  /** POST /taxi/bookings/:id/pay { phone? } — send the mobile money prompt again. */
  async payBooking(customer, bookingId, body = {}) {
    assertOpen();
    const { booking, role } = await this.#bookingFor(customer, bookingId);
    if (role !== 'passenger' || booking.status !== 'pending_payment') {
      throw ApiError.conflict(booking.status === 'confirmed' ? 'This seat is already paid.' : 'This seat can no longer be paid for.', 'INVALID_TRANSITION');
    }
    await taxiMoney.pay(booking, body);
    return this.getBooking(customer, booking._id);
  }

  /** POST /taxi/bookings/:id/payment/check — ask mobile money how the payment is going. */
  async checkPayment(customer, bookingId) {
    const { booking } = await this.#bookingFor(customer, bookingId);
    await taxiMoney.checkPayment(booking);
    return this.getBooking(customer, booking._id);
  }

  /** POST /taxi/bookings/:id/cancel — either side; seats come back to the journey. */
  async cancelBooking(customer, bookingId, body = {}) {
    assertOpen();
    const { booking, role } = await this.#bookingFor(customer, bookingId);
    const reason = text(body.reason, { field: 'reason', max: 300 });
    const journey = await TaxiJourney.findById(booking.journey_id).lean();
    const updated = await moveBooking(booking, 'cancelled', role, { note: reason, set: { cancel_reason: reason, cancelled_by: role } });
    await releaseSeats(booking);
    // Money: a passenger cancelling late pays the fee to the driver; otherwise all of it goes back.
    const fee = role === 'passenger' && journey ? taxiMoney.cancellationFee(booking, journey.departure_at, Date.now(), { hire: isHire(journey) }) : 0;
    if (fee > 0) await taxiMoney.settleWithFee(updated, fee, { by: role, reason: 'Late cancellation' });
    else await taxiMoney.refundAll(updated, { by: role, reason: role === 'driver' ? 'The driver cancelled' : 'Cancelled in time' });
    if (isHire(journey)) await closeHire(journey._id, role === 'driver' ? 'The driver cancelled' : 'The customer cancelled');
    runInBackground('taxiService: notify', notify([role === 'driver' ? booking.passenger_customer_id : booking.driver_customer_id], {
      title: role === 'driver' ? 'The driver cancelled your seat' : 'A passenger cancelled',
      body: `${booking.reference} was cancelled${reason ? `: ${reason}` : ''}.`,
      link: role === 'driver' ? '/taxi/bookings' : `/taxi/drive/journeys/${booking.journey_id}`,
    }));
    return this.getBooking(customer, updated._id);
  }

  /* ------------------------------ the trip ------------------------------- */

  /**
   * POST /taxi/journeys/:id/start — the driver sets off (from an hour before
   * departure). Seats nobody paid for are released; booked passengers are told.
   */
  async startJourney(customer, journeyId) {
    assertOpen();
    const journey = await this.#ownJourney(customer, journeyId);
    if (journey.status !== 'published') throw ApiError.conflict('Only a published journey can start.', 'INVALID_TRANSITION');
    if (isHire(journey) && !(await TaxiBooking.exists({ journey_id: journey._id, status: 'confirmed' }))) {
      throw ApiError.conflict('Wait for the customer to pay before you set off.', 'NOT_PAID_YET');
    }
    if (new Date(journey.departure_at).getTime() - Date.now() > 60 * 60000) {
      throw ApiError.conflict('You can start the journey from an hour before departure.', 'TOO_EARLY');
    }
    const started = await TaxiJourney.findOneAndUpdate(
      { _id: journey._id, status: 'published' },
      { $set: { status: 'in_progress', started_at: new Date() }, $push: { history: { status: 'in_progress', at: new Date() } } },
      { returnDocument: 'after' }
    ).lean();
    if (!started) throw ApiError.conflict('This journey just changed. Refresh and try again.', 'JOURNEY_CHANGED');
    const open = await TaxiBooking.find({ journey_id: journey._id, status: { $in: ['pending_payment', 'requested', 'accepted'] } }).lean();
    for (const b of open) {
      const moved = await moveBooking(b, b.status === 'requested' ? 'expired' : 'cancelled', 'system', { note: 'The trip started', set: b.status === 'requested' ? {} : { cancel_reason: 'Not paid before the trip started.', cancelled_by: 'system' } }).catch(() => null);
      if (moved) {
        await releaseSeats(b);
        await taxiMoney.refundAll(moved, { by: 'system', reason: 'The trip started before the payment arrived' });
      }
    }
    runInBackground('taxiService: notify', notify(open.map((b) => b.passenger_customer_id), { title: 'The ride left without you', body: `Ride ${journey.reference} started before your seat was paid.`, link: '/taxi/bookings' }));
    const riding = await TaxiBooking.find({ journey_id: journey._id, status: 'confirmed' }).select('passenger_customer_id').lean();
    runInBackground('taxiService: notify', notify(riding.map((b) => b.passenger_customer_id), { title: 'Your driver is on the way', body: `${journey.reference} has started. Have your pickup code ready.`, link: '/taxi/bookings' }));
    return this.#driverJourneyView(started);
  }

  /** POST /taxi/journeys/:id/location — the driver's position during the trip. */
  async updateLocation(customer, journeyId, body = {}) {
    const journey = await this.#ownJourney(customer, journeyId);
    if (journey.status !== 'in_progress') throw ApiError.conflict('The journey has not started.', 'INVALID_TRANSITION');
    const { lat, lng } = parseCoords(body, { field: 'location' });
    await TaxiJourney.updateOne({ _id: journey._id }, { $set: { driver_location: { lat, lng, at: new Date() } } });
    return { ok: true };
  }

  /**
   * POST /taxi/journeys/:id/complete — the trip is over. Everyone on board is
   * dropped off (and paid out); passengers still waiting must first be marked
   * picked up or no-show.
   */
  async completeJourney(customer, journeyId) {
    assertOpen();
    const journey = await this.#ownJourney(customer, journeyId);
    if (journey.status !== 'in_progress') throw ApiError.conflict('Start the journey first.', 'INVALID_TRANSITION');
    const waiting = await TaxiBooking.find({ journey_id: journey._id, status: { $in: ['confirmed', 'driver_arriving'] } }).select('reference').lean();
    if (waiting.length) {
      throw new ApiError(409, 'PASSENGERS_WAITING', 'Mark each passenger as picked up or no-show first.', { bookings: waiting.map((b) => b.reference) });
    }
    const onBoard = await TaxiBooking.find({ journey_id: journey._id, status: 'picked_up' }).lean();
    for (const b of onBoard) await this.#dropOff(b, 'system');
    const done = await TaxiJourney.findOneAndUpdate(
      { _id: journey._id, status: 'in_progress' },
      { $set: { status: 'completed', completed_at: new Date() }, $push: { history: { status: 'completed', at: new Date() } } },
      { returnDocument: 'after' }
    ).lean();
    await TaxiDriver.updateOne({ _id: journey.driver_id }, { $inc: { completed_trips: 1 } });
    // After a hire the driver is free again, where they dropped the customer.
    if (isHire(journey)) {
      await TaxiDriver.updateOne({ _id: journey.driver_id }, { $set: { 'availability.on': true, 'availability.at': new Date(), 'availability.lat': journey.destination.lat, 'availability.lng': journey.destination.lng } });
    }
    return this.#driverJourneyView(done || journey);
  }

  async #driverBooking(customer, bookingId, { journeyStarted = true } = {}) {
    const { booking, role } = await this.#bookingFor(customer, bookingId);
    if (role !== 'driver') throw ApiError.forbidden('Only the driver can do this.');
    const journey = await TaxiJourney.findById(booking.journey_id).lean();
    if (journeyStarted && journey?.status !== 'in_progress') throw ApiError.conflict('Start the journey first.', 'JOURNEY_NOT_STARTED');
    return { booking, journey };
  }

  /** POST /taxi/bookings/:id/arriving — "I'm on my way to you". */
  async markArriving(customer, bookingId) {
    assertOpen();
    const { booking } = await this.#driverBooking(customer, bookingId);
    await moveBooking(booking, 'driver_arriving', 'driver');
    runInBackground('taxiService: notify', notify([booking.passenger_customer_id], { title: 'Your driver is coming', body: `${booking.reference}: be at ${booking.pickup.label || 'your pickup point'} with your pickup code.`, link: `/taxi/bookings/${booking._id}` }));
    return this.getBooking(customer, booking._id);
  }

  /** POST /taxi/bookings/:id/pick-up { code } — the passenger's 4-digit code proves it's them (and the right car). */
  async markPickedUp(customer, bookingId, body = {}) {
    assertOpen();
    const { booking } = await this.#driverBooking(customer, bookingId);
    if (String(body.code || '').trim() !== booking.pickup_code) {
      throw new ApiError(400, 'WRONG_PICKUP_CODE', "That isn't the passenger's pickup code. Ask them to open their ride in KitchenLink.");
    }
    await moveBooking(booking, 'picked_up', 'driver', { set: { picked_up_at: new Date() } });
    return this.getBooking(customer, booking._id);
  }

  async #dropOff(booking, who) {
    const done = await moveBooking(booking, 'completed', who, { set: { completed_at: new Date(), seats_held: false } });
    await taxiMoney.settleRide(done);
    runInBackground('taxiService: notify', notify([booking.passenger_customer_id], { title: 'You have arrived', body: `${booking.reference} is complete. Rate your driver.`, link: `/taxi/bookings/${booking._id}` }));
    return done;
  }

  /** POST /taxi/bookings/:id/drop-off — the passenger got out: the ride is paid out. */
  async markDroppedOff(customer, bookingId) {
    assertOpen();
    const { booking } = await this.#driverBooking(customer, bookingId);
    await this.#dropOff(booking, 'driver');
    return this.getBooking(customer, booking._id);
  }

  /**
   * POST /taxi/bookings/:id/no-show — the passenger did not come (from the
   * time the driver was due at the pickup). The no-show fee goes to the driver
   * (mobile money); the passenger may dispute it.
   */
  async markNoShow(customer, bookingId, body = {}) {
    assertOpen();
    const { booking } = await this.#driverBooking(customer, bookingId);
    if (booking.status === 'confirmed' && booking.eta_pickup && Date.now() < new Date(booking.eta_pickup).getTime() - 5 * 60000) {
      throw ApiError.conflict('Wait until you are at the pickup time before marking a no-show.', 'TOO_EARLY');
    }
    const note = text(body.note, { field: 'note', max: 300 });
    const moved = await moveBooking(booking, 'no_show', 'driver', { note, set: { seats_held: false } });
    const fee = Math.round((booking.contribution_rwf * config.taxi.payments.noShowFeePercent) / 100);
    await taxiMoney.settleWithFee(moved, fee, { by: 'driver', reason: 'No-show' });
    runInBackground('taxiService: notify', notify([booking.passenger_customer_id], { title: 'Marked as no-show', body: `The driver says you were not at the pickup for ${booking.reference}. If that is wrong, open a dispute.`, link: `/taxi/bookings/${booking._id}` }));
    return this.getBooking(customer, booking._id);
  }

  /* ---------------------------- trust & safety ---------------------------- */

  /** POST /taxi/bookings/:id/rate { stars 1-5, comment } — once each way, after the ride. */
  async rate(customer, bookingId, body = {}) {
    const { booking, role } = await this.#bookingFor(customer, bookingId);
    if (booking.status !== 'completed') throw ApiError.conflict('You can rate once the ride is complete.', 'INVALID_TRANSITION');
    const stars = wholeNumber(body.stars, { field: 'stars', min: 1, max: 5 });
    const comment = text(body.comment, { field: 'comment', max: 500 });
    const field = role === 'passenger' ? 'rating_by_passenger' : 'rating_by_driver';
    const saved = await TaxiBooking.findOneAndUpdate(
      { _id: booking._id, [`${field}.stars`]: { $exists: false } },
      { $set: { [field]: { stars, comment, at: new Date() } } },
      { returnDocument: 'after' }
    ).lean();
    if (!saved) throw ApiError.conflict('You already rated this ride.', 'ALREADY_RATED');
    if (role === 'passenger') {
      const [agg] = await TaxiBooking.aggregate([
        { $match: { driver_id: booking.driver_id, 'rating_by_passenger.stars': { $gte: 1 } } },
        { $group: { _id: null, avg: { $avg: '$rating_by_passenger.stars' }, n: { $sum: 1 } } },
      ]);
      await TaxiDriver.updateOne({ _id: booking.driver_id }, { $set: { rating_avg: agg?.avg || 0, rating_count: agg?.n || 0 } });
    }
    return this.getBooking(customer, booking._id);
  }

  /** POST /taxi/bookings/:id/dispute { reason } — within the dispute window; an admin decides. */
  async openDispute(customer, bookingId, body = {}) {
    const { booking, role } = await this.#bookingFor(customer, bookingId);
    const reason = text(body.reason, { field: 'reason', max: 1000, required: true, min: 10 });
    if (!taxiRules.allowedActions(booking, role, { canDispute: canDispute(booking) }).includes('dispute')) {
      throw ApiError.conflict('This ride can no longer be disputed.', 'DISPUTE_NOT_ALLOWED');
    }
    await moveBooking(booking, 'disputed', role, {
      note: reason,
      set: { dispute: { opened_by: role, reason, opened_at: new Date(), previous_status: booking.status } },
    });
    runInBackground('taxiService: notifyAdmin', notificationService.notifyAdmin({ type: 'general', title: 'Taxi dispute opened', body: `${booking.reference}: the ${role} disputes the ride. ${reason.slice(0, 120)}`, link: '/admin-dashboard/taxi/bookings?status=disputed' }));
    runInBackground('taxiService: notify', notify([role === 'passenger' ? booking.driver_customer_id : booking.passenger_customer_id], { title: 'A ride is disputed', body: `${booking.reference}: KitchenLink will look at what happened and contact you.`, link: role === 'passenger' ? `/taxi/drive/journeys/${booking.journey_id}` : `/taxi/bookings/${booking._id}` }));
    return this.getBooking(customer, booking._id);
  }

  /** GET /taxi/bookings/:id/messages — the conversation between passenger and driver. */
  async messages(customer, bookingId) {
    const { booking, role } = await this.#bookingFor(customer, bookingId);
    return {
      role,
      can_message: serializeBooking(booking, { role }).can_message,
      messages: (booking.messages || []).map((m) => ({ from: m.from, mine: m.from === role, body: m.body, at: m.at })),
    };
  }

  /** POST /taxi/bookings/:id/messages { body } — phone numbers are hidden. */
  async sendMessage(customer, bookingId, body = {}) {
    const { booking, role } = await this.#bookingFor(customer, bookingId);
    if (!serializeBooking(booking, { role }).can_message) throw ApiError.conflict('Messages are closed for this ride.', 'CHAT_CLOSED');
    const message = hidePhones(text(body.body, { field: 'body', max: 1000, required: true }));
    if ((booking.messages || []).length >= 300) throw ApiError.conflict('This conversation is full.', 'CHAT_FULL');
    await TaxiBooking.updateOne({ _id: booking._id }, { $push: { messages: { from: role, body: message, at: new Date() } } });
    runInBackground('taxiService: notify', notify([role === 'passenger' ? booking.driver_customer_id : booking.passenger_customer_id], {
      type: 'taxi_request',
      title: role === 'passenger' ? 'Message from your passenger' : 'Message from your driver',
      body: `${booking.reference}: ${message.slice(0, 120)}`,
      link: role === 'passenger' ? `/taxi/drive/journeys/${booking.journey_id}` : `/taxi/bookings/${booking._id}`,
    }));
    return this.messages(customer, bookingId);
  }

  /** POST /taxi/bookings/:id/share — a link the passenger sends someone they trust. */
  async shareRide(customer, bookingId) {
    const { booking, role } = await this.#bookingFor(customer, bookingId);
    if (role !== 'passenger' || !taxiRules.LIVE.includes(booking.status)) throw ApiError.conflict('Only a current ride can be shared.', 'INVALID_TRANSITION');
    let token = booking.share_token;
    if (!token) {
      token = crypto.randomBytes(18).toString('base64url');
      await TaxiBooking.updateOne({ _id: booking._id }, { $set: { share_token: token } });
    }
    return { token, url: `${config.frontendUrl}/taxi/shared/${token}` };
  }

  /** GET /taxi/shared/:token — public: who is driving, which car, where the ride is now. */
  async sharedRide(token) {
    const booking = /^[\w-]{20,40}$/.test(String(token || '')) ? await TaxiBooking.findOne({ share_token: token }).lean() : null;
    const ended = booking && !taxiRules.LIVE.includes(booking.status) && Date.now() - new Date(booking.updated_at).getTime() > 2 * 3600000;
    if (!booking || ended) throw ApiError.notFound('This shared ride has ended.', 'SHARE_NOT_FOUND');
    const journey = await TaxiJourney.findById(booking.journey_id).lean();
    const driver = await TaxiDriver.findById(booking.driver_id).lean();
    const live = taxiRules.LIVE.includes(booking.status) && journey?.status === 'in_progress';
    return {
      status: booking.status,
      status_label: taxiRules.LABELS[booking.status],
      driver: { name: firstName(driver?.full_name), profile_photo_url: driver?.profile_photo_url || null, verified: driver?.status === 'approved' },
      vehicle: journey?.vehicle || null,
      pickup: { label: booking.pickup.label || '' },
      dropoff: stopView(booking.dropoff),
      departure_at: journey?.departure_at,
      route: journey?.route_line?.coordinates || [],
      driver_location: live && journey.driver_location?.at ? { latitude: journey.driver_location.lat, longitude: journey.driver_location.lng, at: journey.driver_location.at } : null,
      picked_up_at: booking.picked_up_at,
      completed_at: booking.completed_at,
    };
  }

  /** GET/PUT /taxi/safety — the passenger's emergency contact. */
  async safety(customer) {
    const account = await Customer.findById(customer._id).select('taxi_emergency_contact').lean();
    return { emergency_contact: account?.taxi_emergency_contact?.phone ? account.taxi_emergency_contact : null, emergency_numbers: { police: '112', ambulance: '912' } };
  }

  async updateSafety(customer, body = {}) {
    const contact = body.emergency_contact;
    if (contact === null) {
      await Customer.updateOne({ _id: customer._id }, { $set: { taxi_emergency_contact: { name: '', phone: '' } } });
      return this.safety(customer);
    }
    const name = text(contact?.name, { field: 'emergency_contact.name', max: 60, required: true });
    const phone = normalizePhone(contact?.phone || '');
    if (!phone) throw ApiError.badRequest('Enter a valid phone number for your emergency contact.', { 'emergency_contact.phone': 'a Rwandan mobile number' });
    await Customer.updateOne({ _id: customer._id }, { $set: { taxi_emergency_contact: { name, phone } } });
    return this.safety(customer);
  }

  /**
   * POST /taxi/bookings/:id/sos — something is wrong during the ride: an
   * urgent report for KitchenLink, and an SMS with the ride's link to the
   * passenger's emergency contact. The app also offers to call 112.
   */
  async sos(customer, bookingId, body = {}) {
    const { booking, role } = await this.#bookingFor(customer, bookingId);
    const share = role === 'passenger' && taxiRules.LIVE.includes(booking.status) ? await this.shareRide(customer, bookingId) : null;
    const report = await this.report(customer, { booking_id: bookingId, category: 'other', details: text(body.details, { field: 'details', max: 1000 }) || 'SOS pressed during the ride.', urgent: true });
    let contacted = false;
    if (role === 'passenger') {
      const { emergency_contact: contact } = await this.safety(customer);
      if (contact?.phone && share) {
        const sent = await sendSms(contact.phone, `KitchenLink: ${firstName(customer.name)} pressed SOS during a ride. Follow it here: ${share.url}`).catch(() => ({ status: 'failed' }));
        contacted = sent?.status === 'sent';
      }
    }
    return { report_id: report.id, share_url: share?.url || null, emergency_contact_told: contacted, emergency_numbers: { police: '112', ambulance: '912' } };
  }

  /** POST /taxi/reports — about the other side of a booking. */
  async report(customer, body = {}) {
    const { TaxiReport } = require('../../models');
    const { booking, role } = await this.#bookingFor(customer, body.booking_id);
    const categories = ['unsafe_driving', 'harassment', 'wrong_vehicle', 'no_show', 'overcharging', 'payment', 'other'];
    if (!categories.includes(body.category)) throw ApiError.badRequest('Choose what happened.', { category: categories.join(', ') });
    const details = text(body.details, { field: 'details', max: 2000, required: true, min: 5 });
    const urgent = body.urgent === true;
    const report = await TaxiReport.create({
      reference: await reference('taxi_report', 'TR'),
      reporter_customer_id: customer._id,
      reporter_role: role,
      about_customer_id: role === 'passenger' ? booking.driver_customer_id : booking.passenger_customer_id,
      about_driver_id: role === 'passenger' ? booking.driver_id : null,
      booking_id: booking._id,
      journey_id: booking.journey_id,
      category: body.category,
      details,
      urgent,
    });
    runInBackground('taxiService: notifyAdmin', notificationService.notifyAdmin({
      type: 'complaint_opened',
      title: urgent ? 'URGENT taxi safety report' : 'Taxi report',
      body: `${report.reference} (${booking.reference}): ${details.slice(0, 140)}`,
      link: '/admin-dashboard/taxi/reports',
    }));
    return { id: String(report._id), reference: report.reference, status: report.status };
  }

  /* ---------------------------- driver earnings --------------------------- */

  async earnings(customer) {
    const driver = await approvedDriver(customer);
    return taxiMoney.earnings(driver);
  }

  async requestPayout(customer, body = {}) {
    assertOpen();
    const driver = await approvedDriver(customer);
    return taxiMoney.requestPayout(driver, body);
  }

  /* --------------------------------- admin -------------------------------- */

  /** GET /admin/taxi/overview — counts for the taxi admin home. */
  async adminOverview() {
    const { TaxiReport } = require('../../models');
    const [drivers, journeys, bookings, reports, books] = await Promise.all([
      TaxiDriver.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
      TaxiJourney.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
      TaxiBooking.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
      TaxiReport.aggregate([{ $match: { status: { $ne: 'resolved' } } }, { $group: { _id: '$urgent', n: { $sum: 1 } } }]),
      taxiMoney.ledgerTerms(),
    ]);
    const obj = (rows) => Object.fromEntries(rows.map((r) => [r._id, r.n]));
    return {
      open: config.services.taxiEnabled,
      drivers: obj(drivers),
      journeys: obj(journeys),
      bookings: obj(bookings),
      open_reports: reports.reduce((n, r) => n + r.n, 0),
      urgent_reports: reports.find((r) => r._id === true)?.n || 0,
      money: { held_rwf: books.held, drivers_owed_rwf: books.payable, collected_rwf: books.collected, platform_fees_rwf: books.fees, paid_out_rwf: books.paidOut },
      policy: taxiMoney.policy(),
    };
  }

  /** GET /admin/taxi/journeys?status — journey monitoring. */
  async adminJourneys(query = {}) {
    const filter = {};
    if (query.status) filter.status = query.status;
    const journeys = await TaxiJourney.find(filter).sort({ departure_at: -1 }).limit(200).lean();
    const drivers = new Map((await TaxiDriver.find({ _id: { $in: journeys.map((j) => j.driver_id) } }).select('full_name phone').lean()).map((d) => [String(d._id), d]));
    return {
      items: journeys.map((j) => ({
        ...serializeJourney(j, { viewer: 'driver' }),
        route: undefined,
        driver: { name: drivers.get(String(j.driver_id))?.full_name || '', phone: drivers.get(String(j.driver_id))?.phone || '' },
        driver_location: j.driver_location?.at ? j.driver_location : null,
      })),
    };
  }

  /** GET /admin/taxi/bookings?status — booking monitoring (disputes, cancellations…). */
  async adminBookings(query = {}) {
    const filter = {};
    if (query.status) filter.status = query.status;
    const bookings = await TaxiBooking.find(filter).sort({ updated_at: -1 }).limit(200).lean();
    const people = new Map((await Customer.find({ _id: { $in: bookings.flatMap((b) => [b.passenger_customer_id, b.driver_customer_id]) } }).select('name phone_number').lean()).map((c) => [String(c._id), c]));
    return {
      items: bookings.map((b) => ({
        ...serializeBooking(b, { role: 'driver' }),
        allowed_actions: undefined,
        passenger: { name: people.get(String(b.passenger_customer_id))?.name || '', phone: people.get(String(b.passenger_customer_id))?.phone_number || '' },
        driver: { name: people.get(String(b.driver_customer_id))?.name || '', phone: people.get(String(b.driver_customer_id))?.phone_number || '' },
        messages: (b.messages || []).map((m) => ({ from: m.from, body: m.body, at: m.at })),
        rating_by_passenger: b.rating_by_passenger?.stars ? b.rating_by_passenger : null,
        rating_by_driver: b.rating_by_driver?.stars ? b.rating_by_driver : null,
      })),
    };
  }

  /**
   * POST /admin/taxi/bookings/:id/resolve { outcome, refund_rwf, note } — an
   * admin closes a dispute: the booking ends as `outcome`, and `refund_rwf`
   * (if any) goes back to the passenger (from the driver's share).
   */
  async resolveDispute(admin, bookingId, body = {}) {
    if (!isObjectId(bookingId)) throw ApiError.notFound('Booking not found.', 'BOOKING_NOT_FOUND');
    const booking = await TaxiBooking.findById(bookingId).lean();
    if (!booking || booking.status !== 'disputed') throw ApiError.conflict('This booking is not in dispute.', 'INVALID_TRANSITION');
    const outcome = body.outcome;
    if (!['completed', 'no_show', 'cancelled'].includes(outcome)) throw ApiError.badRequest('outcome must be completed, no_show or cancelled.', { outcome: 'completed, no_show or cancelled' });
    const note = text(body.note, { field: 'note', max: 1000, required: true });
    const refund = wholeNumber(body.refund_rwf, { field: 'refund_rwf', min: 0, max: 10000000, fallback: 0 });
    // Checked before anything changes: only money paid through KitchenLink and not yet refunded.
    const refundable = Math.max(0, (booking.paid_rwf || 0) - (booking.refunded_rwf || 0));
    if (refund > refundable) throw ApiError.badRequest(`At most ${refundable} RWF can be refunded (paid through KitchenLink, not yet refunded).`, { refund_rwf: `at most ${refundable}` });
    const resolved = await moveBooking(booking, outcome, 'admin', {
      note,
      set: { 'dispute.resolution': note, 'dispute.refund_rwf': refund, 'dispute.resolved_at': new Date(), 'dispute.resolved_by': admin?._id || null },
    });
    if (outcome === 'completed' && !booking.settled_at) await taxiMoney.settleRide(resolved);
    if (refund > 0) await taxiMoney.disputeRefund(await TaxiBooking.findById(bookingId).lean(), refund);
    runInBackground('taxiService: notify', notify([booking.passenger_customer_id, booking.driver_customer_id], {
      title: 'Dispute resolved',
      body: `${booking.reference}: ${note}${refund ? ` ${refund} RWF goes back to the passenger.` : ''}`,
      link: `/taxi/bookings/${booking._id}`,
    }));
    return { booking: serializeBooking(await TaxiBooking.findById(bookingId).lean(), { role: 'driver' }) };
  }

  /** GET /admin/taxi/reports?status */
  async adminReports(query = {}) {
    const { TaxiReport } = require('../../models');
    const filter = {};
    if (query.status) filter.status = query.status;
    const reports = await TaxiReport.find(filter).sort({ urgent: -1, created_at: -1 }).limit(200).lean();
    const people = new Map((await Customer.find({ _id: { $in: reports.flatMap((r) => [r.reporter_customer_id, r.about_customer_id]) } }).select('name phone_number').lean()).map((c) => [String(c._id), c]));
    const bookings = new Map((await TaxiBooking.find({ _id: { $in: reports.map((r) => r.booking_id) } }).select('reference').lean()).map((b) => [String(b._id), b]));
    const person = (id) => ({ name: people.get(String(id))?.name || '', phone: people.get(String(id))?.phone_number || '' });
    return {
      items: reports.map((r) => ({
        id: String(r._id),
        reference: r.reference,
        category: r.category,
        details: r.details,
        urgent: r.urgent,
        status: r.status,
        reporter_role: r.reporter_role,
        reporter: person(r.reporter_customer_id),
        about: person(r.about_customer_id),
        about_driver_id: r.about_driver_id ? String(r.about_driver_id) : null,
        booking_id: r.booking_id ? String(r.booking_id) : null,
        booking_reference: bookings.get(String(r.booking_id))?.reference || '',
        resolution: r.resolution,
        created_at: r.created_at,
        resolved_at: r.resolved_at,
      })),
    };
  }

  /** POST /admin/taxi/reports/:id { status: reviewing|resolved, resolution } */
  async updateReport(admin, reportId, body = {}) {
    const { TaxiReport } = require('../../models');
    if (!['reviewing', 'resolved'].includes(body.status)) throw ApiError.badRequest('status must be reviewing or resolved.', { status: 'reviewing or resolved' });
    const resolution = text(body.resolution, { field: 'resolution', max: 1000, required: body.status === 'resolved' });
    const report = await TaxiReport.findOneAndUpdate(
      { _id: reportId, status: { $ne: 'resolved' } },
      { $set: { status: body.status, resolution, ...(body.status === 'resolved' ? { resolved_at: new Date(), resolved_by: admin?._id || null } : {}) } },
      { returnDocument: 'after' }
    ).lean();
    if (!report) throw ApiError.conflict('This report is already resolved.', 'INVALID_TRANSITION');
    if (body.status === 'resolved') runInBackground('taxiService: notify', notify([report.reporter_customer_id], { title: 'Your report was reviewed', body: `${report.reference}: ${resolution}`, link: '/taxi/bookings' }));
    return { id: String(report._id), status: report.status, resolution: report.resolution };
  }

  /* --------------------------------- admin -------------------------------- */

  async adminDrivers(query = {}) {
    const filter = {};
    if (query.status) {
      if (!['pending', 'approved', 'rejected', 'suspended'].includes(query.status)) throw ApiError.badRequest('status is invalid.', { status: 'pending, approved, rejected or suspended' });
      filter.status = query.status;
    }
    if (query.search) {
      const q = escapeRegex(String(query.search).trim()).slice(0, 60);
      filter.$or = [{ full_name: new RegExp(q, 'i') }, { phone: new RegExp(q, 'i') }, { 'vehicle.plate_number': new RegExp(q, 'i') }];
    }
    const [drivers, counts] = await Promise.all([
      TaxiDriver.find(filter).sort({ updated_at: -1 }).limit(200).lean(),
      TaxiDriver.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
    ]);
    return {
      items: drivers.map((d) => serializeDriver(d, { full: true })),
      counts: Object.fromEntries(['pending', 'approved', 'rejected', 'suspended'].map((s) => [s, counts.find((c) => c._id === s)?.n || 0])),
    };
  }

  async adminDriver(driverId) {
    if (!isObjectId(driverId)) throw ApiError.notFound('Driver not found.', 'DRIVER_NOT_FOUND');
    const driver = await TaxiDriver.findById(driverId).lean();
    if (!driver) throw ApiError.notFound('Driver not found.', 'DRIVER_NOT_FOUND');
    const journeys = await TaxiJourney.countDocuments({ driver_id: driver._id });
    return { driver: { ...serializeDriver(driver, { full: true }), journeys } };
  }

  /** The driver's document `index` (private file), for the admin. */
  async adminDriverDocument(driverId) {
    if (!isObjectId(driverId)) throw ApiError.notFound('Driver not found.', 'DRIVER_NOT_FOUND');
    const driver = await TaxiDriver.findById(driverId).lean();
    if (!driver) throw ApiError.notFound('Driver not found.', 'DRIVER_NOT_FOUND');
    return driver;
  }

  /** POST /admin/taxi/drivers/:id/review { decision: approve|reject|suspend|reinstate, reason } */
  async reviewDriver(admin, driverId, body = {}) {
    const decision = String(body.decision || '');
    const next = { approve: 'approved', reject: 'rejected', suspend: 'suspended', reinstate: 'approved' }[decision];
    if (!next) throw ApiError.badRequest('decision must be approve, reject, suspend or reinstate.', { decision: 'approve, reject, suspend or reinstate' });
    const reason = text(body.reason, { field: 'reason', max: 300 });
    if (['reject', 'suspend'].includes(decision) && !reason) throw ApiError.badRequest('Say why, so the driver knows what to fix.', { reason: 'required' });
    const allowedFrom = { approve: ['pending', 'rejected'], reject: ['pending'], suspend: ['approved'], reinstate: ['suspended'] }[decision];
    const driver = await TaxiDriver.findOneAndUpdate(
      { _id: driverId, status: { $in: allowedFrom } },
      { $set: { status: next, rejection_reason: ['reject', 'suspend'].includes(decision) ? reason : '', reviewed_at: new Date(), reviewed_by: admin?._id || null } },
      { returnDocument: 'after' }
    ).lean();
    if (!driver) throw ApiError.conflict(`This driver can't be ${decision === 'reinstate' ? 'reinstated' : `${decision}d`} now.`, 'INVALID_TRANSITION');
    runInBackground('taxiService: notify', notify([driver.customer_id], {
      title: next === 'approved' ? 'You are a verified driver' : decision === 'suspend' ? 'Your driver account is suspended' : 'Your driver application needs changes',
      body: next === 'approved' ? 'You can now publish journeys and take passengers.' : reason,
      link: '/taxi/drive',
    }));
    return { driver: serializeDriver(driver, { full: true }) };
  }
}

module.exports = new TaxiService();
module.exports.serializeDriver = serializeDriver;
