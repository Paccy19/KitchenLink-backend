const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;

/** One clock-in / clock-out of an employee (late if after their shift started). */
const staffAttendanceSchema = new mongoose.Schema(
  {
    vendor_id: { type: ObjectId, ref: 'Vendor', required: true },
    staff_id: { type: ObjectId, ref: 'KitchenStaff', required: true },
    staff_name: { type: String, default: '' },
    shift_id: { type: ObjectId, ref: 'StaffShift', default: null },
    clock_in_at: { type: Date, required: true },
    clock_out_at: { type: Date, default: null },
    late_minutes: { type: Number, default: 0 },
    // What was expected when they clocked in (a dated shift or their regular hours).
    expected_start: { type: Date, default: null },
    expected_end: { type: Date, default: null },
    schedule_source: { type: String, enum: ['shift', 'work_hours', null], default: null },
    // on_time | late | early | unscheduled
    in_status: { type: String, default: 'unscheduled' },
    // on_time | left_early | overtime | unscheduled (null while still working)
    out_status: { type: String, default: null },
    early_minutes: { type: Number, default: 0 },
    left_early_minutes: { type: Number, default: 0 },
    overtime_minutes: { type: Number, default: 0 },
    // Who pressed the button: the employee, or a manager for them.
    clocked_in_by: { type: String, default: '' },
    clocked_out_by: { type: String, default: '' },
    note: { type: String, default: '', trim: true },
    edited_by: { type: String, default: '' },
  },
  { timestamps }
);

staffAttendanceSchema.index({ vendor_id: 1, clock_in_at: -1 });
// At most one open clock-in per employee.
staffAttendanceSchema.index({ staff_id: 1 }, { unique: true, partialFilterExpression: { clock_out_at: null } });

module.exports = mongoose.model('StaffAttendance', staffAttendanceSchema);
