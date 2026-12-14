// The records the special delivery snapshots save after each change: every
// special delivery request, every quotation and the orders placed with one.
// (Notifications are recorded when sent: see recordCalls.js.)
module.exports = async function specialDeliveryState() {
  const models = require('../../src/models');
  const strip = ({ __v, ...rest }) => rest;
  const [requests, quotations, orders] = await Promise.all([
    models.SpecialDeliveryRequest.find().sort({ _id: 1 }).lean(),
    models.DeliveryQuotation.find().sort({ _id: 1 }).lean(),
    models.Order.find({ special_delivery_request_id: { $ne: null } })
      .select('status payment_status settlement_status total_rwf delivery_fee_rwf amount_paid_rwf big_event_delivery deposit special_delivery_request_id vendor_payout_rwf commission_rwf')
      .sort({ _id: 1 })
      .lean(),
  ]);
  return {
    requests: requests.map(strip),
    quotations: quotations.map(strip),
    orders: orders.map(strip),
  };
};
