const mongoose = require('mongoose');
const timestamps = require('./timestamps');
const config = require('../config');

// A delivery address is only needed when the order is delivered.
function requiredForDelivery() {
  return !['pickup', 'dine_in'].includes(this.fulfillment);
}

// Dine-in orders from a table QR code, and sales at a shop's till, may be for a guest with no account.
function requiredUnlessDineIn() {
  return this.fulfillment !== 'dine_in' && this.source !== 'counter';
}

const { ObjectId } = mongoose.Schema.Types;

// Who moved a ticket or an item along (the kitchen account or an employee).
const actorSchema = new mongoose.Schema(
  {
    type: { type: String, enum: ['owner', 'staff', 'system', 'customer'], default: 'system' },
    id: { type: String, default: null },
    name: { type: String, default: '' },
  },
  { _id: false }
);

/**
 * One department's share of an order (Food ticket F1024, Coffee ticket C1024 …).
 * Each department prepares its ticket on its own; the order's status follows
 * from its tickets (ticketService.recompute). Preparation stages are in
 * kitchenAccess.PREP_STAGES; what happens after (collected, served) is per item.
 */
const ticketSchema = new mongoose.Schema({
  // 'preparation' (a department cooks it) or 'store' (store products to pack
  // and hand over: Product store module). Both move through the same stages.
  kind: { type: String, enum: ['preparation', 'store'], default: 'preparation' },
  department_id: { type: ObjectId, ref: 'Department', default: null },
  department_name: { type: String, default: '' },
  code: { type: String, required: true },
  // 'declined': the department can't make it (reason below); it waits for a manager, the order stays open.
  status: { type: String, enum: ['pending', 'accepted', 'preparing', 'ready', 'declined', 'cancelled'], default: 'pending' },
  station_id: { type: String, default: null },
  assigned_staff_id: { type: ObjectId, ref: 'KitchenStaff', default: null },
  assigned_staff_name: { type: String, default: '' },
  history: [
    {
      _id: false,
      status: { type: String, required: true },
      at: { type: Date, default: Date.now },
      by: { type: actorSchema, default: () => ({}) },
      note: { type: String, default: '' },
    },
  ],
  accepted_at: { type: Date, default: null },
  accepted_by: { type: actorSchema, default: null },
  started_at: { type: Date, default: null },
  ready_at: { type: Date, default: null },
  // Team queue: the waiter took it from the counter, then put it on the table.
  picked_up_at: { type: Date, default: null },
  picked_up_by: { type: actorSchema, default: null },
  served_at: { type: Date, default: null },
  served_by: { type: actorSchema, default: null },
  // Declined by the department: why (out_of_stock | too_busy | other), in words, who and when.
  decline_reason: { type: String, enum: ['out_of_stock', 'too_busy', 'other', null], default: null },
  decline_note: { type: String, default: '' },
  declined_at: { type: Date, default: null },
  declined_by: { type: actorSchema, default: null },
  cancelled_at: { type: Date, default: null },
  stock_deducted_at: { type: Date, default: null },
  // Paused by the department (waiting for an ingredient …); shown on the queue.
  paused: { type: Boolean, default: false },
  paused_at: { type: Date, default: null },
  pause_reason: { type: String, default: '' },
  cancel_reason: { type: String, default: '' },
  // Problems the department raised: delayed, an item unavailable, help needed.
  flags: [
    {
      _id: false,
      kind: { type: String, enum: ['delayed', 'unavailable', 'assistance'], required: true },
      note: { type: String, default: '' },
      item_ids: [{ type: ObjectId }],
      at: { type: Date, default: Date.now },
      by: { type: String, default: '' },
      resolved_at: { type: Date, default: null },
    },
  ],
});

