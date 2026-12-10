const { Router } = require('express');
const ApiError = require('../utils/ApiError');
const isAgentKey = require('../utils/agentKey');
const asyncHandler = require('../utils/asyncHandler');
const requireAuth = require('../middleware/requireAuth');
const orderController = require('../controllers/orderController');
const orderService = require('../services/orderService');
const deliveryTrackingService = require('../services/deliveryTrackingService');

const router = Router();

router.get('/payment-methods', orderController.paymentMethods);
router.post('/checkout', requireAuth, orderController.checkout);
/**
 * POST /orders/:id/review { rating 1-5, comment } — the customer rates a
 * finished order (food or groceries), once; the seller's rating follows.
 */
router.post('/:order_id/review', requireAuth, require('../utils/asyncHandler')(async (req, res) => {
  const ApiError = require('../utils/ApiError');
  const { Order, Feedback, Vendor } = require('../models');
  const order = /^[a-f0-9]{24}$/i.test(req.params.order_id) ? await Order.findOne({ _id: req.params.order_id, customer_id: req.customer._id }).lean() : null;
  if (!order) throw ApiError.notFound('Order not found.', 'ORDER_NOT_FOUND');
  if (order.status !== 'delivered') throw ApiError.conflict('You can review an order once you have received it.', 'ORDER_NOT_FINISHED');
  const result = await require('../services/kitchen/customerService').leaveFeedback(order, { ...req.body, is_public: req.body?.is_public !== false });
  const [agg] = await Feedback.aggregate([{ $match: { vendor_id: order.vendor_id } }, { $group: { _id: null, avg: { $avg: '$rating' } } }]);
  if (agg) await Vendor.updateOne({ _id: order.vendor_id }, { $set: { rating: Math.round(agg.avg * 10) / 10 } });
  res.status(201).json(result);
}));
// Big events: the price for a kitchen's event offer, then the order itself.
router.post('/event-quote', orderController.eventQuote);
router.post('/event-checkout', requireAuth, orderController.eventCheckout);
router.get('/', requireAuth, orderController.listOrders);
router.get(
  '/refunds',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json(await orderService.listRefunds(req.customer._id));
  })
);
router.get('/:order_id', requireAuth, orderController.getOrder);
router.get('/:order_id/track', requireAuth, orderController.trackOrder);
// Live map: the delivery worker's position, route and ETA (polled every few seconds).
router.get(
  '/:order_id/live',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json(await deliveryTrackingService.customerLive(req.customer._id, req.params.order_id));
  })
);
router.post('/:order_id/cancel', requireAuth, orderController.cancelOrder);
// Groceries: the customer's yes or no to a replacement the shop offered ("ask me first").
router.post('/:order_id/items/:item_id/substitution', requireAuth, require('../utils/asyncHandler')(async (req, res) => {
  res.json(await require('../services/groceryService').answerSubstitution(req.customer, req.params.order_id, req.params.item_id, req.body));
}));
// The kitchen can't make a dish: continue without it (refunded) or cancel.
router.post(
  '/:order_id/issues/:issue_id/respond',
  requireAuth,
  asyncHandler(async (req, res) => res.json(await orderService.respondToIssue(req.customer._id, req.params.order_id, req.params.issue_id, req.body)))
);
// Take a dish off or have fewer: { item_id, quantity } (0 removes it).
router.post(
  '/:order_id/changes',
  requireAuth,
  asyncHandler(async (req, res) => res.json(await orderService.changeItem(req.customer._id, req.params.order_id, req.body)))
);
// The customer's delivery code, sent again to their verified email (never returned here).
router.post(
  '/:order_id/delivery-code/resend',
  requireAuth,
  asyncHandler(async (req, res) => res.json(await orderService.resendDeliveryCode(req.customer._id, req.params.order_id)))
);
router.post('/:order_id/pay', requireAuth, orderController.payOrder);
router.post('/:order_id/payment/check', requireAuth, orderController.checkPayment);
// Big events: pay the second half (due a day before the event).
router.post('/:order_id/pay-balance', requireAuth, orderController.payBalance);
router.post('/:order_id/switch-to-delivery/quote', requireAuth, orderController.quoteSwitchToDelivery);
router.post('/:order_id/switch-to-delivery', requireAuth, orderController.switchToDelivery);
// Where the refund of a cancelled paid order is sent (mobile money number).
router.put(
  '/:order_id/refund-destination',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json(await orderService.changeRefundDestination(req.customer._id, req.params.order_id, req.body));
  })
);

// Agent (vendor/rider)
router.patch(
  '/agent/orders/:order_id/status',
  asyncHandler(async (req, res) => {
    if (!isAgentKey(req.headers['x-agent-key'])) {
      throw ApiError.unauthorized(
        'Valid x-agent-key header is required.',
        'AGENT_UNAUTHORIZED'
      );
    }
    res.json(await orderService.updateStatus(req.params.order_id, req.body));
  })
);

module.exports = router;
