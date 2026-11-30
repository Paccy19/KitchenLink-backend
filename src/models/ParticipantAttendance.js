const mongoose = require('mongoose');
const timestamps = require('./timestamps');

const { ObjectId } = mongoose.Schema.Types;
const actor = { type: { type: String, default: null }, id: { type: String, default: null }, name: { type: String, default: '' } };

/**
 * A participant's attendance on one day of their cohort. Every change after
 * the first record is kept in `edits` (who, when, from what, why).
 */
const participantAttendanceSchema = new mongoose.Schema(
  {
    vendor_id: { type: ObjectId, ref: 'Vendor', required: true },
    cohort_id: { type: ObjectId, ref: 'Cohort', required: true },
    participant_id: { type: ObjectId, ref: 'Participant', required: true },
    date: { type: String, required: true }, // YYYY-MM-DD (Rwanda)
    status: { type: String, enum: ['present', 'late', 'absent', 'excused'], required: true },
    note: { type: String, default: '', trim: true },
    recorded_by: actor,
    edits: [{ _id: false, from: String, to: String, note: String, reason: String, by: actor, at: { type: Date, default: Date.now } }],
  },
  { timestamps }
);

participantAttendanceSchema.index({ participant_id: 1, date: 1 }, { unique: true });
participantAttendanceSchema.index({ cohort_id: 1, date: 1 });

module.exports = mongoose.model('ParticipantAttendance', participantAttendanceSchema);
