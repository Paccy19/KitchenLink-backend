const { Router } = require('express');
const asyncHandler = require('../utils/asyncHandler');
const rateLimit = require('../middleware/rateLimit');
const requireAuth = require('../middleware/requireAuth');
const upload = require('../middleware/upload');
const taxiService = require('../services/taxi/taxiService');

/**
 * TAXI (route-based ride sharing) for customers: driver mode, journeys,
 * search, seat bookings and ride requests. Every route but /status refuses
 * with 403 TAXI_NOT_OPEN until the server sets TAXI_ENABLED=true.
 */
const router = Router();
const json = (fn, status = 200) => asyncHandler(async (req, res) => res.status(status).json(await fn(req)));
const optionalCustomer = (req, res, next) => (req.headers.authorization ? requireAuth(req, res, next) : next());

const searchLimit = rateLimit({ windowMs: 60 * 1000, max: 60, code: 'TAXI_RATE_LIMITED', message: 'Too many searches. Please wait a moment.' });
const routeLimit = rateLimit({ windowMs: 60 * 1000, max: 20, code: 'TAXI_RATE_LIMITED', message: 'Too many route requests. Please wait a moment.' });
const writeLimit = rateLimit({ windowMs: 60 * 1000, max: Number(process.env.TAXI_WRITE_RATE_MAX) || 120, code: 'TAXI_RATE_LIMITED', message: 'Too many changes in a minute. Please wait a moment.' });
const driverFiles = upload.taxiDriver.fields([
  { name: 'licence', maxCount: 1 },
  { name: 'national_id', maxCount: 1 },
  { name: 'vehicle_registration', maxCount: 1 },
  { name: 'insurance', maxCount: 1 },
  { name: 'profile_photo', maxCount: 1 },
]);

router.get('/status', json(() => taxiService.status()));

// Driver mode (same customer account).
router.get('/driver', requireAuth, json((req) => taxiService.getDriver(req.customer)));
router.post('/driver', requireAuth, writeLimit, driverFiles, json((req) => taxiService.applyDriver(req.customer, req.body, req.files || {}), 201));
router.get('/driver/journeys', requireAuth, json((req) => taxiService.myJourneys(req.customer, req.query)));

// Journeys.
router.post('/routes/preview', requireAuth, routeLimit, json((req) => taxiService.previewRoute(req.customer, req.body)));
router.post('/journeys', requireAuth, writeLimit, json((req) => taxiService.createJourney(req.customer, req.body), 201));
router.get('/journeys/:journey_id', optionalCustomer, json((req) => taxiService.getJourney(req.customer || null, req.params.journey_id)));
router.patch('/journeys/:journey_id', requireAuth, writeLimit, json((req) => taxiService.updateJourney(req.customer, req.params.journey_id, req.body)));
router.post('/journeys/:journey_id/publish', requireAuth, writeLimit, json((req) => taxiService.publishJourney(req.customer, req.params.journey_id)));
router.post('/journeys/:journey_id/cancel', requireAuth, writeLimit, json((req) => taxiService.cancelJourney(req.customer, req.params.journey_id, req.body)));
router.get('/journeys/:journey_id/ride-requests', requireAuth, json((req) => taxiService.journeyRideRequests(req.customer, req.params.journey_id)));
router.post('/journeys/:journey_id/offers', requireAuth, writeLimit, json((req) => taxiService.offerSeats(req.customer, req.params.journey_id, req.body), 201));
// The trip.
const locationLimit = rateLimit({ windowMs: 60 * 1000, max: 30, code: 'TAXI_RATE_LIMITED', message: 'Location updates are too frequent.' });
router.post('/journeys/:journey_id/start', requireAuth, writeLimit, json((req) => taxiService.startJourney(req.customer, req.params.journey_id)));
router.post('/journeys/:journey_id/location', requireAuth, locationLimit, json((req) => taxiService.updateLocation(req.customer, req.params.journey_id, req.body)));
router.post('/journeys/:journey_id/complete', requireAuth, writeLimit, json((req) => taxiService.completeJourney(req.customer, req.params.journey_id)));
router.get('/driver/earnings', requireAuth, json((req) => taxiService.earnings(req.customer)));
router.post('/driver/payouts', requireAuth, writeLimit, json((req) => taxiService.requestPayout(req.customer, req.body), 201));

