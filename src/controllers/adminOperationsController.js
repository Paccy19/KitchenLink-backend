/**
 * Admin live operations: the map, one delivery's live position, late pickups,
 * delivery fee records, workers near an order, proof-of-delivery photos and
 * the big-event (special delivery) negotiations.
 */
const fs = require('fs');
const asyncHandler = require('../utils/asyncHandler');
const ApiError = require('../utils/ApiError');
const { isPrivateRef, privateFilePath } = require('../utils/uploads');
const { Delivery } = require('../models');
const adminOperationsService = require('../services/adminOperationsService');
const adminActionLogService = require('../services/adminActionLogService');
const specialDeliveryService = require('../services/specialDeliveryService');

/** GET /admin/operations/live-map: deliveries in progress, online workers, open kitchens. */
const liveMap = asyncHandler(async (req, res) => res.json(await adminOperationsService.liveMap()));

/** GET /admin/operations/late-pickups: pickups after the grace period, with charge status. */
const latePickups = asyncHandler(async (req, res) => res.json(await adminOperationsService.latePickups(req.query)));

/** GET /admin/deliveries/:deliveryId/live: the rider's position, route and ETA. */
const deliveryLive = asyncHandler(async (req, res) => res.json(await adminOperationsService.deliveryLive(req.params.deliveryId)));

/** GET /admin/settings/delivery-fees/records: orders charged the standard fee, with distance and detours. */
const deliveryFeeRecords = asyncHandler(async (req, res) => res.json(await adminOperationsService.deliveryFeeRecords(req.query)));

/** GET /admin/orders/:orderId/nearby-drivers: workers near the kitchen, for support to call. */
const nearbyDrivers = asyncHandler(async (req, res) => res.json(await adminOperationsService.nearbyDrivers(req.params.orderId, req.query)));

/**
 * GET /admin/deliveries/:deliveryId/proof-photo. The photo is private (taken
 * at the customer's door): served from private storage, never cached. Older
 * photos with a public link are redirected to it.
 */
const proofPhoto = asyncHandler(async (req, res) => {
  const delivery = await Delivery.findById(req.params.deliveryId).select('proof_photo_url').lean().catch(() => null);
  const url = delivery?.proof_photo_url;
  if (!url) throw ApiError.notFound('This delivery has no proof photo.', 'PROOF_PHOTO_NOT_FOUND');
  if (!isPrivateRef(url)) return res.redirect(url);
  const filePath = privateFilePath(url);
  if (!filePath || !fs.existsSync(filePath)) throw ApiError.notFound('The proof photo file is missing.', 'PROOF_PHOTO_NOT_FOUND');
  res.set('Cache-Control', 'private, no-store');
  return res.sendFile(filePath);
});

/* ------------------ special deliveries (big-event negotiations) ------------------ */

/** GET /admin/special-deliveries */
const listSpecialDeliveries = asyncHandler(async (req, res) => res.json(await specialDeliveryService.adminList(req.query)));

/** GET /admin/special-deliveries/:requestId */
const getSpecialDelivery = asyncHandler(async (req, res) => res.json(await specialDeliveryService.adminGet(req.params.requestId)));

/** POST /admin/special-deliveries/:requestId/resolve-dispute, recorded in the action log. */
const resolveSpecialDeliveryDispute = asyncHandler(async (req, res) => {
  const { previous, current } = await specialDeliveryService.resolveDispute(req.admin, req.params.requestId, req.body || {}, req);
  await adminActionLogService.record(
    req.admin,
    {
      action: 'special_delivery.resolve_dispute',
      target_type: 'special_delivery',
      target_id: String(previous._id),
      target_label: previous.reference,
      metadata: {
        before: previous.status,
        after: current.status,
        resolution: req.body?.resolution || '',
        fee_reduced_by_rwf: current.dispute?.fee_reduced_by_rwf || 0,
        refund_rwf: current.dispute?.refund_rwf || 0,
      },
    },
    req
  );
  res.json(current);
});

module.exports = {
  liveMap,
  latePickups,
  deliveryLive,
  deliveryFeeRecords,
  nearbyDrivers,
  proofPhoto,
  listSpecialDeliveries,
  getSpecialDelivery,
  resolveSpecialDeliveryDispute,
};
