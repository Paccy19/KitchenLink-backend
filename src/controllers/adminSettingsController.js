/**
 * Admin settings that apply platform-wide: the standard delivery fee,
 * big-event delivery pricing, banks for withdrawals, delivery timing and the
 * dispatch/pickup rules. Every change is written to the admin action log with
 * a readable before/after, so the log shows what each change did.
 */
const asyncHandler = require('../utils/asyncHandler');
const adminActionLogService = require('../services/adminActionLogService');
const adminOperationsService = require('../services/adminOperationsService');
const deliveryFeeSettingsService = require('../services/deliveryFeeSettingsService');
const bigEventDeliverySettingsService = require('../services/bigEventDeliverySettingsService');
const bankSettingsService = require('../services/bankSettingsService');
const approvalSettingsService = require('../services/approvalSettingsService');
const deliverySettingsService = require('../services/deliverySettingsService');
const dispatchSettingsService = require('../services/dispatchSettingsService');
const deliveryService = require('../services/deliveryService');

/** Records one settings change in the admin action log. */
const logChange = (req, { action, targetId, label, before, after }) =>
  adminActionLogService.record(
    req.admin,
    {
      action,
      target_type: 'system',
      target_id: targetId,
      target_label: label,
      metadata: { before, after },
    },
    req
  );

/* ------------------------- standard delivery fee ------------------------- */

/** The delivery fee settings as lines for the action log. */
const describeDeliveryFees = (settings) => {
  const pm = settings.per_meter;
  const perMeter = `per meter ${pm.enabled ? 'ON' : 'off'}: ${pm.base_fee_rwf} RWF + ${pm.per_meter_rwf} RWF/m, min ${pm.min_fee_rwf}, max ${pm.max_fee_rwf ?? 'none'}, route alert +${pm.route_deviation_alert_percent}%`;
  const ranges = settings.ranges.length
    ? settings.ranges.map((r) => `${r.from_km}-${r.to_km ?? '∞'} km: ${r.fee_rwf} RWF`)
    : ['no ranges (standard formula)'];
  return [`in use: ${settings.mode}`, perMeter, ...ranges];
};

/** GET /admin/settings/delivery-fees */
const getDeliveryFees = asyncHandler(async (req, res) => res.json(deliveryFeeSettingsService.current()));

/** PUT /admin/settings/delivery-fees */
const updateDeliveryFees = asyncHandler(async (req, res) => {
  const { previous, current } = await deliveryFeeSettingsService.update(req.admin, req.body);
  await logChange(req, {
    action: 'settings.delivery_fees',
    targetId: 'delivery_fees',
    label: 'Delivery fee by distance',
    before: describeDeliveryFees(previous),
    after: describeDeliveryFees(current),
  });
  res.json(current);
});

/* ------------------------ big-event delivery pricing ------------------------ */

const describeBigEventDelivery = (s) =>
  `${s.enabled ? 'ON' : 'off'}: ${s.starting_fee_rwf} RWF + ${s.per_meter_rwf} RWF/m, min ${s.min_fee_rwf}, automatic ceiling ${s.auto_ceiling_rwf}, quotations valid ${s.quotation_validity_hours} h`;

/** GET /admin/settings/big-event-delivery */
const getBigEventDelivery = asyncHandler(async (req, res) => res.json(bigEventDeliverySettingsService.current()));

/** PUT /admin/settings/big-event-delivery */
const updateBigEventDelivery = asyncHandler(async (req, res) => {
  const { previous, current } = await bigEventDeliverySettingsService.update(req.admin, req.body);
  await logChange(req, {
    action: 'settings.big_event_delivery',
    targetId: 'big_event_delivery',
    label: 'Big-event delivery pricing',
    before: describeBigEventDelivery(previous),
    after: describeBigEventDelivery(current),
  });
  res.json(current);
});

/* ---------------------------------- banks ---------------------------------- */

const describeBanks = (settings) => settings.banks.map((bank) => `${bank.name}: ${bank.digits_min ?? '?'}-${bank.digits_max ?? '?'}`);

/** GET /admin/settings/banks */
// Admin approval on or off (Settings → Approvals). Switching off lets through what is waiting.
const getApprovals = asyncHandler(async (req, res) => res.json(approvalSettingsService.get()));
const updateApprovals = asyncHandler(async (req, res) => res.json(await approvalSettingsService.update(req.admin, req.body || {}, req)));

const getBanks = asyncHandler(async (req, res) => res.json(bankSettingsService.list()));

/** PUT /admin/settings/banks */
const updateBanks = asyncHandler(async (req, res) => {
  const { previous, current } = await bankSettingsService.update(req.admin, req.body);
  await logChange(req, {
    action: 'settings.banks',
    targetId: 'banks',
    label: 'Bank account number lengths',
    before: describeBanks(previous),
    after: describeBanks(current),
  });
  res.json(current);
});

/* ----------------------------- delivery timing ----------------------------- */

const describeTiming = (timing) => ({
  warning: timing.warning_minutes,
  charge: timing.charge_after_minutes,
  reassign: timing.reassign_after_minutes,
});

/** GET /admin/operations/delivery-timing */
const getDeliveryTiming = asyncHandler(async (req, res) => res.json({ timing: deliverySettingsService.current() }));

/** PUT /admin/operations/delivery-timing */
const updateDeliveryTiming = asyncHandler(async (req, res) => {
  const { previous, current } = await deliverySettingsService.update(req.admin, req.body);
  await logChange(req, {
    action: 'settings.delivery_timing',
    targetId: 'delivery_timing',
    label: 'Delivery timing rules',
    before: describeTiming(previous),
    after: describeTiming(current),
  });
  res.json({ timing: current });
});

/* -------------------------- dispatch and pickup rules -------------------------- */

/** GET /admin/operations/rules */
const getDispatchRules = asyncHandler(async (req, res) => res.json(adminOperationsService.rules()));

/** PUT /admin/operations/rules */
const updateDispatchRules = asyncHandler(async (req, res) => {
  const { previous, current } = await dispatchSettingsService.update(req.admin, req.body);
  // The re-offer interval is a timer: restart it so the new value applies now.
  if (previous.rebroadcast_every_seconds !== current.rebroadcast_every_seconds) deliveryService.start();
  const pick = (rules) => Object.fromEntries(dispatchSettingsService.FIELDS.map((field) => [field, rules[field]]));
  await logChange(req, {
    action: 'settings.dispatch_rules',
    targetId: 'dispatch_rules',
    label: 'Delivery & pickup rules',
    before: pick(previous),
    after: pick(current),
  });
  res.json(adminOperationsService.rules());
});

module.exports = {
  getDeliveryFees,
  updateDeliveryFees,
  getBigEventDelivery,
  updateBigEventDelivery,
  getApprovals,
  updateApprovals,
  getBanks,
  updateBanks,
  getDeliveryTiming,
  updateDeliveryTiming,
  getDispatchRules,
  updateDispatchRules,
};
