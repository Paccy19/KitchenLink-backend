const { Router } = require('express');
const asyncHandler = require('../utils/asyncHandler');
const rateLimit = require('../middleware/rateLimit');
const { optionalCustomer } = require('./tableRoutes');
const seatAssignmentService = require('../services/kitchen/seatAssignmentService');

/**
 * Public: finding your seat without scanning its QR code — typing the table
 * and seat numbers, or asking a waiter. Both end in the same seat session the
 * QR code opens (/tables/:token/session), so the menu, ordering and payments
 * that follow are the table routes'.
 */
const router = Router();

// Typing numbers must not become a way to probe seats: per table on each
// network (guests in one restaurant share its Wi-Fi), and a cap per kitchen.
const manualMessage = 'Too many attempts. Please wait a moment, or ask a waiter for assistance.';
const manualTableLimit = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  keyBy: (req) => `${req.params.vendor_id}|${String(req.body?.table_number ?? '').trim().toLowerCase().slice(0, 30)}`,
  code: 'DINING_SESSION_RATE_LIMITED',
  message: manualMessage,
});
const manualKitchenLimit = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  keyBy: (req) => req.params.vendor_id,
  code: 'DINING_SESSION_RATE_LIMITED',
  message: manualMessage,
});
const manualLimit = [manualKitchenLimit, manualTableLimit];
const assistanceLimit = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  keyBy: (req) => req.params.vendor_id,
  code: 'TABLE_REQUEST_RATE_LIMITED',
  message: 'Please wait a moment before asking again.',
});
const readLimit = rateLimit({ windowMs: 60 * 1000, max: 60, code: 'RATE_LIMITED', message: 'Too many requests. Please slow down.' });

router.post(
  '/kitchens/:vendor_id/seat-sessions',
  manualLimit,
  optionalCustomer,
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.status(201).json(await seatAssignmentService.claimManually(
      req.params.vendor_id,
      req.body,
      req.customer || null,
      req.headers['x-dining-session-key']
    ));
  })
);
router.post(
  '/kitchens/:vendor_id/assistance',
  assistanceLimit,
  optionalCustomer,
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.status(201).json(await seatAssignmentService.requestAssistance(
      req.params.vendor_id,
      req.body,
      req.customer || null,
      req.headers['x-assistance-key']
    ));
  })
);
router.get(
  '/assistance/:request_id',
  readLimit,
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json(await seatAssignmentService.assistanceStatus(req.params.request_id, req.headers['x-assistance-key']));
  })
);
router.delete(
  '/assistance/:request_id',
  readLimit,
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json(await seatAssignmentService.cancelAssistance(req.params.request_id, req.headers['x-assistance-key']));
  })
);

module.exports = router;