const orderSchema = new mongoose.Schema(
  {
    // A host referral code used at checkout (absent otherwise): attached
    // before payment, never changed after, used only for host earnings.
    host_referral: {
      type: new mongoose.Schema(
        {
          referral_code_id: { type: ObjectId, ref: 'HostReferralCode', default: null },
          host_id: { type: ObjectId, ref: 'Host', default: null },
          partnership_id: { type: ObjectId, ref: 'HostPartnership', default: null },
          customer_id: { type: ObjectId, ref: 'Customer', default: null },
          vendor_id: { type: ObjectId, ref: 'Vendor', default: null },
          campaign_id: { type: String, default: null },
          attached_at: { type: Date, default: null },
          terms_snapshot: { type: mongoose.Schema.Types.Mixed, default: null },
        },
        { _id: false }
      ),
      default: undefined,
    },

    order_number: { type: String, required: true, unique: true },
    customer_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Customer',
      required: requiredUnlessDineIn,
      default: null,
    },
    vendor_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Vendor',
      required: true,
    },
    items: [
      {
        // 'menu' (a dish) or 'product' (from the kitchen's store). One order,
        // one payment and one bill hold both; products get the store ticket.
        item_type: { type: String, enum: ['menu', 'product'], default: 'menu' },
        product_id: { type: ObjectId, ref: 'Product', default: null },
        variant_id: { type: ObjectId, default: null },
        variant_name: { type: String, default: '' },
        // MARKETPLACE: what the customer typed in (engraving, gift message), as ordered. Only when given.
        customization: { type: Map, of: String },
        sku: { type: String, default: '' },
        // Stock was taken for this line at checkout (given back once if the order is cancelled).
        stock_reserved: { type: Boolean, default: false },
        // GROCERIES: one quantity is `unit_amount` `unit` (e.g. 0.5 kg), and
        // what the customer allows if it runs out: 'none' or 'similar'.
        unit: { type: String, default: 'piece' },
        unit_amount: { type: Number, default: 1 },
        substitution: { type: String, enum: ['none', 'similar', 'ask', null], default: null },
        // The shop replaced it (what the customer ordered first).
        substituted_for: { type: String, default: '' },
        // 'ask': the replacement the shop offers, waiting for the customer's yes or no
        // (its stock is already set aside; given back on no, or if the order is cancelled).
        proposed_substitute: {
          type: new mongoose.Schema(
            {
              product_id: { type: ObjectId, ref: 'Product', required: true },
              variant_id: { type: ObjectId, default: null },
              variant_name: { type: String, default: '' },
              sku: { type: String, default: '' },
              name: { type: String, required: true },
              image_url: { type: String, default: '' },
              unit: { type: String, default: 'piece' },
              unit_amount: { type: Number, default: 1 },
              price_rwf: { type: Number, required: true },
              subtotal_rwf: { type: Number, required: true },
              stock_reserved: { type: Boolean, default: false },
              proposed_at: { type: Date, default: Date.now },
            },
            { _id: false }
          ),
          default: null,
        },
        // Snapshots at checkout for reports: the shop's cost of one step and the VAT included in the price.
        cost_price_rwf: { type: Number, default: null },
        tax_rate_percent: { type: Number, default: null },
        regular_price_rwf: { type: Number, default: null }, // set when sold at a promotional price
        // Sold by weight or volume: what the picker actually weighed, in the product's unit (1.13 kg).
        actual_amount: { type: Number, default: null },
        weighed_at: { type: Date, default: null },
        // Whole steps already put back on the shelf (weighed less than ordered): not given back again on cancel.
        released_quantity: { type: Number, default: 0 },
        // Brought back after the order was finished (approved returns).
        returned_quantity: { type: Number, default: 0 },
        // Null on big-event orders: their one line is the kitchen's event plate.
        menu_item_id: {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'MenuItem',
          default: null,
        },
        name: { type: String, required: true },
        price_rwf: { type: Number, required: true },
        quantity: { type: Number, required: true, min: 1 },
        subtotal_rwf: { type: Number, required: true },
        image_url: { type: String, default: '' },
        // Which department prepares it (snapshot), and its ticket.
        department_id: { type: ObjectId, ref: 'Department', default: null },
        department_name: { type: String, default: '' },
        ticket_id: { type: ObjectId, default: null },
        note: { type: String, default: '' },
        // After preparation: kitchenAccess.SERVICE_STATUSES.
        service_status: { type: String, default: 'pending' },
        // Taken away rather than eaten at the table (new takeaway items, or the rest of a converted order).
        takeaway: { type: Boolean, default: false },
        // A department said it can't make it (the server decides what to do).
        unavailable: { type: Boolean, default: false },
        collected_at: { type: Date, default: null },
        collected_by: { type: actorSchema, default: null },
        served_at: { type: Date, default: null },
        served_by: { type: actorSchema, default: null },
        options: [
          {
            option_id: { type: mongoose.Schema.Types.ObjectId, ref: 'MenuItemOption' },
            group_name: { type: String, default: 'Options' },
            name: { type: String, required: true },
            additional_price_rwf: { type: Number, min: 0, default: 0 },
          },
        ],
      },
    ],
    // One preparation ticket per department (see ticketSchema).
    tickets: { type: [ticketSchema], default: [] },
    // Store products' stock went back to the shelf (set once, on cancellation).
    product_stock_released_at: { type: Date, default: null },
    // What the kitchen told the customer about this order: a dish running
    // late, or one it can't make and the customer's answer (customerIssueService).
    customer_issues: [
      {
        kind: { type: String, enum: ['delayed', 'unavailable'], required: true },
        ticket_id: { type: ObjectId, default: null },
        department_name: { type: String, default: '' },
        item_ids: [{ type: ObjectId }],
        minutes: { type: Number, default: null },
        note: { type: String, default: '' },
        // info: nothing to answer (a delay); open: waiting for the customer; answered.
        status: { type: String, enum: ['info', 'open', 'answered'], default: 'open' },
        choice: { type: String, enum: ['remove', 'swap', 'cancel', null], default: null },
        refund_rwf: { type: Number, default: 0 },
        // The dish's price can't go back on its own any more (an earlier dish refund was sent).
        refund_blocked: { type: Boolean, default: false },
        answered_at: { type: Date, default: null },
        created_at: { type: Date, default: Date.now },
      },
    ],
    // The customer asked to take a dish off (or have fewer) after its
    // department started it: the department answers (orderChangeService).
    change_requests: [
      {
        item_id: { type: ObjectId, required: true },
        ticket_id: { type: ObjectId, default: null },
        department_name: { type: String, default: '' },
        item_name: { type: String, default: '' },
        quantity_from: { type: Number, required: true },
        quantity_to: { type: Number, required: true },
        status: { type: String, enum: ['pending', 'approved', 'declined'], default: 'pending' },
        requested_by: { type: actorSchema, default: () => ({}) },
        answered_by: { type: actorSchema, default: null },
        answer_note: { type: String, default: '' },
        refund_rwf: { type: Number, default: 0 },
        created_at: { type: Date, default: Date.now },
        answered_at: { type: Date, default: null },
      },
    ],
    // When the kitchen was warned that this order was still waiting (newOrderWatch).
    escalated_at: { type: Date, default: null },
    // Dine-in orders: the table the QR code belongs to (snapshot of its label).
    table: {
      table_id: { type: ObjectId, ref: 'DiningTable', default: null },
      label: { type: String, default: '' },
      seat_number: { type: Number, min: 1, default: null },
    },
    table_session_id: { type: ObjectId, ref: 'TableSession', default: null },
    customer_session_id: { type: ObjectId, default: null },
    // Guests ordering from a table without an account: the name they gave,
    // and a hash of the secret their browser keeps to follow the order.
    guest: {
      name: { type: String, default: '' },
      key_hash: { type: String, default: '', select: false },
    },
    // Where the order came from: 'table_qr' a guest's own phone (QR, typed
    // seat, or a seat a waiter assigned), 'waiter' entered by staff for the guest.
    // 'counter': sold at a shop's till (paid there, handed over at once).
    source: { type: String, enum: ['marketplace', 'table_qr', 'waiter', 'event', 'counter'], default: 'marketplace' },
    // Till sales: the cashier's one-time key, so the same sale sent twice is one sale.
    counter_key: { type: String, default: undefined },
    // Staff who entered a waiter-assisted order (null for the guest's own orders).
    placed_by: { type: actorSchema, default: null },
    // Waiter-assisted orders: hash of the device's one-time submission key, so
    // a repeated tap or a retry after a network drop never creates a second order.
    entry_key_hash: { type: String, default: undefined, select: false },
    invoice_id: { type: ObjectId, ref: 'Invoice', default: null },
    // Dine-in: the table visit it belongs to; a reservation it was ordered ahead for.
    reservation_id: { type: ObjectId, ref: 'Reservation', default: null },
    // The guest decided to take the rest of the order away (served items stay served).
    converted_to_takeaway_at: { type: Date, default: null },
    // Delivery / pickup: packed and ready to leave (when packing is on).
    packed_at: { type: Date, default: null },
    // Kitchen operations: how urgent, who looks after it, who collects it,
    // and (orders the kitchen delivers itself) which employee takes it.
    priority: { type: String, enum: ['normal', 'high', 'urgent'], default: 'normal' },
    assigned_staff: { type: actorSchema, default: null },
    collector: { type: actorSchema, default: null },
    kitchen_courier: {
      type: new mongoose.Schema(
        {
          staff_id: { type: ObjectId, ref: 'KitchenStaff', required: true },
          name: { type: String, default: '' },
          // assigned -> acknowledged -> collected -> in_transit -> delivered; or failed / customer_unavailable / returned / cancelled.
          status: {
            type: String,
            enum: ['assigned', 'acknowledged', 'collected', 'on_the_way', 'in_transit', 'delivered', 'failed', 'customer_unavailable', 'returned', 'cancelled'],
            default: 'assigned',
          },
          attempts: [{ _id: false, at: { type: Date, default: Date.now }, outcome: String, note: String }],
          assigned_at: { type: Date, default: Date.now },
          updated_at: { type: Date, default: Date.now },
        },
        { _id: false }
      ),
      default: null,
    },
    // A nearby delivery offered to the kitchen's own couriers before
    // KitchenLink workers (Vendor.operations.delivery.own_couriers_first):
    // until when they have it, when it went to KitchenLink workers instead,
    // and when the kitchen took it (it then becomes 'vendor_delivery').
    kitchen_offer: {
      type: new mongoose.Schema(
        {
          // Kept for the couriers while the kitchen hasn't accepted the order yet.
          held_at: { type: Date, default: null },
          offered_at: { type: Date, default: null },
          until: { type: Date, default: null },
          released_at: { type: Date, default: null },
          taken_at: { type: Date, default: null },
        },
        { _id: false }
      ),
      default: null,
    },
    // A kitchen customer record (loyalty, notes) the bill was linked to.
    kitchen_customer_id: { type: ObjectId, ref: 'KitchenCustomer', default: null },
    reopened_at: { type: Date, default: null },
    // Dine-in orders paid in person: the point the bill must be paid by,
    // fixed when ordered from the kitchen's rule ('preparation', 'collection', 'none').
    payment_gate: { type: String, enum: ['preparation', 'collection', 'none', null], default: null },
    // Big-event orders (Big Event button): what the customer booked from the
    // kitchen's event offer, kept as it was when they ordered.
    event: {
      package_id: { type: String, default: '' },
      package_name: { type: String, default: '' },
      guests: { type: Number, min: 1, default: null },
      price_per_plate_rwf: { type: Number, min: 0, default: null },
      menu: [{ type: String }],
      portion: { type: String, default: '' },
      service_style_label: { type: String, default: '' },
      service_details: { type: String, default: '' },
      delivery_details: { type: String, default: '' },
      // When the kitchen was reminded, a day before the event (once).
      kitchen_reminded_at: { type: Date, default: null },
    },
    // Paid in two parts (big events): the deposit when ordering, the balance
    // by balance_due_at (a day before the event). payment_status is 'paid'
    // once the deposit is in; balance_paid_at says the rest is paid too.
    deposit: {
      deposit_rwf: { type: Number, min: 0, default: null },
      balance_rwf: { type: Number, min: 0, default: null },
      balance_due_at: { type: Date, default: null },
      balance_paid_at: { type: Date, default: null },
      // Balance reminders already sent ('due_soon', 'due_today', 'overdue').
      reminders_sent: [{ type: String }],
    },
    // What the customer has actually paid (set on two-part orders; the others
    // pay total_rwf at once). Refunds send back this much.
    amount_paid_rwf: { type: Number, min: 0, default: null },
    subtotal_rwf: { type: Number, required: true },
    delivery_fee_rwf: { type: Number, required: true },
    // Road distance kitchen -> drop-off used to price delivery at checkout.
    delivery_distance_km: { type: Number, min: 0, default: null },
    delivery_distance_source: { type: String, enum: ['google', 'osrm', 'estimate', null], default: null },
    // Standard platform delivery: the approved route and the exact prices it
    // was charged with (see deliveryPricingService.pricingRecord). Fixed when
    // the order is placed: admins changing prices later, or the worker taking
    // a longer road, never change it. Null for pickup, kitchen-delivered and
    // older orders.
    delivery_pricing: {
      type: new mongoose.Schema(
        {
          mode: { type: String, enum: ['per_meter', 'ranges', 'formula'], required: true },
          distance_m: { type: Number, min: 0, required: true },
          distance_km: { type: Number, min: 0, default: null },
          distance_source: { type: String, enum: ['google', 'osrm', 'estimate'], required: true },
          duration_minutes: { type: Number, min: 0, default: null },
          base_fee_rwf: { type: Number, min: 0, default: null },
          per_meter_rwf: { type: Number, min: 0, default: null },
          per_km_fee_rwf: { type: Number, min: 0, default: null },
          min_fee_rwf: { type: Number, min: 0, default: null },
          max_fee_rwf: { type: Number, min: 0, default: null },
          range: {
            type: new mongoose.Schema(
              { from_km: Number, to_km: { type: Number, default: null }, fee_rwf: Number },
              { _id: false }
            ),
            default: null,
          },
          formula_fee_rwf: { type: Number, default: null },
          fee_rwf: { type: Number, min: 0, required: true },
          pickup: { latitude: Number, longitude: Number },
          dropoff: { latitude: Number, longitude: Number },
          priced_at: { type: Date, required: true },
        },
        { _id: false }
      ),
      default: null,
    },
    // Big-event delivery (the kitchen delivers an event order): how its
    // delivery fee was set, kept apart from delivery_pricing (the standard
    // fee). 'automatic' = the platform's big-event formula; 'negotiated' =
    // the quotation the customer accepted. Fixed when the order is placed.
    big_event_delivery: {
      type: new mongoose.Schema(
        {
          mode: { type: String, enum: ['automatic', 'negotiated'], required: true },
          fee_rwf: { type: Number, min: 0, required: true },
          distance_m: { type: Number, min: 0, default: null },
          distance_source: { type: String, default: null },
          starting_fee_rwf: { type: Number, min: 0, default: null },
          per_meter_rwf: { type: Number, min: 0, default: null },
          min_fee_rwf: { type: Number, min: 0, default: null },
          auto_ceiling_rwf: { type: Number, min: 0, default: null },
          formula_fee_rwf: { type: Number, default: null },
          in_coverage: { type: Boolean, default: null },
          destination_district: { type: String, default: null },
          special_delivery_reference: { type: String, default: null },
          quotation_id: { type: mongoose.Schema.Types.ObjectId, ref: 'DeliveryQuotation', default: null },
          quotation_reference: { type: String, default: null },
          pickup: { latitude: Number, longitude: Number },
          dropoff: { latitude: Number, longitude: Number },
          priced_at: { type: Date, required: true },
          // Support lowered the fee when resolving a dispute: fee_rwf stays
          // the agreed price; the order's delivery_fee_rwf / total_rwf are
          // what the customer finally pays. refund_rwf = sent back in cash
          // (the rest came off the unpaid balance).
          adjustments: [
            {
              _id: false,
              reduced_by_rwf: { type: Number, min: 0, required: true },
              refund_rwf: { type: Number, min: 0, default: 0 },
              refund_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Refund', default: null },
              reason: { type: String, default: '' },
              by: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
              at: { type: Date, default: Date.now },
            },
          ],
        },
        { _id: false }
      ),
      default: null,
    },
    // The special delivery agreement this order's delivery fee comes from.
    special_delivery_request_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'SpecialDeliveryRequest',
      default: null,
    },
    total_rwf: { type: Number, required: true },
    // 'delivery': a delivery worker brings it. 'pickup': the customer collects
    // it at the kitchen — no delivery fee, no delivery worker, and the vendor
    // completes the order with the customer's pickup code.
    fulfillment: {
      type: String,
      enum: config.orders.fulfillmentModes,
      default: 'delivery',
    },
    // Pickup orders: the address is not needed (only `note` is kept).
    delivery_location: {
      address: { type: String, required: requiredForDelivery },
      note: { type: String, default: '' },
      neighborhood: { type: String, default: '' },
      latitude: { type: Number, required: requiredForDelivery },
      longitude: { type: Number, required: requiredForDelivery },
    },
    // Pickup orders: code sent to the customer when the food is ready; the
    // vendor enters it to confirm the customer collected the order.
    pickup_code: { type: String, default: '', select: false },
    pickup_code_sent_at: { type: Date, default: null },
    pickup_code_attempts: { type: Number, min: 0, default: 0 },
    collected_at: { type: Date, default: null },
    payment_method: {
      type: String,
      // 'in_person': dine-in, paid to the kitchen's cashier (see Invoice).
      enum: [...config.orders.paymentMethods.map((m) => m.code), 'in_person'],
      required: true,
    },
    payment_status: {
      type: String,
      enum: ['pending', 'paid', 'failed', 'refunded'],
      default: 'pending',
    },
    payment_lock_id: { type: ObjectId, ref: 'Payment', default: null },
    payment_lock_expires_at: { type: Date, default: null },
    // Payer details captured at checkout: phone for mobile wallets, card for cards.
    payment_details: {
      phone: { type: String, default: '' },
      // Masked: only the last 4 digits ("•••• 1234"), never the full number.
      card_number: { type: String, default: '' },
      card_expiry: { type: String, default: '' },
    },
    // Order timing: immediate (ASAP), scheduled (customer-picked slot) or
    // preorder (against a vendor's announced special). scheduled_for is the
    // intended delivery time; special_text snapshots the vendor announcement.
    order_type: {
      type: String,
      enum: config.orders.orderTypes,
      default: 'immediate',
    },
    // Which service the order belongs to: food (a kitchen) or grocery (a
    // shop). Older orders have none and are food.
    service: { type: String, enum: ['food', 'grocery'], default: 'food' },
    scheduled_for: { type: Date, default: null },
    special_text: { type: String, default: '' },
    status: {
      type: String,
      enum: config.orders.statuses,
      default: 'placed',
    },
    status_history: [
      {
        status: { type: String, required: true },
        at: { type: Date, default: Date.now },
        note: { type: String, default: '' },
      },
    ],
    rider: {
      name: { type: String },
      phone: { type: String },
    },
    // Delivery leg (set automatically when the order is ready for pickup).
    driver_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Driver',
      default: null,
    },
    delivery_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Delivery',
      default: null,
    },
    eta_minutes: { type: Number },
    // Preparation time of this order (its slowest dish), set when it is placed.
    prep_minutes: { type: Number, min: 0, default: null },
    estimated_delivery_at: { type: Date },
    picked_up_at: { type: Date },
    delivered_at: { type: Date },
    completed_at: { type: Date },
    cancelled_at: { type: Date },
    cancel_reason: { type: String, default: '' },
    // Settlement snapshot. Captured when the customer pays (funds held by the
    // platform) and released to the vendor/rider when the order completes.
    // Commission is calculated on the food subtotal only, never the delivery
    // fee: the vendor receives subtotal - commission, the rider receives the
    // full delivery fee.
    commission_percent: { type: Number, min: 0, max: 100, default: 0 },
    // An admin's commission for this one order, used instead of the
    // commission rules (vendor > category > type > global). Can only change
    // before the order is settled (the kitchen paid); every change is kept.
    commission_override: {
      type: new mongoose.Schema(
        {
          percent: { type: Number, min: 0, max: 100, required: true },
          reason: { type: String, default: '' },
          set_by: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
          set_at: { type: Date, required: true },
        },
        { _id: false }
      ),
      default: null,
    },
    commission_history: [
      {
        _id: false,
        from_percent: { type: Number, default: null },
        to_percent: { type: Number, default: null }, // null = back to the commission rules
        commission_rwf: { type: Number, default: null },
        vendor_payout_rwf: { type: Number, default: null },
        reason: { type: String, default: '' },
        by: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
        at: { type: Date, default: Date.now },
      },
    ],
    commission_rwf: { type: Number, min: 0, default: 0 },
    vendor_payout_rwf: { type: Number, min: 0, default: 0 },
    rider_payout_rwf: { type: Number, min: 0, default: 0 },
    settlement_status: {
      type: String,
      enum: ['unpaid', 'held', 'settled', 'refunded'],
      default: 'unpaid',
    },
    settled_at: { type: Date, default: null },
    // Set when the delivery fee is allocated to the rider who delivered it.
    // Until then the fee stays held (e.g. no rider has delivered the order).
    rider_payout_settled_at: { type: Date, default: null },
  },
  { timestamps }
);

