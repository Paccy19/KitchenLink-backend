const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;

/**
 * A guest asking for something: the waiter, the bill, water … from their
 * table, or (`seat_assistance`) help finding their seat before they have one.
 * A seat-assistance request has no table until a waiter assigns one; the
 * guest's device holds the key whose hash becomes the seat session's key.
 */
const serviceRequestSchema = new mongoose.Schema(
  {
    vendor_id: { type: ObjectId, ref: 'Vendor', required: true },
    table_id: {
      type: ObjectId,
      ref: 'DiningTable',
      default: null,
      required() {
        return this.kind !== 'seat_assistance';
      },
    },
    table_label: { type: String, default: '' },
    kind: { type: String, enum: ['call_waiter', 'request_bill', 'other', 'seat_assistance'], required: true },
    note: { type: String, default: '', trim: true },
    status: { type: String, enum: ['open', 'acknowledged', 'done'], default: 'open' },
    handled_by: {
      type: { type: String, default: null },
      id: { type: String, default: null },
      name: { type: String, default: '' },
    },
    acknowledged_at: { type: Date, default: null },
    done_at: { type: Date, default: null },
    // seat_assistance only.
    guest_name: { type: String, default: '', trim: true },
    customer_id: { type: ObjectId, ref: 'Customer', default: null },
    claim_key_hash: { type: String, default: null, select: false },
    cancelled_at: { type: Date, default: null },
    assignment: {
      type: new mongoose.Schema(
        {
          table_id: { type: ObjectId, ref: 'DiningTable', required: true },
          table_label: { type: String, default: '' },
          seat_number: { type: Number, required: true },
          table_session_id: { type: ObjectId, ref: 'TableSession', required: true },
          customer_session_id: { type: ObjectId, required: true },
          assigned_at: { type: Date, default: Date.now },
        },
        { _id: false }
      ),
      default: null,
    },
  },
  { timestamps }
);

serviceRequestSchema.index({ vendor_id: 1, status: 1, created_at: -1 });
serviceRequestSchema.index({ table_id: 1, status: 1 });

module.exports = mongoose.model('ServiceRequest', serviceRequestSchema);