// Passengers: search and seats.
router.get('/search', optionalCustomer, searchLimit, json((req) => taxiService.search(req.customer || null, req.query)));
router.post('/journeys/:journey_id/bookings', requireAuth, writeLimit, json((req) => taxiService.requestSeats(req.customer, req.params.journey_id, req.body), 201));
router.get('/bookings', requireAuth, json((req) => taxiService.myBookings(req.customer, req.query)));
router.get('/bookings/:booking_id', requireAuth, json((req) => taxiService.getBooking(req.customer, req.params.booking_id)));
router.post('/bookings/:booking_id/accept', requireAuth, writeLimit, json((req) => taxiService.acceptBooking(req.customer, req.params.booking_id)));
router.post('/bookings/:booking_id/decline', requireAuth, writeLimit, json((req) => taxiService.declineBooking(req.customer, req.params.booking_id, req.body)));
router.post('/bookings/:booking_id/confirm', requireAuth, writeLimit, json((req) => taxiService.confirmBooking(req.customer, req.params.booking_id, req.body)));
router.post('/bookings/:booking_id/pay', requireAuth, writeLimit, json((req) => taxiService.payBooking(req.customer, req.params.booking_id, req.body)));
router.post('/bookings/:booking_id/payment/check', requireAuth, json((req) => taxiService.checkPayment(req.customer, req.params.booking_id)));
router.post('/bookings/:booking_id/arriving', requireAuth, writeLimit, json((req) => taxiService.markArriving(req.customer, req.params.booking_id)));
router.post('/bookings/:booking_id/pick-up', requireAuth, writeLimit, json((req) => taxiService.markPickedUp(req.customer, req.params.booking_id, req.body)));
router.post('/bookings/:booking_id/drop-off', requireAuth, writeLimit, json((req) => taxiService.markDroppedOff(req.customer, req.params.booking_id)));
router.post('/bookings/:booking_id/no-show', requireAuth, writeLimit, json((req) => taxiService.markNoShow(req.customer, req.params.booking_id, req.body)));
router.post('/bookings/:booking_id/rate', requireAuth, writeLimit, json((req) => taxiService.rate(req.customer, req.params.booking_id, req.body)));
router.post('/bookings/:booking_id/dispute', requireAuth, writeLimit, json((req) => taxiService.openDispute(req.customer, req.params.booking_id, req.body)));
router.get('/bookings/:booking_id/messages', requireAuth, json((req) => taxiService.messages(req.customer, req.params.booking_id)));
router.post('/bookings/:booking_id/messages', requireAuth, writeLimit, json((req) => taxiService.sendMessage(req.customer, req.params.booking_id, req.body), 201));
router.post('/bookings/:booking_id/share', requireAuth, writeLimit, json((req) => taxiService.shareRide(req.customer, req.params.booking_id)));
router.post('/bookings/:booking_id/sos', requireAuth, json((req) => taxiService.sos(req.customer, req.params.booking_id, req.body)));
router.post('/bookings/:booking_id/cancel', requireAuth, writeLimit, json((req) => taxiService.cancelBooking(req.customer, req.params.booking_id, req.body)));
router.post('/bookings/:booking_id/suggest-pickup', requireAuth, writeLimit, json((req) => taxiService.suggestPickup(req.customer, req.params.booking_id, req.body)));
router.post('/bookings/:booking_id/use-suggested-pickup', requireAuth, writeLimit, json((req) => taxiService.useSuggestedPickup(req.customer, req.params.booking_id)));

// Safety: emergency contact, reports, a shared ride (public link).
router.get('/safety', requireAuth, json((req) => taxiService.safety(req.customer)));
router.put('/safety', requireAuth, writeLimit, json((req) => taxiService.updateSafety(req.customer, req.body)));
router.post('/reports', requireAuth, writeLimit, json((req) => taxiService.report(req.customer, req.body), 201));
router.get('/shared/:token', searchLimit, json((req) => taxiService.sharedRide(req.params.token)));

// Ride requests (passenger first: drivers going that way are told).
router.post('/ride-requests', requireAuth, writeLimit, json((req) => taxiService.createRideRequest(req.customer, req.body), 201));
router.get('/ride-requests', requireAuth, json((req) => taxiService.myRideRequests(req.customer)));
router.post('/ride-requests/:request_id/cancel', requireAuth, writeLimit, json((req) => taxiService.cancelRideRequest(req.customer, req.params.request_id)));

module.exports = router;