orderSchema.index({ customer_id: 1, created_at: -1 });
orderSchema.index({ vendor_id: 1, status: 1 });
orderSchema.index({ vendor_id: 1, counter_key: 1 }, { unique: true, partialFilterExpression: { counter_key: { $type: 'string' } } });
orderSchema.index({ vendor_id: 1, completed_at: -1 });
orderSchema.index({ status: 1, created_at: -1 });
orderSchema.index({ driver_id: 1, status: 1 });
orderSchema.index({ order_type: 1, scheduled_for: 1 });
// "Money still held": only orders that can still hold money (see heldTotal).
orderSchema.index({ settlement_status: 1, rider_payout_settled_at: 1 });
// Admin: delivery fee records (orders priced with the standard delivery fee).
orderSchema.index({ 'delivery_pricing.priced_at': -1 }, { sparse: true });

orderSchema.index({ special_delivery_request_id: 1 }, { sparse: true });

orderSchema.pre('findOneAndUpdate', function preventCancellingLockedSeat() {
  const update = this.getUpdate() || {};
  const status = update.status ?? update.$set?.status;
  if (status === 'cancelled') {
    this.setQuery({ ...this.getQuery(), payment_lock_id: null });
  }
});
// Preparation queues and table activity.
orderSchema.index({ vendor_id: 1, 'tickets.department_id': 1, 'tickets.status': 1 });
orderSchema.index({ 'table.table_id': 1, status: 1 }, { sparse: true });
orderSchema.index({ table_session_id: 1 }, { sparse: true });
orderSchema.index(
  { vendor_id: 1, entry_key_hash: 1 },
  { unique: true, partialFilterExpression: { entry_key_hash: { $type: 'string' } }, name: 'one_order_per_waiter_entry' }
);

// The status this findOneAndUpdate sets (undefined when it leaves the status
// alone): the hooks below wait for their work only when the update itself
// changes the order to the status they react to.
orderSchema.pre('findOneAndUpdate', function noteNewStatus() {
  const update = this.getUpdate() || {};
  this._newStatus = update.$set?.status ?? update.status;
});

// An order with a special delivery agreement keeps the request in step when
// it is delivered or cancelled, whichever service made the change. When this
// update is that change, it waits for the sync (database only; its
// notifications go out in the background); a failure is logged, never thrown.
orderSchema.post('findOneAndUpdate', async function syncSpecialDelivery(doc) {
  if (!doc?.special_delivery_request_id) return;
  const synced = ['delivered', 'completed', 'cancelled'];
  if (!synced.includes(doc.status)) return;
  // Required here: the service needs the models (no import cycle at load time).
  const done = require('../services/specialDeliveryService')
    .syncWithOrder(doc)
    .catch((error) => console.error('[special-delivery] could not follow the order:', error.message));
  if (synced.includes(this._newStatus)) await done;
});

// However an order is cancelled (kitchen, customer, admin, sweep), its
// department tickets stop, store products go back on the shelf and its lines
// leave the bill. When this update is the one that cancels the order, the
// cancel waits for that work (bug #20), so whoever answered sees it done;
// the three steps run side by side (one failing never stops the others) and
// a failure is logged, never thrown into the cancel. Later updates of an
// already-cancelled order finish any leftover work in the background, as before.
orderSchema.post('findOneAndUpdate', async function cancelTicketsAndBill(doc) {
  if (!doc || doc.status !== 'cancelled') return;
  const steps = [];
  if ((doc.tickets || []).some((t) => t.status !== 'cancelled')) {
    steps.push({
      run: () => require('../services/kitchen/ticketService').cascadeFromOrder(doc._id, 'cancelled'),
      failed: (error) => console.error('[tickets] could not cancel the tickets of', doc.order_number, error.message),
    });
  }
  // Store products in it go back on the shelf (once, whoever cancelled).
  if ((doc.items || []).some((item) => item.stock_reserved || item.proposed_substitute?.stock_reserved) && !doc.product_stock_released_at) {
    steps.push({
      run: () => require('../services/kitchen/storeStock').releaseForOrder(doc._id),
      failed: (error) => console.error('[store] could not return the stock of', doc.order_number, error.message),
    });
  }
  if (doc.invoice_id) {
    steps.push({
      run: () => require('../services/kitchen/invoiceService').voidOrderLines(doc._id),
      failed: (error) => console.error('[invoice] could not update the bill of', doc.order_number, error.message),
    });
  }
  if (!steps.length) return;
  const done = Promise.allSettled(steps.map((step) => Promise.resolve().then(step.run))).then((results) =>
    results.forEach((result, i) => {
      if (result.status === 'rejected') steps[i].failed(result.reason);
    })
  );
  if (this._newStatus === 'cancelled') await done;
});

// Live dashboards (GET /vendor/events): every change to an order tells its
// kitchen's open screens to refresh their tickets. Nothing runs when nobody listens.
const liveEvents = require('../services/liveEvents');
orderSchema.post('save', (doc) => liveEvents.publish(doc?.vendor_id, 'ticket', { orderId: doc?._id }));
orderSchema.post('findOneAndUpdate', (doc) => {
  if (doc) liveEvents.publish(doc.vendor_id, 'ticket', { orderId: doc._id });
});
orderSchema.post(['updateOne', 'updateMany'], async function publishChange() {
  if (!liveEvents.anySubscribers()) return;
  const filter = this.getFilter();
  const id = filter?._id;
  if (!id || typeof id === 'object' && !id._bsontype && !mongoose.isValidObjectId(id)) return;
  try {
    const order = await this.model.findById(id).select('vendor_id').lean();
    if (order) liveEvents.publish(order.vendor_id, 'ticket', { orderId: id });
  } catch {
    /* a notice is best effort */
  }
});

module.exports = mongoose.model('Order', orderSchema);
